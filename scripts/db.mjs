import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const dataDir = join(root, ".pgdata");
const port = process.env.HOOKYARD_DB_PORT ?? "5544";
const exe = process.platform === "win32" ? ".exe" : "";

function findBin() {
  const candidates = [process.env.PG_BIN];
  if (process.platform === "win32") {
    const base = "C:/Program Files/PostgreSQL";
    if (existsSync(base)) {
      const versions = readdirSync(base).sort((a, b) => Number(b) - Number(a));
      candidates.push(...versions.map((v) => join(base, v, "bin")));
    }
  }
  candidates.push(...(process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":"));
  const found = candidates.find((dir) => dir && existsSync(join(dir, `initdb${exe}`)));
  if (!found) {
    console.error("PostgreSQL tools not found. Set PG_BIN, or use: docker compose up -d db");
    process.exit(1);
  }
  return found;
}

const bin = findBin();
const run = (tool, args) => execFileSync(join(bin, tool + exe), args, { stdio: "ignore" });
const isRunning = () =>
  spawnSync(join(bin, `pg_ctl${exe}`), ["-D", dataDir, "status"], { stdio: "ignore" }).status === 0;

const command = process.argv[2];
if (command === "start") {
  if (!existsSync(dataDir)) {
    const passwordFile = join(root, ".pgpass.tmp");
    writeFileSync(passwordFile, "hookyard");
    try {
      run("initdb", ["-D", dataDir, "-U", "hookyard", "-E", "UTF8", "--locale=C", "-A", "scram-sha-256", `--pwfile=${passwordFile}`]);
    } finally {
      rmSync(passwordFile, { force: true });
    }
  }
  if (!isRunning()) {
    run("pg_ctl", ["-D", dataDir, "-w", "-l", join(dataDir, "server.log"), "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c max_connections=200`, "start"]);
  }
  console.log(`PostgreSQL is running on 127.0.0.1:${port}`);
} else if (command === "stop") {
  if (isRunning()) run("pg_ctl", ["-D", dataDir, "-m", "fast", "-w", "stop"]);
  console.log("PostgreSQL is stopped");
} else {
  console.error("Usage: node scripts/db.mjs start|stop");
  process.exit(1);
}
