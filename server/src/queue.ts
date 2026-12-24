import { transaction, type Db } from "./db.ts";
import type { Outcome } from "./send.ts";

export interface QueueOptions {
  leaseMs: number;
  circuitThreshold: number;
  circuitCooldownMs: number;
}

export interface ProjectUse {
  limit: number;
  current: Map<string, number>;
}

export interface ClaimedDelivery {
  id: string;
  projectId: string;
  endpointId: string;
  leaseToken: string;
  attemptNo: number;
  maxAttempts: number;
  eventId: string;
  payload: string;
  url: string;
  secretEnc: string;
  previousSecretEnc: string | null;
}

const MAX_COOLDOWN_MS = 3_600_000;

export async function claim(db: Db, workerId: string, limit: number, options: QueueOptions, projects?: ProjectUse): Promise<ClaimedDelivery[]> {
  const projectLimit = projects?.limit ?? limit;
  const usage = [...(projects?.current ?? [])];
  const fullProjects = usage.filter(([, count]) => count >= projectLimit).map(([id]) => id);
  return transaction(db, async (tx) => {
    const locked = await tx.query<{ id: string }>(
      `select e.id from endpoints e
       where e.status = 'active'
         and (e.circuit_open_until is null or e.circuit_open_until <= now())
         and e.project_id <> all($2::uuid[])
         and exists (select 1 from deliveries d
                     where d.endpoint_id = e.id and d.status = 'pending' and d.next_attempt_at <= now())
         and (select count(*) from deliveries d where d.endpoint_id = e.id and d.status = 'delivering')
             < case when e.consecutive_failures >= $3 then 1 else e.max_in_flight end
       order by e.last_claimed_at nulls first
       limit $1
       for no key update of e skip locked`,
      [limit, fullProjects, options.circuitThreshold],
    );
    if (!locked.rowCount) return [];
    const endpointIds = locked.rows.map((row) => row.id);

    await tx.query("update endpoints set last_claimed_at = clock_timestamp() where id = any($1)", [endpointIds]);

    const { rows } = await tx.query<ClaimedDelivery>(
      `with room as (
         select e.id, e.project_id,
                case when e.consecutive_failures >= $4 then 1 else e.max_in_flight end
                  - (select count(*)::int from deliveries d where d.endpoint_id = e.id and d.status = 'delivering') as slots
         from endpoints e where e.id = any($1)
       ),
       used as (
         select * from unnest($6::uuid[], $7::int[]) as u(project_id, count)
       ),
       due as (
         select due.id, due.position, room.project_id,
                row_number() over (partition by room.project_id order by due.position) as project_position
         from room
         cross join lateral (
           select picked.id, row_number() over (order by picked.next_attempt_at) as position
           from (
             select d.id, d.next_attempt_at from deliveries d
             where d.endpoint_id = room.id and d.status = 'pending' and d.next_attempt_at <= now()
             order by d.next_attempt_at
             limit greatest(room.slots, 0)
             for update skip locked
           ) picked
         ) due
       ),
       candidates as (
         select due.id from due left join used on used.project_id = due.project_id
         where due.project_position + coalesce(used.count, 0) <= $8
         order by due.position
         limit $2
       ),
       claimed as (
         update deliveries d
         set status = 'delivering', attempts = d.attempts + 1, worker_id = $3,
             lease_token = gen_random_uuid(), lease_expires_at = now() + $5 * interval '1 millisecond'
         from candidates c where d.id = c.id
         returning d.*
       )
       select c.id, c.project_id as "projectId", c.endpoint_id as "endpointId", c.lease_token as "leaseToken",
              c.attempts as "attemptNo", c.max_attempts as "maxAttempts", c.event_id as "eventId",
              ev.payload, e.url, e.secret_enc as "secretEnc",
              case when e.previous_secret_expires_at > now() then e.previous_secret_enc end as "previousSecretEnc"
       from claimed c join events ev on ev.id = c.event_id join endpoints e on e.id = c.endpoint_id`,
      [endpointIds, limit, workerId, options.circuitThreshold, options.leaseMs,
        usage.map(([id]) => id), usage.map(([, count]) => count), projectLimit],
    );
    return rows;
  });
}

export type CompletionResult = "recorded" | "lease_lost";

class LeaseLost extends Error {}

export async function complete(
  db: Db,
  delivery: ClaimedDelivery,
  workerId: string,
  outcome: Outcome,
  retryDelayMs: number,
  options: QueueOptions,
): Promise<CompletionResult> {
  return outcome.succeeded
    ? completeSuccess(db, delivery, workerId, outcome)
    : completeFailure(db, delivery, workerId, outcome, retryDelayMs, options);
}

async function completeSuccess(db: Db, delivery: ClaimedDelivery, workerId: string, outcome: Outcome): Promise<CompletionResult> {
  const { rows } = await db.query<{ hadFailures: boolean }>({
    name: "complete-success",
    text: `with finished as (
       update deliveries
       set status = 'succeeded', lease_token = null, lease_expires_at = null, last_status_code = $4, last_error = null, completed_at = now()
       where id = $1 and lease_token = $2
       returning id, project_id, endpoint_id
     ),
     logged as (
       insert into attempts (project_id, delivery_id, attempt_no, succeeded, status_code, response_snippet, duration_ms, worker_id)
       select project_id, id, $3, true, $4, $5, $6, $7 from finished
     )
     select e.consecutive_failures > 0 as "hadFailures" from finished f join endpoints e on e.id = f.endpoint_id`,
    values: [delivery.id, delivery.leaseToken, delivery.attemptNo, outcome.statusCode, outcome.snippet, outcome.durationMs, workerId],
  });
  if (!rows[0]) return "lease_lost";
  if (rows[0].hadFailures) {
    await db.query(
      "update endpoints set consecutive_failures = 0, circuit_trips = 0, circuit_open_until = null where id = $1 and consecutive_failures > 0",
      [delivery.endpointId],
    );
  }
  return "recorded";
}

async function completeFailure(
  db: Db,
  delivery: ClaimedDelivery,
  workerId: string,
  outcome: Outcome,
  retryDelayMs: number,
  options: QueueOptions,
): Promise<CompletionResult> {
  const status = delivery.attemptNo >= delivery.maxAttempts ? "dead" : "pending";
  try {
    await transaction(db, async (tx) => {
      await tx.query(
        `update endpoints
         set consecutive_failures = consecutive_failures + 1,
             circuit_trips = circuit_trips + case when consecutive_failures + 1 >= $2
               and (circuit_open_until is null or circuit_open_until <= now()) then 1 else 0 end,
             circuit_open_until = case when consecutive_failures + 1 >= $2
               and (circuit_open_until is null or circuit_open_until <= now())
               then now() + least($3::float8 * power(2, least(circuit_trips, 20)), $4::float8) * interval '1 millisecond'
               else circuit_open_until end,
             disabled_reason = case when $5::boolean and status = 'active' then 'The endpoint answered 410 Gone' else disabled_reason end,
             status = case when $5::boolean and status = 'active' then 'disabled' else status end
         where id = $1`,
        [delivery.endpointId, options.circuitThreshold, options.circuitCooldownMs, MAX_COOLDOWN_MS, outcome.statusCode === 410],
      );
      const updated = await tx.query(
        `update deliveries
         set status = $3, lease_token = null, lease_expires_at = null, last_status_code = $4, last_error = $5,
             next_attempt_at = case when $3 = 'pending' then now() + $6 * interval '1 millisecond' else next_attempt_at end,
             completed_at = case when $3 = 'pending' then null else now() end
         where id = $1 and lease_token = $2`,
        [delivery.id, delivery.leaseToken, status, outcome.statusCode, outcome.error, retryDelayMs],
      );
      if (!updated.rowCount) throw new LeaseLost();
      await tx.query(
        `insert into attempts (project_id, delivery_id, attempt_no, succeeded, status_code, error, response_snippet, duration_ms, worker_id)
         values ($1, $2, $3, false, $4, $5, $6, $7, $8)`,
        [delivery.projectId, delivery.id, delivery.attemptNo, outcome.statusCode, outcome.error, outcome.snippet, outcome.durationMs, workerId],
      );
    });
    return "recorded";
  } catch (error) {
    if (error instanceof LeaseLost) return "lease_lost";
    throw error;
  }
}

export async function recoverExpiredLeases(db: Db, limit = 500): Promise<number> {
  const { rows } = await db.query<{ count: number }>(
    `with expired as (
       select id, lease_expires_at, worker_id from deliveries
       where status = 'delivering' and lease_expires_at < now()
       limit $1 for update skip locked
     ),
     recovered as (
       update deliveries d
       set status = case when d.attempts >= d.max_attempts then 'dead' else 'pending' end,
           completed_at = case when d.attempts >= d.max_attempts then now() end,
           next_attempt_at = now(), lease_token = null, lease_expires_at = null,
           last_status_code = null, last_error = 'worker stopped before reporting a result'
       from expired x where d.id = x.id
       returning d.id, d.project_id, d.attempts, d.last_error, x.worker_id
     ),
     logged as (
       insert into attempts (project_id, delivery_id, attempt_no, succeeded, error, duration_ms, worker_id)
       select project_id, id, attempts, false, last_error, 0, worker_id from recovered
     )
     select count(*)::int as count from recovered`,
    [limit],
  );
  return rows[0]?.count ?? 0;
}

export async function deleteOldEvents(db: Db, retentionDays: number, limit = 1000): Promise<number> {
  const { rowCount } = await db.query(
    `delete from events where id in (
       select ev.id from events ev
       where ev.created_at < now() - $1 * interval '1 day'
         and not exists (select 1 from deliveries d join endpoints e on e.id = d.endpoint_id
                         where d.event_id = ev.id and d.status in ('pending', 'delivering') and e.status <> 'disabled')
       order by ev.created_at limit $2)`,
    [retentionDays, limit],
  );
  return rowCount ?? 0;
}

export async function purgeDeletedEndpoints(db: Db, limit = 1000, graceSeconds = 60): Promise<number> {
  const { rowCount } = await db.query(
    `delete from deliveries where id in (
       select d.id from endpoints e join deliveries d on d.endpoint_id = e.id where e.deleted_at is not null limit $1)`,
    [limit],
  );
  if (rowCount) return rowCount;
  await db.query(
    `delete from endpoints e where e.deleted_at < now() - $1 * interval '1 second'
       and not exists (select 1 from deliveries d where d.endpoint_id = e.id)`,
    [graceSeconds],
  );
  return 0;
}

export async function inBatches(work: () => Promise<number>, size = 1000, maxBatches = 100): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const count = await work();
    total += count;
    if (count < size) break;
  }
  return total;
}
