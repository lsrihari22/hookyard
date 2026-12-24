import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import pg from "pg";
import { loadConfig } from "../src/config.ts";
import { createPool } from "../src/db.ts";
import { ensureDatabase, migrate } from "../src/migrate.ts";

export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export async function createLab(name: string) {
  const url = new URL(loadConfig().DATABASE_URL);
  const database = `hookyard_${name}_${randomBytes(4).toString("hex")}`;
  url.pathname = `/${database}`;
  await ensureDatabase(url.toString());
  const db = createPool(url.toString(), 20);
  await migrate(db);
  const children = new Set<ChildProcess>();

  return {
    db,
    url: url.toString(),
    startWorker(id: string, env: Record<string, string | number> = {}) {
      const child = fork(resolve(import.meta.dirname, "../src/worker.ts"), {
        env: {
          ...process.env, DATABASE_URL: url.toString(), WORKER_ID: id, ALLOW_PRIVATE_TARGETS: "true",
          ...Object.fromEntries(Object.entries(env).map(([key, value]) => [key, String(value)])),
        },
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      children.add(child);
      child.on("exit", () => children.delete(child));
      return child;
    },
    async stopWorkers() {
      await Promise.all(
        [...children].map((child) => new Promise<void>((done) => {
          child.once("exit", () => done());
          child.send("shutdown");
        })),
      );
    },
    async destroy() {
      for (const child of children) child.kill("SIGKILL");
      await db.end();
      url.pathname = "/postgres";
      const admin = new pg.Client({ connectionString: url.toString() });
      await admin.connect();
      await admin.query(`drop database ${admin.escapeIdentifier(database)} with (force)`);
      await admin.end();
    },
  };
}

export async function startTarget(handler: (id: string, response: http.ServerResponse) => void) {
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => handler(String(request.headers["webhook-id"]), response));
  });
  server.keepAliveTimeout = 60_000;
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", 2048, done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

export async function inParallel(count: number, width: number, work: (index: number) => Promise<unknown>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < count) await work(next++);
    }),
  );
}
