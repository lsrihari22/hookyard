import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { createEndpoint } from "../src/endpoints.ts";
import { publish } from "../src/events.ts";
import { createProject } from "../src/projects.ts";
import { createLab, sleep, startTarget } from "./lab.ts";

const config = loadConfig();
const lab = await createLab("demo");
const startedAt = Date.now();
const billingIsDown = () => (Date.now() - startedAt) % 90_000 > 30_000 && (Date.now() - startedAt) % 90_000 < 70_000;

const receivers = [
  { name: "Order service (healthy)", types: ["order.paid", "order.shipped"], delay: 40, fails: () => false },
  { name: "Email service (fails 1 in 5)", types: ["order.paid", "user.created"], delay: 90, fails: () => Math.random() < 0.2 },
  { name: "Analytics (slow)", types: [], delay: 700, fails: () => false },
  { name: "Billing (breaks every 90 seconds)", types: ["order.paid"], delay: 60, fails: billingIsDown },
];

const { project, apiKey } = await createProject(lab.db, "Demo shop");
const targets: Awaited<ReturnType<typeof startTarget>>[] = [];
for (const receiver of receivers) {
  const target = await startTarget((_id, response) => {
    setTimeout(() => {
      const failed = receiver.fails();
      response.writeHead(failed ? 503 : 200, { "content-type": "application/json" });
      response.end(failed ? '{"error":"temporarily unavailable"}' : '{"received":true}');
    }, receiver.delay * (0.6 + Math.random() * 0.8));
  });
  targets.push(target);
  await createEndpoint(lab.db, project.id, { url: target.url, description: receiver.name, eventTypes: receiver.types, maxInFlight: 20 }, config.MASTER_KEY);
}

const settings = { RETRY_BASE_MS: 1500, RETRY_CAP_MS: 30_000, CIRCUIT_COOLDOWN_MS: 5000, WORKER_CONCURRENCY: 40, PROJECT_SHARE: 1 };
lab.startWorker("worker-1", settings);
lab.startWorker("worker-2", settings);
const server = createApp(lab.db, { ...config, ALLOW_PRIVATE_TARGETS: true }).listen(config.PORT, "127.0.0.1", (error) => {
  if (error) {
    console.error(`Port ${config.PORT} is not available: ${error.message}`);
    void stop(1);
    return;
  }
  console.log(`\nOpen http://127.0.0.1:${config.PORT}/#key=${apiKey}\n\nBilling breaks after 30 seconds and recovers 40 seconds later.\nPress Ctrl+C to stop. The demo data is deleted.\n`);
});

let running = true;
async function stop(code: number) {
  if (!running) return;
  running = false;
  server.close();
  server.closeAllConnections();
  await sleep(200);
  for (const target of targets) target.close();
  await lab.destroy();
  process.exit(code);
}
process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));
process.on("message", (message) => message === "shutdown" && void stop(0));

const types = ["order.paid", "order.paid", "order.shipped", "user.created"];
for (let orderId = 1000; running; orderId++) {
  const type = types[Math.floor(Math.random() * types.length)]!;
  const payload = type === "user.created" ? { userId: orderId, plan: "free" } : { orderId, total: Math.round(Math.random() * 5000), currency: "INR" };
  await publish(lab.db, project.id, { type, payload }, 12).catch((error: Error) => running && console.error(error.message));
  await sleep(60 + Math.random() * 100);
}
