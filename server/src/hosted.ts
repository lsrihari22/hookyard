import { loadConfig } from "./config.ts";
import { createPool } from "./db.ts";
import { createHostedDemo } from "./hosted-demo.ts";
import { migrate } from "./migrate.ts";

process.env.ALLOW_PRIVATE_TARGETS = "true";
process.env.PROJECT_SHARE ??= "0.5";
process.env.RETRY_BASE_MS ??= "1500";
process.env.RETRY_CAP_MS ??= "30000";
process.env.CIRCUIT_COOLDOWN_MS ??= "5000";
process.env.WORKER_CONCURRENCY ??= "40";
process.env.RETENTION_DAYS ??= "1";

const config = loadConfig();
const db = createPool(config.DATABASE_URL, 10);
await migrate(db);
const demo = await createHostedDemo(db, config, { trustProxy: Number(process.env.TRUST_PROXY ?? 0) });
const server = demo.app.listen(config.PORT, "0.0.0.0", (error) => {
  if (error) throw error;
  console.log(`Hosted demo is running on port ${config.PORT}`);
});

const stop = () => {
  void demo.close();
  server.close();
  server.closeAllConnections();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

await import("./worker.ts");
