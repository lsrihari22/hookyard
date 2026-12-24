import { loadConfig } from "../src/config.ts";
import { createEndpoint } from "../src/endpoints.ts";
import { publish } from "../src/events.ts";
import { createProject } from "../src/projects.ts";
import { createLab, inParallel, sleep, startTarget } from "./lab.ts";

const EVENTS = Number(process.env.CHAOS_EVENTS ?? 5000);
const ENDPOINTS = 4;
const WORKERS = 4;
const KILL_EVERY_MS = 1500;

const lab = await createLab("chaos");
const received = new Map<string, number>();
const targets = await Promise.all(
  Array.from({ length: ENDPOINTS }, (_, target) =>
    startTarget((id, response) => {
      const fails = Math.random() < 0.1;
      setTimeout(() => {
        if (!fails) received.set(`${target}:${id}`, (received.get(`${target}:${id}`) ?? 0) + 1);
        response.statusCode = fails ? 500 : 200;
        response.end();
      }, 20 + Math.random() * 60);
    }),
  ),
);

const settings = {
  WORKER_CONCURRENCY: 25, REQUEST_TIMEOUT_MS: 1000, LEASE_MS: 2000, RETRY_BASE_MS: 100, RETRY_CAP_MS: 2000, CIRCUIT_COOLDOWN_MS: 200, PROJECT_SHARE: 1,
};
let kills = 0;
let spawned = 0;
let exitCode = 1;

try {
  const { project } = await createProject(lab.db, "Chaos");
  const { MASTER_KEY } = loadConfig();
  for (const target of targets) {
    await createEndpoint(lab.db, project.id, { url: target.url, description: "", eventTypes: [], maxInFlight: 25 }, MASTER_KEY);
  }

  const workers = Array.from({ length: WORKERS }, () => lab.startWorker(`chaos-${++spawned}`, settings));
  const startedAt = Date.now();
  const accepted: string[] = [];
  let publishing = true;
  const publisher = inParallel(EVENTS, 8, async (n) => {
    accepted.push((await publish(lab.db, project.id, { type: "chaos.test", payload: { n } }, 50)).id);
    await sleep(15);
  }).then(() => {
    publishing = false;
  });

  let nextKill = Date.now() + KILL_EVERY_MS;
  const deadline = Date.now() + 180_000;
  for (;;) {
    await sleep(100);
    if (Date.now() > nextKill) {
      const index = Math.floor(Math.random() * WORKERS);
      workers[index]!.kill("SIGKILL");
      kills++;
      workers[index] = lab.startWorker(`chaos-${++spawned}`, settings);
      nextKill = Date.now() + KILL_EVERY_MS;
    }
    if (!publishing) {
      const { rows } = await lab.db.query("select 1 from deliveries where status in ('pending', 'delivering') limit 1");
      if (rows.length === 0) break;
    }
    if (Date.now() > deadline) throw new Error("deliveries did not finish in time");
  }
  await publisher;

  const expected = accepted.length * ENDPOINTS;
  const { rows } = await lab.db.query<{ succeeded: number; dead: number; lost: number }>(
    `select count(*) filter (where status = 'succeeded')::int as succeeded, count(*) filter (where status = 'dead')::int as dead,
            (select count(*)::int from attempts where error like 'worker stopped%') as lost from deliveries`,
  );
  let missing = 0;
  for (const id of accepted) for (let target = 0; target < ENDPOINTS; target++) if (!received.has(`${target}:${id}`)) missing++;
  const repeats = [...received.values()].reduce((sum, count) => sum + count - 1, 0);

  console.table({
    "events published": accepted.length,
    "deliveries expected": expected,
    "workers killed mid-run": kills,
    "attempts interrupted by a kill": rows[0]!.lost,
    "marked succeeded": rows[0]!.succeeded,
    "marked dead": rows[0]!.dead,
    "never received (lost)": missing,
    "received more than once": `${repeats} (${((repeats / expected) * 100).toFixed(2)}%)`,
    "seconds": Math.round((Date.now() - startedAt) / 1000),
  });
  const passed = missing === 0 && rows[0]!.succeeded === expected && rows[0]!.lost > 0;
  console.log(passed ? "PASS: every delivery arrived at least once" : "FAIL");
  exitCode = passed ? 0 : 1;
} finally {
  for (const target of targets) target.close();
  await lab.destroy();
}
process.exit(exitCode);
