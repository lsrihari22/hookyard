import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { createProject } from "../src/projects.ts";
import { createLab, startTarget } from "./lab.ts";

const lab = await createLab("e2e");
await createProject(lab.db, "Browser tests", "hy_browser_tests");
lab.startWorker("e2e-worker", { MAX_ATTEMPTS: 2, RETRY_BASE_MS: 100 });

let healthy = false;
const target = await startTarget((_id, response) => {
  response.statusCode = healthy ? 200 : 500;
  response.end(healthy ? "stored" : "database is down");
});
const app = createApp(lab.db, { ...loadConfig(), ALLOW_PRIVATE_TARGETS: true, MAX_ATTEMPTS: 2 });
app.get("/test/target", (_request, response) => void response.json({ url: target.url }));
app.post("/test/recover", (_request, response) => {
  healthy = true;
  response.end();
});
app.listen(4410, "127.0.0.1");

async function stop() {
  target.close();
  await lab.destroy();
  process.exit(0);
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
