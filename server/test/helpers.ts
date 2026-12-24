import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { createPool, type Db } from "../src/db.ts";
import { createEndpoint } from "../src/endpoints.ts";
import { migrate } from "../src/migrate.ts";
import { createProject } from "../src/projects.ts";
import type { QueueOptions } from "../src/queue.ts";
import type { Outcome } from "../src/send.ts";

const adminUrl = process.env.TEST_DATABASE_URL ?? "postgres://hookyard:hookyard@127.0.0.1:5544/postgres";

export const masterKey = randomBytes(32);
export const queueOptions: QueueOptions = { leaseMs: 45_000, circuitThreshold: 5, circuitCooldownMs: 30_000 };

export async function createTestDb(): Promise<{ db: Db; url: string; drop: () => Promise<void> }> {
  const name = `hookyard_test_${randomBytes(6).toString("hex")}`;
  const admin = async (sql: string) => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    await client.query(sql);
    await client.end();
  };
  await admin(`create database ${name}`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const db = createPool(url.toString(), 20);
  await migrate(db);
  return {
    db,
    url: url.toString(),
    async drop() {
      await db.end();
      await admin(`drop database ${name} with (force)`);
    },
  };
}

export async function seedEndpoint(db: Db, options: { projectId?: string; url?: string; maxInFlight?: number; eventTypes?: string[] } = {}) {
  const projectId = options.projectId ?? (await createProject(db, "Test")).project.id;
  const endpoint = await createEndpoint(
    db,
    projectId,
    { url: options.url ?? "http://127.0.0.1:1/", description: "", eventTypes: options.eventTypes ?? [], maxInFlight: options.maxInFlight ?? 10 },
    masterKey,
  );
  return { projectId, endpointId: endpoint.id, secret: endpoint.secret };
}

export const ok: Outcome = { succeeded: true, statusCode: 200, error: null, snippet: "ok", retryAfterMs: null, durationMs: 5 };
export const failure = (statusCode = 500): Outcome => ({
  succeeded: false, statusCode, error: `HTTP ${statusCode}`, snippet: "", retryAfterMs: null, durationMs: 5,
});

export interface Received {
  headers: http.IncomingHttpHeaders;
  body: string;
  at: number;
}

export async function startReceiver(handler: (call: Received, response: http.ServerResponse, index: number) => void) {
  const calls: Received[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const call = { headers: request.headers, body: Buffer.concat(chunks).toString("utf8"), at: Date.now() };
      calls.push(call);
      handler(call, response, calls.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    calls,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export async function waitFor<T>(check: () => Promise<T | false | undefined | null> | T | false | undefined | null, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
