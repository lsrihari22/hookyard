import { z } from "zod";
import type { Db } from "./db.ts";
import { ApiError, notFound } from "./errors.ts";

export type DeliveryStatus = "pending" | "delivering" | "succeeded" | "dead";

export interface DeliveryFilter {
  status?: DeliveryStatus | undefined;
  endpointId?: string | undefined;
  cursor?: string | undefined;
  limit: number;
}

const summary = `
  d.id, d.event_id as "eventId", ev.type as "eventType", d.endpoint_id as "endpointId", e.url, d.status,
  d.attempts, d.max_attempts as "maxAttempts", d.last_status_code as "lastStatusCode", d.last_error as "lastError",
  case when d.status = 'pending' then d.next_attempt_at end as "nextAttemptAt",
  d.created_at as "createdAt", d.completed_at as "completedAt"`;
const joins = "from deliveries d join events ev on ev.id = d.event_id join endpoints e on e.id = d.endpoint_id and e.deleted_at is null";

function isRealTime(time: string): boolean {
  const date = new Date(`${time.slice(0, 19).replace(" ", "T")}Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === time.slice(0, 10);
}

export function decodeCursor(cursor: string): [string, string] {
  const [time, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const validTime = time && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d{1,6})?\+00$/.test(time) && isRealTime(time);
  if (!validTime || !id || !z.uuid().safeParse(id).success) {
    throw new ApiError(400, "invalid_request", "cursor is not valid");
  }
  return [time, id];
}

export async function listDeliveries(db: Db, projectId: string, filter: DeliveryFilter) {
  const [time, id] = filter.cursor ? decodeCursor(filter.cursor) : [null, null];
  const { rows } = await db.query<Record<string, unknown> & { position: string }>(
    `select ${summary}, (d.created_at at time zone 'UTC')::text || '+00|' || d.id as position ${joins}
     where d.project_id = $1
       and ($2::text is null or d.status = $2) and ($3::uuid is null or d.endpoint_id = $3)
       and ($4::timestamptz is null or (d.created_at, d.id) < ($4, $5::uuid))
     order by d.created_at desc, d.id desc limit $6`,
    [projectId, filter.status ?? null, filter.endpointId ?? null, time, id, filter.limit + 1],
  );
  const page = rows.slice(0, filter.limit);
  const last = page.at(-1);
  return {
    items: page.map(({ position: _position, ...item }) => item),
    nextCursor: rows.length > filter.limit && last ? Buffer.from(last.position).toString("base64url") : null,
  };
}

export async function getDelivery(db: Db, projectId: string, id: string) {
  const { rows } = await db.query(
    `select ${summary}, ev.payload ${joins} where d.project_id = $1 and d.id = $2`,
    [projectId, id],
  );
  if (!rows[0]) throw notFound("Delivery");
  const attempts = await db.query(
    `select attempt_no as "attemptNo", succeeded, status_code as "statusCode", error, response_snippet as "responseSnippet",
            duration_ms as "durationMs", worker_id as "workerId", finished_at as "finishedAt"
     from attempts where delivery_id = $1 order by attempt_no desc limit 100`,
    [id],
  );
  return { ...rows[0], attemptLog: attempts.rows };
}

export async function replayDelivery(db: Db, projectId: string, id: string, maxAttempts: number) {
  const { rowCount } = await db.query(
    `update deliveries set status = 'pending', next_attempt_at = now(), max_attempts = attempts + $3, completed_at = null
     where project_id = $1 and id = $2 and status in ('dead', 'succeeded')
       and exists (select 1 from endpoints e where e.id = deliveries.endpoint_id and e.deleted_at is null)`,
    [projectId, id, maxAttempts],
  );
  if (rowCount) return;
  const { rowCount: exists } = await db.query(`select 1 ${joins} where d.project_id = $1 and d.id = $2`, [projectId, id]);
  if (!exists) throw notFound("Delivery");
  throw new ApiError(409, "not_finished", "This delivery is still in progress");
}

export async function replayDead(db: Db, projectId: string, endpointId: string, maxAttempts: number) {
  const { rowCount } = await db.query(
    `update deliveries set status = 'pending', next_attempt_at = now(), max_attempts = attempts + $3, completed_at = null
     where project_id = $1 and endpoint_id = $2 and status = 'dead'`,
    [projectId, endpointId, maxAttempts],
  );
  return { replayed: rowCount ?? 0 };
}
