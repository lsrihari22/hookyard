import { newEventId, sha256 } from "./crypto.ts";
import { transaction, type Db } from "./db.ts";
import { ApiError } from "./errors.ts";

export interface PublishInput {
  type: string;
  payload: unknown;
  idempotencyKey?: string | undefined;
}

export interface PublishResult {
  id: string;
  deliveries: number;
  duplicate: boolean;
}

export async function publish(db: Db, projectId: string, input: PublishInput, maxAttempts: number): Promise<PublishResult> {
  const payload = JSON.stringify(input.payload);
  const requestHash = sha256(`${input.type}\n${payload}`);
  const id = newEventId();

  return transaction(db, async (tx) => {
    const inserted = await tx.query(
      `insert into events (id, project_id, type, payload, idempotency_key, request_hash)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (project_id, idempotency_key) where idempotency_key is not null do nothing`,
      [id, projectId, input.type, payload, input.idempotencyKey ?? null, requestHash],
    );

    if (!inserted.rowCount) {
      const { rows } = await tx.query<{ id: string; request_hash: string; deliveries: number }>(
        `select id, request_hash, (select count(*)::int from deliveries where event_id = events.id) as deliveries
         from events where project_id = $1 and idempotency_key = $2`,
        [projectId, input.idempotencyKey],
      );
      const original = rows[0];
      if (!original) throw new ApiError(409, "idempotency_conflict", "The original event was just removed, try again");
      if (original.request_hash !== requestHash) {
        throw new ApiError(409, "idempotency_conflict", "This Idempotency-Key was already used with a different event");
      }
      return { id: original.id, deliveries: original.deliveries, duplicate: true };
    }

    const { rowCount } = await tx.query(
      `insert into deliveries (project_id, event_id, endpoint_id, max_attempts)
       select project_id, $2, id, $4 from endpoints
       where project_id = $1 and status <> 'disabled' and (event_types = '{}' or $3 = any(event_types))`,
      [projectId, id, input.type, maxAttempts],
    );
    return { id, deliveries: rowCount ?? 0, duplicate: false };
  });
}
