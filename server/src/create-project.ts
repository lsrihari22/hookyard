import { loadConfig } from "./config.ts";
import { createPool } from "./db.ts";
import { createProject } from "./projects.ts";

const name = process.argv[2];
if (!name) {
  console.error('Usage: pnpm --filter server project "My project"');
  process.exit(1);
}
const db = createPool(loadConfig().DATABASE_URL, 1);
const { project, apiKey } = await createProject(db, name);
console.log(`Project: ${project.name} (${project.id})\nAPI key: ${apiKey}\nThe key is shown only once.`);
await db.end();
