import { loadConfig } from "../src/config.ts";
import { createEndpoint } from "../src/endpoints.ts";
import { publish } from "../src/events.ts";
import { createProject } from "../src/projects.ts";
import { createLab, inParallel, sleep, startTarget } from "./lab.ts";

const { MASTER_KEY } = loadConfig();
const quantile = (values: number[], q: number) => values.sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))]!;

async function throughput(workerCount: number, events: number) {
  const lab = await createLab("bench");
  const target = await startTarget((_id, response) => response.end());
  try {
    const { project } = await createProject(lab.db, "Bench");
    for (let n = 0; n < 10; n++) {
      await createEndpoint(lab.db, project.id, { url: target.url, description: "", eventTypes: [`type_${n}`], maxInFlight: 100 }, MASTER_KEY);
    }
    const publishStart = performance.now();
    await inParallel(events, 20, (n) => publish(lab.db, project.id, { type: `type_${n % 10}`, payload: { n } }, 5));
    const publishRate = events / ((performance.now() - publishStart) / 1000);
    for (let n = 0; n < workerCount; n++) lab.startWorker(`bench-${n}`, { WORKER_CONCURRENCY: 50, PROJECT_SHARE: 1 });
    let done = 0;
    const deadline = Date.now() + 45_000;
    while (done < events) {
      if (Date.now() > deadline) throw new Error(`only ${done} of ${events} deliveries finished in 45 seconds, result discarded`);
      await sleep(100);
      done = (await lab.db.query("select count(*)::int as n from deliveries where status = 'succeeded'")).rows[0].n;
    }
    const { rows } = await lab.db.query<{ rate: number }>(
      `select count(*) / extract(epoch from max(finished_at) - min(finished_at))::float8 as rate from attempts
       where finished_at > (select min(finished_at) + interval '500 milliseconds' from attempts)`,
    );
    await lab.stopWorkers();
    return { publishRate: Math.round(publishRate), deliveryRate: Math.round(rows[0]!.rate) };
  } finally {
    target.close();
    await lab.destroy();
  }
}

async function latency(hangingEndpoint: "none" | "limited" | "unlimited") {
  const lab = await createLab("bench");
  const publishedAt = new Map<string, number>();
  const delays: number[] = [];
  const arrivedEarly = new Map<string, number>();
  const healthy = await startTarget((id, response) => {
    const sent = publishedAt.get(id);
    if (sent === undefined) arrivedEarly.set(id, performance.now());
    else delays.push(performance.now() - sent);
    response.end();
  });
  const hanging = await startTarget(() => undefined);
  try {
    const { project } = await createProject(lab.db, "Bench");
    await createEndpoint(lab.db, project.id, { url: healthy.url, description: "", eventTypes: ["healthy"], maxInFlight: 10 }, MASTER_KEY);
    await createEndpoint(lab.db, project.id, { url: hanging.url, description: "", eventTypes: ["hanging"], maxInFlight: hangingEndpoint === "limited" ? 10 : 100 }, MASTER_KEY);
    if (hangingEndpoint !== "none") {
      await inParallel(500, 10, () => publish(lab.db, project.id, { type: "hanging", payload: {} }, 5));
    }
    lab.startWorker("bench", { WORKER_CONCURRENCY: 50, REQUEST_TIMEOUT_MS: 5000, LEASE_MS: 10_000, PROJECT_SHARE: 1, CIRCUIT_THRESHOLD: hangingEndpoint === "unlimited" ? 1_000_000 : 5 });
    await sleep(2500);
    const events = 600;
    for (let n = 0; n < events; n++) {
      const before = performance.now();
      const { id } = await publish(lab.db, project.id, { type: "healthy", payload: { n } }, 5);
      const early = arrivedEarly.get(id);
      if (early === undefined) publishedAt.set(id, before);
      else delays.push(early - before);
      if (n % 2 === 0) await lab.db.query("notify hookyard_wake");
      await sleep(5);
    }
    const deadline = Date.now() + 30_000;
    while (delays.length < events && Date.now() < deadline) await sleep(50);
    if (delays.length === 0) throw new Error("nothing was delivered, result discarded");
    return { delivered: `${delays.length}/${events}`, "p50 ms": Math.round(quantile(delays, 0.5)), "p95 ms": Math.round(quantile(delays, 0.95)), "p99 ms": Math.round(quantile(delays, 0.99)) };
  } finally {
    healthy.close();
    hanging.close();
    await lab.destroy();
  }
}

console.log("Throughput (one event = one delivery, receiver answers at once)");
const rates: Record<string, object> = {};
for (const workers of [1, 2, 4]) {
  const result = await throughput(workers, 6000);
  rates[`${workers} worker${workers > 1 ? "s" : ""}`] = { "publish/s": result.publishRate, "deliver/s": result.deliveryRate };
}
console.table(rates);

console.log("Time from publish to arrival at a healthy endpoint, one worker with 50 slots");
console.table({
  "no hanging endpoint": await latency("none"),
  "one endpoint hangs, protections on": await latency("limited"),
  "one endpoint hangs, protections off": await latency("unlimited"),
});
process.exit(0);
