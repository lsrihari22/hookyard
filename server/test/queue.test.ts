import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { transaction, type Db } from "../src/db.ts";
import { publish } from "../src/events.ts";
import { deleteEndpoint } from "../src/endpoints.ts";
import { claim, complete, deleteOldEvents, inBatches, purgeDeletedEndpoints, recoverExpiredLeases } from "../src/queue.ts";
import { createTestDb, failure, ok, queueOptions, seedEndpoint } from "./helpers.ts";

let db: Db;
let drop: () => Promise<void>;
beforeAll(async () => {
  ({ db, drop } = await createTestDb());
});
afterAll(() => drop());
beforeEach(() => db.query("truncate projects cascade"));

async function publishMany(projectId: string, count: number, type = "order.paid", maxAttempts = 10) {
  for (let n = 0; n < count; n++) await publish(db, projectId, { type, payload: { n } }, maxAttempts);
}
const statuses = async () =>
  (await db.query<{ status: string }>("select status from deliveries order by created_at")).rows.map((row) => row.status);

describe("claiming", () => {
  it("never hands the same delivery to two workers", async () => {
    const { projectId } = await seedEndpoint(db, { maxInFlight: 100 });
    await seedEndpoint(db, { projectId, maxInFlight: 100 });
    await publishMany(projectId, 60);
    const seen: string[] = [];
    const deadline = Date.now() + 10_000;
    await Promise.all(
      Array.from({ length: 12 }, async (_, worker) => {
        while (seen.length < 120 && Date.now() < deadline) {
          seen.push(...(await claim(db, `w${worker}`, 5, queueOptions)).map((d) => d.id));
        }
      }),
    );
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
    const { rows } = await db.query<{ id: string }>("select id from deliveries where status = 'delivering' and attempts = 1");
    expect(rows.map((row) => row.id).sort()).toEqual(seen.sort());
  });

  it("never exceeds an endpoint's limit when workers race", async () => {
    const { projectId } = await seedEndpoint(db, { maxInFlight: 3 });
    await publishMany(projectId, 60);
    for (let round = 0; round < 15; round++) {
      const batches = await Promise.all(Array.from({ length: 12 }, (_, worker) => claim(db, `w${worker}`, 2, queueOptions)));
      const claimed = batches.flat();
      const { rows } = await db.query<{ count: number }>("select count(*)::int as count from deliveries where status = 'delivering'");
      expect(rows[0]!.count).toBeLessThanOrEqual(3);
      await Promise.all(claimed.map((delivery) => complete(db, delivery, "w", ok, 0, queueOptions)));
    }
  });

  it("shares a small batch between endpoints instead of draining the busiest one", async () => {
    const busy = await seedEndpoint(db, { maxInFlight: 100, eventTypes: ["busy"] });
    const quiet = await seedEndpoint(db, { projectId: busy.projectId, maxInFlight: 100, eventTypes: ["quiet"] });
    await publishMany(busy.projectId, 30, "busy");
    await publishMany(busy.projectId, 2, "quiet");
    const claimed = await claim(db, "w", 6, queueOptions);
    expect(claimed.filter((d) => d.endpointId === quiet.endpointId)).toHaveLength(2);
    expect(claimed.filter((d) => d.endpointId === busy.endpointId)).toHaveLength(4);
  });

  it("does not block publishing while a claim is open", async () => {
    const { projectId } = await seedEndpoint(db);
    await publishMany(projectId, 1);
    let published = 0;
    const slowCommitDb = {
      async connect() {
        const client = await db.connect();
        return {
          async query(text: string, values?: unknown[]) {
            if (text === "commit") {
              const attempt = publish(db, projectId, { type: "a", payload: {} }, 3).then((result) => (published = result.deliveries));
              await Promise.race([attempt, new Promise((resolve) => setTimeout(resolve, 1000))]);
              expect(published).toBe(1);
            }
            return client.query(text, values);
          },
          on: () => undefined,
          off: () => undefined,
          release: () => client.release(),
        };
      },
    } as unknown as Db;
    expect(await claim(slowCommitDb, "w", 1, queueOptions)).toHaveLength(1);
  });

  it("looks past an endpoint that is already at its limit", async () => {
    const full = await seedEndpoint(db, { maxInFlight: 1, eventTypes: ["full"] });
    const free = await seedEndpoint(db, { projectId: full.projectId, eventTypes: ["free"] });
    await publishMany(full.projectId, 5, "full");
    expect(await claim(db, "w", 1, queueOptions)).toHaveLength(1);
    await db.query("update endpoints set last_claimed_at = null where id = $1", [full.endpointId]);
    await publishMany(full.projectId, 1, "free");
    expect((await claim(db, "w", 1, queueOptions)).map((d) => d.endpointId)).toEqual([free.endpointId]);
  });

  it("takes turns between endpoints from one claim to the next", async () => {
    const { projectId } = await seedEndpoint(db);
    await seedEndpoint(db, { projectId });
    await seedEndpoint(db, { projectId });
    await publishMany(projectId, 5);
    const claimed = [];
    for (let n = 0; n < 3; n++) claimed.push(...(await claim(db, "w", 1, queueOptions)));
    expect(new Set(claimed.map((d) => d.endpointId)).size).toBe(3);
  });

  it("keeps a project within its share, across endpoints and earlier claims", async () => {
    const big = await seedEndpoint(db, { maxInFlight: 100 });
    await seedEndpoint(db, { projectId: big.projectId, maxInFlight: 100 });
    const small = await seedEndpoint(db);
    await publishMany(big.projectId, 20);
    await publishMany(small.projectId, 2);
    const claimed = await claim(db, "w", 10, queueOptions, { limit: 5, current: new Map([[big.projectId, 2]]) });
    expect(claimed.filter((d) => d.projectId === big.projectId)).toHaveLength(3);
    expect(claimed.filter((d) => d.projectId === small.projectId)).toHaveLength(2);
    const next = await claim(db, "w", 10, queueOptions, { limit: 5, current: new Map([[big.projectId, 5]]) });
    expect(next).toHaveLength(0);
  });

  it("skips paused endpoints and deliveries that are not due", async () => {
    const paused = await seedEndpoint(db);
    await publishMany(paused.projectId, 1);
    await db.query("update endpoints set status = 'paused'");
    expect(await claim(db, "w", 5, queueOptions)).toHaveLength(0);
    await db.query("update endpoints set status = 'active'");
    await db.query("update deliveries set next_attempt_at = now() + interval '1 minute'");
    expect(await claim(db, "w", 5, queueOptions)).toHaveLength(0);
  });
});

describe("crash recovery", () => {
  it("gives a dead worker's delivery to another worker and ignores the late result", async () => {
    const { projectId } = await seedEndpoint(db);
    await publishMany(projectId, 1);
    const [first] = await claim(db, "crashed", 1, { ...queueOptions, leaseMs: -1 });
    expect(await recoverExpiredLeases(db)).toBe(1);
    const [second] = await claim(db, "healthy", 1, queueOptions);
    expect(second!.id).toBe(first!.id);
    expect(second!.attemptNo).toBe(2);

    expect(await complete(db, first!, "crashed", failure(), 0, queueOptions)).toBe("lease_lost");
    expect(await statuses()).toEqual(["delivering"]);
    expect((await db.query("select consecutive_failures from endpoints")).rows[0].consecutive_failures).toBe(0);
    expect(await complete(db, second!, "healthy", ok, 0, queueOptions)).toBe("recorded");
    expect(await statuses()).toEqual(["succeeded"]);
    const { rows } = await db.query("select attempt_no, succeeded, worker_id from attempts order by attempt_no");
    expect(rows).toEqual([
      { attempt_no: 1, succeeded: false, worker_id: "crashed" },
      { attempt_no: 2, succeeded: true, worker_id: "healthy" },
    ]);
  });

  it("ignores a late success as well as a late failure", async () => {
    const { projectId } = await seedEndpoint(db);
    await publishMany(projectId, 1, "a", 1);
    const [late] = await claim(db, "crashed", 1, { ...queueOptions, leaseMs: -1 });
    await recoverExpiredLeases(db);
    expect(await complete(db, late!, "crashed", ok, 0, queueOptions)).toBe("lease_lost");
    expect(await statuses()).toEqual(["dead"]);
    expect((await db.query("select succeeded from attempts")).rows).toEqual([{ succeeded: false }]);
  });

  it("leaves live leases alone and stops after the last attempt", async () => {
    const { projectId } = await seedEndpoint(db);
    await publishMany(projectId, 1, "a", 1);
    await claim(db, "w", 1, queueOptions);
    expect(await recoverExpiredLeases(db)).toBe(0);
    await db.query("update deliveries set lease_expires_at = now() - interval '1 second'");
    expect(await recoverExpiredLeases(db)).toBe(1);
    expect(await statuses()).toEqual(["dead"]);
  });
});

describe("failures", () => {
  it("retries later, then gives up after the last attempt", async () => {
    const { projectId } = await seedEndpoint(db);
    await publishMany(projectId, 1, "a", 2);
    const [first] = await claim(db, "w", 1, queueOptions);
    await complete(db, first!, "w", failure(), 60_000, queueOptions);
    expect(await statuses()).toEqual(["pending"]);
    expect(await claim(db, "w", 1, queueOptions)).toHaveLength(0);
    await db.query("update deliveries set next_attempt_at = now()");
    const [second] = await claim(db, "w", 1, queueOptions);
    await complete(db, second!, "w", failure(), 60_000, queueOptions);
    expect(await statuses()).toEqual(["dead"]);
  });

  it("opens the circuit, probes with one request, and closes after a success", async () => {
    const { projectId } = await seedEndpoint(db, { maxInFlight: 5 });
    await publishMany(projectId, 20);
    const failing = await claim(db, "w", 5, queueOptions);
    await Promise.all(failing.map((delivery) => complete(db, delivery, "w", failure(), 0, queueOptions)));
    expect(await claim(db, "w", 5, queueOptions)).toHaveLength(0);
    const cooldown = async () =>
      (await db.query<{ s: number }>("select extract(epoch from circuit_open_until - now())::float8 as s from endpoints")).rows[0]!.s;
    expect(await cooldown()).toBeGreaterThan(25);
    expect(await cooldown()).toBeLessThanOrEqual(30);

    await db.query("update endpoints set circuit_open_until = now() - interval '1 second'");
    const probe = await claim(db, "w", 5, queueOptions);
    expect(probe).toHaveLength(1);
    expect(await claim(db, "w", 5, queueOptions)).toHaveLength(0);
    await complete(db, probe[0]!, "w", failure(), 0, queueOptions);
    expect(await cooldown()).toBeGreaterThan(55);

    await db.query("update endpoints set circuit_open_until = now() - interval '1 second'");
    const [secondProbe] = await claim(db, "w", 5, queueOptions);
    await complete(db, secondProbe!, "w", ok, 0, queueOptions);
    expect(await claim(db, "w", 10, queueOptions)).toHaveLength(5);
  });

  it("turns an endpoint off when it answers 410 Gone", async () => {
    const { projectId } = await seedEndpoint(db);
    await publishMany(projectId, 1);
    const [delivery] = await claim(db, "w", 1, queueOptions);
    await complete(db, delivery!, "w", failure(410), 0, queueOptions);
    const { rows } = await db.query("select status, disabled_reason from endpoints");
    expect(rows[0]).toEqual({ status: "disabled", disabled_reason: "The endpoint answered 410 Gone" });
    expect(await claim(db, "w", 1, queueOptions)).toHaveLength(0);
  });
});

it("deletes old events only when their deliveries are finished", async () => {
  const { projectId } = await seedEndpoint(db);
  await publishMany(projectId, 2);
  const [delivery] = await claim(db, "w", 1, queueOptions);
  await complete(db, delivery!, "w", ok, 0, queueOptions);
  await db.query("update events set created_at = now() - interval '40 days'");
  expect(await deleteOldEvents(db, 30)).toBe(1);
  expect(await statuses()).toEqual(["pending"]);
});

it("clears out more than one batch, including events stuck on a disabled endpoint", async () => {
  const { projectId } = await seedEndpoint(db);
  await publishMany(projectId, 7);
  await db.query("update events set created_at = now() - interval '40 days'");
  expect(await inBatches(() => deleteOldEvents(db, 30, 3), 3)).toBe(0);
  await db.query("update endpoints set status = 'disabled'");
  expect(await inBatches(() => deleteOldEvents(db, 30, 3), 3)).toBe(7);
});

it("deletes an endpoint without disturbing publishing or work in progress", async () => {
  const gone = await seedEndpoint(db);
  await seedEndpoint(db, { projectId: gone.projectId });
  await publishMany(gone.projectId, 20);
  const working = await claim(db, "w", 40, queueOptions);
  await db.query("update endpoints set consecutive_failures = 1");
  const results = await Promise.all([
    deleteEndpoint(db, gone.projectId, gone.endpointId),
    ...working.map((delivery) => complete(db, delivery, "w", ok, 0, queueOptions)),
    ...Array.from({ length: 20 }, () => publish(db, gone.projectId, { type: "a", payload: {} }, 3)),
  ]);
  expect(results).toHaveLength(41);
  expect((await publish(db, gone.projectId, { type: "a", payload: {} }, 3)).deliveries).toBe(1);

  await inBatches(() => purgeDeletedEndpoints(db, 7), 7);
  expect((await db.query("select 1 from deliveries where endpoint_id = $1", [gone.endpointId])).rowCount).toBe(0);
  expect((await db.query("select 1 from endpoints")).rowCount).toBe(2);
  await db.query("update endpoints set deleted_at = now() - interval '2 minutes' where deleted_at is not null");
  await purgeDeletedEndpoints(db);
  expect((await db.query("select 1 from endpoints")).rowCount).toBe(1);
});

it("survives losing the connection in the middle of a transaction", async () => {
  const broken = transaction(db, async (tx) => {
    const { rows } = await tx.query<{ pid: number }>("select pg_backend_pid() as pid");
    await db.query("select pg_terminate_backend($1)", [rows[0]!.pid]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await tx.query("select 1");
  });
  await expect(broken).rejects.toThrow();
  expect((await db.query("select 1 as ok")).rows).toEqual([{ ok: 1 }]);
});
