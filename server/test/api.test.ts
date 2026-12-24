import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import type { Db } from "../src/db.ts";
import { createProject } from "../src/projects.ts";
import { claim, complete } from "../src/queue.ts";
import { createTestDb, failure, masterKey, queueOptions } from "./helpers.ts";

let db: Db;
let drop: () => Promise<void>;
let server: Server;
let base: string;
let key: string;
let otherKey: string;

beforeAll(async () => {
  ({ db, drop } = await createTestDb());
  const app = createApp(db, { MASTER_KEY: masterKey, ALLOW_PRIVATE_TARGETS: false, MAX_ATTEMPTS: 3, CIRCUIT_THRESHOLD: 5 });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await drop();
});
beforeEach(async () => {
  await db.query("truncate projects cascade");
  key = (await createProject(db, "Mine")).apiKey;
  otherKey = (await createProject(db, "Other")).apiKey;
});

async function call(method: string, path: string, body?: unknown, options: { key?: string; headers?: Record<string, string> } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${options.key ?? key}`, "content-type": "application/json", ...options.headers },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}
const addEndpoint = async (extra: object = {}) => (await call("POST", "/endpoints", { url: "https://example.com/hook", ...extra })).body;
const event = { type: "order.paid", payload: { id: 7 } };

describe("access", () => {
  it("requires a known API key", async () => {
    expect((await fetch(`${base}/project`)).status).toBe(401);
    expect((await call("GET", "/project", undefined, { key: "hy_wrong" })).status).toBe(401);
    expect((await call("GET", "/project")).body).toMatchObject({ name: "Mine" });
  });

  it("hides one project's data from another", async () => {
    const endpoint = await addEndpoint();
    await call("POST", "/events", event);
    const delivery = (await call("GET", "/deliveries")).body.items[0];
    await db.query("update deliveries set status = 'dead'");
    const as = { key: otherKey };
    expect((await call("GET", "/endpoints", undefined, as)).body.items).toEqual([]);
    expect((await call("GET", "/deliveries", undefined, as)).body.items).toEqual([]);
    const attempts: [string, string, unknown?][] = [
      ["PATCH", `/endpoints/${endpoint.id}`, { status: "paused" }],
      ["DELETE", `/endpoints/${endpoint.id}`],
      ["POST", `/endpoints/${endpoint.id}/rotate-secret`],
      ["POST", `/endpoints/${endpoint.id}/replay-dead`],
      ["GET", `/deliveries/${delivery.id}`],
      ["POST", `/deliveries/${delivery.id}/replay`],
    ];
    for (const [method, path, body] of attempts) expect([path, (await call(method, path, body, as)).status]).toEqual([path, 404]);
    expect((await call("GET", "/endpoints")).body.items[0].status).toBe("active");
    expect((await call("GET", "/stats", undefined, as)).body.dead).toBe(0);
    expect((await call("GET", `/deliveries/${delivery.id}`)).body.status).toBe("dead");
  });

  it("shows a signing secret once and never stores it in plain text", async () => {
    const endpoint = await addEndpoint();
    expect(endpoint.secret).toMatch(/^whsec_/);
    expect(JSON.stringify((await call("GET", "/endpoints")).body)).not.toContain("secret");
    const { rows } = await db.query("select secret_enc from endpoints");
    expect(rows[0].secret_enc).not.toContain(endpoint.secret.slice(6));
    const { rows: projects } = await db.query("select api_key_hash from projects");
    expect(projects.map((row) => row.api_key_hash)).not.toContain(key);
  });
});

describe("publishing", () => {
  it("creates one delivery per matching endpoint", async () => {
    await addEndpoint();
    await addEndpoint({ eventTypes: ["order.paid", "order.refunded"] });
    await addEndpoint({ eventTypes: ["user.created"] });
    expect(await call("POST", "/events", event)).toMatchObject({ status: 202, body: { deliveries: 2, duplicate: false } });
  });

  it("creates one event when the same Idempotency-Key arrives many times at once", async () => {
    await addEndpoint();
    const options = { headers: { "idempotency-key": "order-7" } };
    const results = await Promise.all(Array.from({ length: 15 }, () => call("POST", "/events", event, options)));
    expect(new Set(results.map((result) => result.body.id)).size).toBe(1);
    expect(results.filter((result) => result.status === 202)).toHaveLength(1);
    expect((await call("GET", "/deliveries")).body.items).toHaveLength(1);
    expect((await call("POST", "/events", { ...event, payload: { id: 8 } }, options)).status).toBe(409);
    expect((await call("POST", "/events", event, { ...options, key: otherKey })).status).toBe(202);
  });

  it.each([
    [{ type: "has space", payload: {} }, 400],
    [{ type: "a", payload: "text" }, 400],
    [{ type: "a" }, 400],
    ["{broken", 400],
    [{ type: "a", payload: { big: "x".repeat(300_000) } }, 413],
  ])("rejects bad input %#", async (body, status) => {
    const result = await call("POST", "/events", body);
    expect(result.status).toBe(status);
    expect(result.body.error.code).toBe("invalid_request");
  });
});

describe("endpoints", () => {
  it.each(["http://example.com", "https://localhost.:x", "https://169.254.169.254/latest", "https://[::1]/"])("rejects the URL %s", async (url) => {
    expect((await call("POST", "/endpoints", { url })).status).toBe(400);
  });

  it("checks the URL on update too", async () => {
    const endpoint = await addEndpoint();
    expect((await call("PATCH", `/endpoints/${endpoint.id}`, { url: "https://10.0.0.1/" })).status).toBe(400);
    expect((await call("PATCH", `/endpoints/${endpoint.id}`, { maxInFlight: 2, status: "paused" })).body).toMatchObject({ maxInFlight: 2, status: "paused" });
    expect((await call("DELETE", `/endpoints/${endpoint.id}`)).status).toBe(204);
    expect((await call("PATCH", "/endpoints/nope", {})).status).toBe(400);
  });
});

describe("deliveries", () => {
  it("pages through everything without gaps or repeats, even with equal timestamps", async () => {
    await addEndpoint();
    for (let n = 0; n < 12; n++) await call("POST", "/events", { type: "a", payload: { n } });
    await db.query("update deliveries set created_at = '2026-01-01T00:00:00.123456Z'");
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = (await call("GET", `/deliveries?limit=5${cursor ? `&cursor=${cursor}` : ""}`)).body as { items: { id: string }[]; nextCursor: string | null };
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(12);
    expect((await call("GET", "/deliveries?cursor=garbage")).status).toBe(400);
  });

  it("replays dead deliveries with a fresh attempt budget and keeps the history", async () => {
    const endpoint = await addEndpoint();
    await call("POST", "/events", event);
    const id = (await call("GET", "/deliveries")).body.items[0].id;
    expect((await call("POST", `/deliveries/${id}/replay`)).status).toBe(409);
    for (let n = 0; n < 3; n++) {
      const [claimed] = await claim(db, "w", 1, queueOptions);
      await complete(db, claimed!, "w", failure(), 0, queueOptions);
    }
    expect((await call("GET", "/deliveries?status=dead")).body.items).toHaveLength(1);
    expect((await call("GET", "/stats")).body).toMatchObject({ dead: 1, failed: 3, pending: 0 });
    expect((await call("POST", `/endpoints/${endpoint.id}/replay-dead`)).body).toEqual({ replayed: 1 });
    const detail = (await call("GET", `/deliveries/${id}`)).body;
    expect(detail).toMatchObject({ status: "pending", attempts: 3, maxAttempts: 6, payload: '{"id":7}' });
    expect(detail.attemptLog).toHaveLength(3);
  });
});

describe("edge cases", () => {
  it("keeps numbers exactly as they were sent", async () => {
    await addEndpoint();
    const payload = '{"id":1234567890123456789,"price":1e400,"rate":1.10,"list":[0.1,-0],"__proto__":{"x":1}}';
    expect((await call("POST", "/events", `{"type":"a","payload":${payload}}`)).status).toBe(202);
    expect((await db.query("select payload from events")).rows[0].payload).toBe(payload);
  });

  it("refuses a second rotation while the old secret is still promised", async () => {
    const endpoint = await addEndpoint();
    expect((await call("POST", `/endpoints/${endpoint.id}/rotate-secret`)).status).toBe(200);
    expect(await call("POST", `/endpoints/${endpoint.id}/rotate-secret`)).toMatchObject({ status: 409, body: { error: { code: "rotation_active" } } });
    await db.query("update endpoints set previous_secret_expires_at = now() - interval '1 second'");
    expect((await call("POST", `/endpoints/${endpoint.id}/rotate-secret`)).status).toBe(200);
  });

  it("answers bad characters and bad cursors with 400", async () => {
    expect((await call("POST", "/endpoints", { url: "https://example.com", description: "a\0b" })).status).toBe(400);
    expect((await call("POST", "/endpoints", { url: "https://example.com/\0" })).status).toBe(400);
    const id = "3f2b8c1e-5a4d-4e6f-8a7b-9c0d1e2f3a4b";
    for (const cursor of [`2026-99-99 00:00:00+00|${id}`, `2026-02-31 00:00:00+00|${id}`, `2026-01-01 00:00:00+00|${"-".repeat(36)}`]) {
      expect((await call("GET", `/deliveries?cursor=${Buffer.from(cursor).toString("base64url")}`)).status).toBe(400);
    }
  });

  it("filters deliveries by endpoint and status", async () => {
    const first = await addEndpoint();
    const second = await addEndpoint();
    await call("POST", "/events", event);
    await db.query("update deliveries set status = 'dead' where endpoint_id = $1", [first.id]);
    const ids = async (query: string) => (await call("GET", `/deliveries?${query}`)).body.items.map((item: { endpointId: string }) => item.endpointId);
    expect(await ids(`endpointId=${second.id}`)).toEqual([second.id]);
    expect(await ids("status=dead")).toEqual([first.id]);
    expect(await ids(`status=dead&endpointId=${second.id}`)).toEqual([]);
  });

  it("hides everything about a deleted endpoint", async () => {
    const endpoint = await addEndpoint();
    await call("POST", "/events", event);
    await db.query("update deliveries set status = 'dead'");
    const id = (await call("GET", "/deliveries")).body.items[0].id;
    await call("DELETE", `/endpoints/${endpoint.id}`);
    expect((await call("GET", "/endpoints")).body.items).toEqual([]);
    expect((await call("GET", "/deliveries")).body.items).toEqual([]);
    expect((await call("GET", "/stats")).body.dead).toBe(0);
    expect((await call("GET", `/deliveries/${id}`)).status).toBe(404);
    expect((await call("POST", `/deliveries/${id}/replay`)).status).toBe(404);
    for (const [method, path] of [["DELETE", ""], ["PATCH", ""], ["POST", "/rotate-secret"], ["POST", "/replay-dead"]] as const) {
      expect((await call(method, `/endpoints/${endpoint.id}${path}`, {})).status).toBe(404);
    }
  });

  it("clears the breaker when an endpoint is resumed", async () => {
    const endpoint = await addEndpoint();
    await db.query("update endpoints set status = 'disabled', disabled_reason = 'x', consecutive_failures = 9, circuit_open_until = now() + interval '1 hour'");
    expect((await call("PATCH", `/endpoints/${endpoint.id}`, { status: "active" })).body)
      .toMatchObject({ status: "active", circuit: "closed", consecutiveFailures: 0, disabledReason: null });
  });

  it("counts attempts in the chart", async () => {
    await addEndpoint();
    await call("POST", "/events", event);
    const [claimed] = await claim(db, "w", 1, queueOptions);
    await complete(db, claimed!, "w", failure(), 0, queueOptions);
    const { buckets } = (await call("GET", "/stats")).body as { buckets: { failed: number }[] };
    expect(buckets.reduce((sum, bucket) => sum + bucket.failed, 0)).toBe(1);
  });

  it("does not keep counting for a viewer who left during sign-in", async () => {
    const original = db.query.bind(db) as (...args: unknown[]) => Promise<unknown>;
    let statsQueries = 0;
    const spy = vi.spyOn(db, "query").mockImplementation((async (...args: unknown[]) => {
      const text = String(args[0]);
      if (text.includes("api_key_hash")) await new Promise((resolve) => setTimeout(resolve, 200));
      if (text.includes("generate_series")) statsQueries++;
      return original(...args);
    }) as never);
    await expect(fetch(`${base}/stream`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(50) })).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 1600));
    spy.mockRestore();
    expect(statsQueries).toBe(0);
  });
});

it("streams live stats again and again", async () => {
  const response = await fetch(`${base}/stream`, { headers: { authorization: `Bearer ${key}` } });
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.getReader();
  let text = "";
  while (text.split("event: stats").length < 4) text += new TextDecoder().decode((await reader.read()).value);
  expect(JSON.parse(text.split("\n\n")[0]!.split("data: ")[1]!).buckets).toHaveLength(60);
  await reader.cancel();
});
