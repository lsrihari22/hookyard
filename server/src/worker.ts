import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { loadConfig } from "./config.ts";
import { createPool } from "./db.ts";
import { deleteOldEvents, inBatches, purgeDeletedEndpoints, recoverExpiredLeases } from "./queue.ts";
import { createSender } from "./send.ts";
import { listenForWakes } from "./wake.ts";
import { createWorker } from "./worker-loop.ts";

const config = loadConfig();
const id = process.env.WORKER_ID ?? `${hostname()}-${process.pid}-${randomBytes(2).toString("hex")}`;
const db = createPool(config.DATABASE_URL, 10);
const sender = createSender({
  allowPrivate: config.ALLOW_PRIVATE_TARGETS,
  timeoutMs: config.REQUEST_TIMEOUT_MS,
  maxSockets: config.WORKER_CONCURRENCY,
});
const worker = createWorker(db, sender, {
  id,
  concurrency: config.WORKER_CONCURRENCY,
  projectShare: config.PROJECT_SHARE,
  masterKey: config.MASTER_KEY,
  leaseMs: config.LEASE_MS,
  retryBaseMs: config.RETRY_BASE_MS,
  retryCapMs: config.RETRY_CAP_MS,
  circuitThreshold: config.CIRCUIT_THRESHOLD,
  circuitCooldownMs: config.CIRCUIT_COOLDOWN_MS,
});

worker.start();
const listener = listenForWakes(config.DATABASE_URL, worker.wake);

const guarded = (name: string, job: () => Promise<number>) => async () => {
  try {
    const count = await job();
    if (count) console.log(`${name}: ${count}`);
  } catch (error) {
    console.error(`${name} failed:`, (error as Error).message);
  }
};
const recovery = setInterval(guarded("recovered deliveries", () => recoverExpiredLeases(db)), Math.min(5000, config.LEASE_MS));
const retention = setInterval(guarded("deleted old events", () => inBatches(() => deleteOldEvents(db, config.RETENTION_DAYS))), 60_000);
const purge = setInterval(guarded("purged deliveries of deleted endpoints", () => inBatches(() => purgeDeletedEndpoints(db))), 10_000);

console.log(`worker ${id} started`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(recovery);
  clearInterval(retention);
  clearInterval(purge);
  await listener.close();
  await worker.stop();
  sender.close();
  await db.end();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("message", (message) => {
  if (message === "shutdown") void shutdown();
});
