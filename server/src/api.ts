import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createPool } from "./db.ts";

const config = loadConfig();
const db = createPool(config.DATABASE_URL, 20);
const server = createApp(db, config).listen(config.PORT, "127.0.0.1", (error) => {
  if (error) throw error;
  console.log(`Hookyard is running on http://127.0.0.1:${config.PORT}`);
});

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close(() => void db.end().then(() => process.exit(0)));
  server.closeIdleConnections();
  setTimeout(() => server.closeAllConnections(), 5000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("message", (message) => {
  if (message === "shutdown") shutdown();
});
