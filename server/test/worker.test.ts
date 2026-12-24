import { Webhook } from "standardwebhooks";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import type { Db } from "../src/db.ts";
import net, { type AddressInfo } from "node:net";
import { rotateSecret } from "../src/endpoints.ts";
import { publish } from "../src/events.ts";
import { createSender } from "../src/send.ts";
import { createWaker, listenForWakes } from "../src/wake.ts";
import { createWorker, type WorkerOptions } from "../src/worker-loop.ts";
import { createTestDb, masterKey, queueOptions, seedEndpoint, startReceiver, waitFor } from "./helpers.ts";

let db: Db;
let databaseUrl: string;
let drop: () => Promise<void>;
let cleanups: (() => Promise<unknown> | void)[] = [];
beforeAll(async () => {
  ({ db, url: databaseUrl, drop } = await createTestDb());
});
afterAll(() => drop());
beforeEach(() => db.query("truncate projects cascade"));
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  cleanups = [];
});

function startWorker(overrides: Partial<WorkerOptions> = {}, senderOptions: { allowPrivate?: boolean; timeoutMs?: number } = {}) {
  const sender = createSender({ allowPrivate: true, timeoutMs: 2000, ...senderOptions });
  const worker = createWorker(db, sender, {
    ...queueOptions, id: "test", concurrency: 10, masterKey, retryBaseMs: 20, retryCapMs: 5000, pollMs: 20, ...overrides,
  });
  worker.start();
  cleanups.push(async () => {
    await worker.stop();
    sender.close();
  });
  return worker;
}
async function receiver(...args: Parameters<typeof startReceiver>) {
  const started = await startReceiver(...args);
  cleanups.push(started.close);
  return started;
}
const finished = () =>
  waitFor(async () => {
    const { rows } = await db.query("select * from deliveries");
    return rows.length > 0 && rows.every((row) => ["succeeded", "dead"].includes(row.status)) && rows;
  });
const attempts = async () => (await db.query("select * from attempts order by attempt_no")).rows;

it("delivers the exact payload with a signature the official library accepts", async () => {
  const target = await receiver((_call, response) => response.end("thanks"));
  const { projectId, secret } = await seedEndpoint(db, { url: target.url });
  const payload = { b: 1, a: "Zoë 🎉", big: 12345678901, nested: { z: null, nul: "\0" } };
  const { id } = await publish(db, projectId, { type: "order.paid", payload }, 3);
  startWorker();
  await finished();
  const call = target.calls[0]!;
  expect(call.body).toBe(JSON.stringify(payload));
  expect(call.headers["webhook-id"]).toBe(id);
  expect(new Webhook(secret).verify(call.body, call.headers as Record<string, string>)).toEqual(payload);
  expect((await attempts())[0]).toMatchObject({ succeeded: true, status_code: 200, response_snippet: "thanks" });
});

it("retries with the same id until the receiver recovers", async () => {
  const target = await receiver((_call, response, index) => {
    response.statusCode = index < 3 ? 503 : 200;
    response.end();
  });
  const { projectId } = await seedEndpoint(db, { url: target.url });
  await publish(db, projectId, { type: "a", payload: {} }, 5);
  startWorker();
  const [delivery] = await finished();
  expect(delivery).toMatchObject({ status: "succeeded", attempts: 3, last_error: null });
  expect(new Set(target.calls.map((call) => call.headers["webhook-id"])).size).toBe(1);
  expect((await attempts()).map((attempt) => attempt.status_code)).toEqual([503, 503, 200]);
});

it("waits as long as Retry-After asks", async () => {
  const target = await receiver((_call, response, index) => {
    if (index === 1) response.writeHead(429, { "retry-after": "1" });
    response.end();
  });
  const { projectId } = await seedEndpoint(db, { url: target.url });
  await publish(db, projectId, { type: "a", payload: {} }, 5);
  startWorker();
  await finished();
  expect(target.calls[1]!.at - target.calls[0]!.at).toBeGreaterThanOrEqual(990);
});

it("treats timeouts, redirects and refused connections as failures", async () => {
  const silent = await receiver(() => undefined);
  const secondHop = await receiver((_call, response) => response.end());
  const redirect = await receiver((_call, response) => response.writeHead(302, { location: secondHop.url }).end());
  const { projectId } = await seedEndpoint(db, { url: silent.url });
  await seedEndpoint(db, { projectId, url: redirect.url });
  await seedEndpoint(db, { projectId, url: "http://127.0.0.1:1/" });
  await publish(db, projectId, { type: "a", payload: {} }, 1);
  startWorker({}, { timeoutMs: 200 });
  const rows = await finished();
  const errors = rows.map((row) => row.last_error).sort();
  expect(errors[0]).toContain("ECONNREFUSED");
  expect(errors.slice(1)).toEqual(["HTTP 302", "no response within 200 ms"]);
  expect(secondHop.calls).toHaveLength(0);
});

it("survives hostile response bodies", async () => {
  const target = await receiver((_call, response, index) => {
    if (index === 1) return void response.end("bad\0byte");
    response.write("x".repeat(200_000));
    response.write("x".repeat(200_000));
  });
  const { projectId } = await seedEndpoint(db, { url: target.url, maxInFlight: 1 });
  await publish(db, projectId, { type: "a", payload: { n: 1 } }, 1);
  await publish(db, projectId, { type: "a", payload: { n: 2 } }, 1);
  startWorker();
  const rows = await finished();
  expect(rows.map((row) => row.status)).toEqual(["succeeded", "succeeded"]);
  const snippets = (await db.query("select response_snippet from attempts order by id")).rows.map((row) => row.response_snippet);
  expect(snippets).toEqual(["badbyte", "x".repeat(1000)]);
});

it("refuses private addresses when they are not allowed", async () => {
  const target = await receiver((_call, response) => response.end());
  const { projectId } = await seedEndpoint(db, { url: target.url });
  await seedEndpoint(db, { projectId, url: target.url.replace("127.0.0.1", "localhost") });
  await publish(db, projectId, { type: "a", payload: {} }, 1);
  startWorker({}, { allowPrivate: false });
  const rows = await finished();
  expect(rows.map((row) => row.status)).toEqual(["dead", "dead"]);
  for (const row of rows) expect(row.last_error).toContain("is not public");
  expect(target.calls).toHaveLength(0);
});

it("signs with both secrets during a rotation", async () => {
  const target = await receiver((_call, response) => response.end());
  const { projectId, endpointId, secret: oldSecret } = await seedEndpoint(db, { url: target.url });
  const { secret: newSecret } = await rotateSecret(db, projectId, endpointId, masterKey);
  await publish(db, projectId, { type: "a", payload: { ok: true } }, 1);
  startWorker();
  await finished();
  const { body, headers } = target.calls[0]!;
  for (const secret of [oldSecret, newSecret]) {
    expect(new Webhook(secret).verify(body, headers as Record<string, string>)).toEqual({ ok: true });
  }
});

it("finishes requests in progress before stopping", async () => {
  const target = await receiver((_call, response) => void setTimeout(() => response.end(), 300));
  const { projectId } = await seedEndpoint(db, { url: target.url });
  await publish(db, projectId, { type: "a", payload: {} }, 1);
  const worker = startWorker();
  await waitFor(() => target.calls.length === 1);
  await worker.stop();
  expect((await db.query("select status from deliveries")).rows[0].status).toBe("succeeded");
});

it("keeps delivering to healthy endpoints while another one hangs", async () => {
  const hanging = await receiver(() => undefined);
  const healthy = await receiver((_call, response) => response.end());
  const { projectId } = await seedEndpoint(db, { url: hanging.url, maxInFlight: 4 });
  await seedEndpoint(db, { projectId, url: healthy.url });
  for (let n = 0; n < 30; n++) await publish(db, projectId, { type: "a", payload: { n } }, 1);
  startWorker({ concurrency: 10 }, { timeoutMs: 3000 });
  await waitFor(() => healthy.calls.length === 30, 2500);
  expect(hanging.calls.length).toBeLessThanOrEqual(4);
});

async function rawReceiver(reply: (socket: net.Socket) => void) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("data", () => reply(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

it.each([
  ["a protocol upgrade", (socket: net.Socket) => void socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: x\r\n\r\n"), "protocol upgrade"],
  ["a closed connection", (socket: net.Socket) => void socket.end(), "socket hang up"],
  ["headers that never end", (socket: net.Socket) => void socket.write("HTTP/1.1 200 OK\r\nX-Slow: "), "no response within"],
])("frees the slot after %s", async (_name, reply, error) => {
  const { projectId } = await seedEndpoint(db, { url: await rawReceiver(reply), eventTypes: ["bad"] });
  const healthy = await receiver((_call, response) => response.end());
  await seedEndpoint(db, { projectId, url: healthy.url, eventTypes: ["good"] });
  await publish(db, projectId, { type: "bad", payload: {} }, 1);
  startWorker({ concurrency: 1 }, { timeoutMs: 300 });
  const [failed] = await finished();
  expect(failed).toMatchObject({ status: "dead" });
  expect(failed.last_error).toContain(error);
  await publish(db, projectId, { type: "good", payload: {} }, 1);
  await waitFor(() => healthy.calls.length === 1, 2000);
});

it("trusts the status code when the body never finishes", async () => {
  const url = await rawReceiver((socket) => void socket.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npart"));
  const { projectId } = await seedEndpoint(db, { url });
  await publish(db, projectId, { type: "a", payload: {} }, 1);
  startWorker({}, { timeoutMs: 300 });
  const [delivery] = await finished();
  expect(delivery.status).toBe("succeeded");
  expect((await attempts())[0].response_snippet).toBe("part");
});

it("stops signing with the previous secret once it expires", async () => {
  const target = await receiver((_call, response) => response.end());
  const { projectId, endpointId, secret: oldSecret } = await seedEndpoint(db, { url: target.url });
  await rotateSecret(db, projectId, endpointId, masterKey);
  await db.query("update endpoints set previous_secret_expires_at = now() - interval '1 second'");
  await publish(db, projectId, { type: "a", payload: {} }, 1);
  startWorker();
  await finished();
  const { body, headers } = target.calls[0]!;
  expect(() => new Webhook(oldSecret).verify(body, headers as Record<string, string>)).toThrow();
});

it("is woken by a notification instead of waiting for the next poll", async () => {
  const target = await receiver((_call, response) => response.end());
  const { projectId } = await seedEndpoint(db, { url: target.url });
  const worker = startWorker({ pollMs: 60_000 });
  const listener = listenForWakes(databaseUrl, worker.wake);
  cleanups.push(listener.close);
  await listener.ready;
  await new Promise((resolve) => setTimeout(resolve, 200));
  await publish(db, projectId, { type: "a", payload: {} }, 1);
  createWaker(db)();
  await waitFor(() => target.calls.length === 1, 3000);
});
