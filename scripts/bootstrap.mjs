import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const target = join(root, ".env");
if (existsSync(target)) {
  console.log(".env already exists, leaving it alone");
} else {
  const template = readFileSync(join(root, ".env.example"), "utf8");
  writeFileSync(target, template.replace(/^MASTER_KEY=.*$/m, `MASTER_KEY=${randomBytes(32).toString("base64")}`));
  console.log("Created .env with a new MASTER_KEY");
}
