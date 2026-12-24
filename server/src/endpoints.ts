import { encrypt, newSigningSecret } from "./crypto.ts";
import type { Db } from "./db.ts";
import { ApiError, notFound } from "./errors.ts";

export interface EndpointView {
  id: string;
  url: string;
  description: string;
  eventTypes: string[];
  maxInFlight: number;
  status: "active" | "paused" | "disabled";
  disabledReason: string | null;
  circuit: "closed" | "open" | "half_open";
  circuitOpenUntil: string | null;
  consecutiveFailures: number;
  pending: number;
  dead: number;
  createdAt: string;
}

export interface EndpointInput {
  url: string;
  description: string;
  eventTypes: string[];
  maxInFlight: number;
}

const view = (threshold: string) => `
  e.id, e.url, e.description, e.event_types as "eventTypes", e.max_in_flight as "maxInFlight", e.status,
  e.disabled_reason as "disabledReason", e.consecutive_failures as "consecutiveFailures",
  case when e.circuit_open_until > now() then 'open'
       when e.consecutive_failures >= ${threshold} then 'half_open' else 'closed' end as circuit,
  case when e.circuit_open_until > now() then e.circuit_open_until end as "circuitOpenUntil",
  (select count(*)::int from deliveries d where d.endpoint_id = e.id and d.status = 'pending') as pending,
  (select count(*)::int from deliveries d where d.project_id = e.project_id and d.endpoint_id = e.id and d.status = 'dead') as dead,
  e.created_at as "createdAt"`;

export async function listEndpoints(db: Db, projectId: string, threshold: number): Promise<EndpointView[]> {
  const { rows } = await db.query<EndpointView>(
    `select ${view("$2")} from endpoints e where e.deleted_at is null and e.project_id = $1 order by e.created_at, e.id`,
    [projectId, threshold],
  );
  return rows;
}

export async function getEndpoint(db: Db, projectId: string, id: string, threshold: number): Promise<EndpointView> {
  const { rows } = await db.query<EndpointView>(
    `select ${view("$3")} from endpoints e where e.deleted_at is null and e.project_id = $1 and e.id = $2`,
    [projectId, id, threshold],
  );
  if (!rows[0]) throw notFound("Endpoint");
  return rows[0];
}

export async function createEndpoint(db: Db, projectId: string, input: EndpointInput, masterKey: Buffer) {
  const secret = newSigningSecret();
  const { rows } = await db.query<{ id: string }>(
    `insert into endpoints (project_id, url, description, event_types, max_in_flight, secret_enc)
     values ($1, $2, $3, $4, $5, $6) returning id`,
    [projectId, input.url, input.description, input.eventTypes, input.maxInFlight, encrypt(secret, masterKey)],
  );
  return { id: rows[0]!.id, secret };
}

export async function updateEndpoint(
  db: Db,
  projectId: string,
  id: string,
  change: Partial<EndpointInput> & { status?: "active" | "paused" | undefined },
) {
  const { rowCount } = await db.query(
    `update endpoints set
       url = coalesce($3, url), description = coalesce($4, description),
       event_types = coalesce($5, event_types), max_in_flight = coalesce($6, max_in_flight),
       status = coalesce($7, status),
       disabled_reason = case when $7::text is null then disabled_reason end,
       consecutive_failures = case when $7::text = 'active' then 0 else consecutive_failures end,
       circuit_trips = case when $7::text = 'active' then 0 else circuit_trips end,
       circuit_open_until = case when $7::text = 'active' then null else circuit_open_until end
     where project_id = $1 and id = $2 and deleted_at is null`,
    [projectId, id, change.url, change.description, change.eventTypes, change.maxInFlight, change.status],
  );
  if (!rowCount) throw notFound("Endpoint");
}

export async function deleteEndpoint(db: Db, projectId: string, id: string) {
  const { rowCount } = await db.query(
    "update endpoints set deleted_at = now(), status = 'disabled' where project_id = $1 and id = $2 and deleted_at is null",
    [projectId, id],
  );
  if (!rowCount) throw notFound("Endpoint");
}

export async function rotateSecret(db: Db, projectId: string, id: string, masterKey: Buffer, overlapHours = 24) {
  const secret = newSigningSecret();
  const { rowCount } = await db.query(
    `update endpoints set previous_secret_enc = secret_enc, secret_enc = $3,
       previous_secret_expires_at = now() + $4 * interval '1 hour'
     where project_id = $1 and id = $2 and deleted_at is null
       and (previous_secret_expires_at is null or previous_secret_expires_at <= now())`,
    [projectId, id, encrypt(secret, masterKey), overlapHours],
  );
  if (!rowCount) {
    const { rowCount: exists } = await db.query("select 1 from endpoints where project_id = $1 and id = $2 and deleted_at is null", [projectId, id]);
    if (!exists) throw notFound("Endpoint");
    throw new ApiError(409, "rotation_active", "The previous secret is still valid. Create a new one after its 24 hours are over");
  }
  return { secret, previousSecretValidHours: overlapHours };
}
