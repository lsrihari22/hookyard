import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { createPool, transaction, type Db } from "./db.ts";

const directory = resolve(import.meta.dirname, "../migrations");

export async function ensureDatabase(connectionString: string) {
  const url = new URL(connectionString);
  const name = decodeURIComponent(url.pathname.slice(1));
  url.pathname = "/postgres";
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    const { rowCount } = await client.query("select 1 from pg_database where datname = $1", [name]);
    if (!rowCount) await client.query(`create database ${client.escapeIdentifier(name)}`);
  } finally {
    await client.end();
  }
}

export async function migrate(db: Db): Promise<string[]> {
  const files = (await readdir(directory)).filter((file) => file.endsWith(".sql")).sort();
  return transaction(db, async (tx) => {
    await tx.query("select pg_advisory_xact_lock(724001)");
    await tx.query("create table if not exists migrations (name text primary key, applied_at timestamptz not null default now())");
    const { rows } = await tx.query<{ name: string }>("select name from migrations");
    const applied = new Set(rows.map((row) => row.name));
    const pending = files.filter((file) => !applied.has(file));
    for (const file of pending) {
      await tx.query(await readFile(join(directory, file), "utf8"));
      await tx.query("insert into migrations (name) values ($1)", [file]);
    }
    return pending;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { loadConfig } = await import("./config.ts");
  const { DATABASE_URL } = loadConfig();
  await ensureDatabase(DATABASE_URL);
  const db = createPool(DATABASE_URL, 1);
  const applied = await migrate(db);
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date");
  await db.end();
}
