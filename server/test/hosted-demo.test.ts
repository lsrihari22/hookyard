import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../src/db.ts";
import { createHostedDemo, SANDBOX_NAME } from "../src/hosted-demo.ts";
import { createProject, findProjectByKey } from "../src/projects.ts";
import { createSender } from "../src/send.ts";
import { createWorker } from "../src/worker-loop.ts";
import { createTestDb, masterKey, queueOptions, waitFor } from "./helpers.ts";

let db: Db;
let drop: () => Promise<void>;
let server: Server;
let base: string;
let demo: Awaited<ReturnType<typeof createHostedDemo>>;
let key: string;
let staleKey: string;
let keptKey: string;

const start = async () => {
  const response = await fetch(`${base}/demo`, { method: "POST", redirect: "manual" });
  return { status: response.status, key: response.headers.get("location")?.split("#key=")[1] ?? "", cookie: response.headers.get("set-cookie") };
};
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  ({ db, drop } = await createTestDb());
  staleKey = (await createProject(db, SANDBOX_NAME)).apiKey;
  keptKey = (await createProject(db, "Real project")).apiKey;
  demo = await createHostedDemo(
    db,
    { MASTER_KEY: masterKey, ALLOW_PRIVATE_TARGETS: true, MAX_ATTEMPTS: 3, CIRCUIT_THRESHOLD: 5 },
    { maxActive: 2, eventGapMs: 50, requestsPerMinute: 12 },
  );
  await new Promise<void>((resolve) => {
    server = demo.app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  key = (await start()).key;
});
afterAll(async () => {
  await demo.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await drop();
});

describe("hosted demo", () => {
  it("removes old sandboxes on start and nothing else", async () => {
    expect(await findProjectByKey(db, staleKey)).toBeUndefined();
    expect(await findProjectByKey(db, keptKey)).toBeDefined();
  });

  it("sends new visitors to the start page", async () => {
    const response = await fetch(`${base}/`, { redirect: "manual" });
    expect(response.headers.get("location")).toBe("/demo");
    expect(await (await fetch(`${base}/demo`)).text()).toContain("Start my demo");
  });

  it("delivers traffic to the built-in receivers", async () => {
    const sender = createSender({ allowPrivate: true, timeoutMs: 5000, maxSockets: 10 });
    const worker = createWorker(db, sender, { ...queueOptions, id: "w", concurrency: 10, masterKey, retryBaseMs: 100, retryCapMs: 1000, pollMs: 50 });
    worker.start();
    try {
      await waitFor(async () => (await call("GET", "/api/stats")).body.succeeded > 3);
    } finally {
      await worker.stop();
      sender.close();
    }
  });

  it.each([
    ["POST", "/api/endpoints", { url: "https://example.com/hook" }],
    ["POST", "/API/Endpoints/", { url: "https://example.com/hook" }],
    ["POST", "/api//endpoints", { url: "https://example.com/hook" }],
    ["POST", "/api/%65ndpoints", { url: "https://example.com/hook" }],
  ])("refuses new receivers: %s %s", async (method, path, body) => {
    expect((await call(method, path, body)).status).toBe(403);
    expect((await call("GET", "/api/endpoints")).body.items).toHaveLength(4);
  });

  it("only lets a receiver be paused or resumed", async () => {
    const id = (await call("GET", "/api/endpoints")).body.items[0].id;
    expect((await call("PATCH", `/api/endpoints/${id}`, { url: "https://example.com/" })).status).toBe(403);
    expect((await call("PATCH", `/api/endpoints/${id}`, { status: "paused", url: "https://example.com/" })).status).toBe(403);
    expect((await call("DELETE", `/api/endpoints/${id}`)).status).toBe(403);
    expect((await call("POST", `/api/endpoints/${id}/rotate-secret`)).status).toBe(403);
    const paused = await call("PATCH", `/api/endpoints/${id}`, { status: "paused" });
    expect(paused).toMatchObject({ status: 200, body: { status: "paused" } });
  });

  it("limits the number, size and rate of requests", async () => {
    expect((await start()).status).toBe(303);
    expect((await start()).status).toBe(503);
    const event = { type: "order.paid", payload: { id: 1 } };
    expect((await call("POST", "/api/events", event)).status).toBe(202);
    expect((await call("POST", "/api/events", { type: "order.paid", payload: { text: "x".repeat(9000) } })).status).toBe(413);
    let last = 0;
    for (let index = 0; index < 13; index++) last = (await call("POST", "/api/events", event)).status;
    expect(last).toBe(429);
  });
});
