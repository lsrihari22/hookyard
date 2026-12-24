import type { Db } from "./db.ts";

export const BUCKET_SECONDS = 5;
export const BUCKETS = 60;

export interface Stats {
  pending: number;
  delivering: number;
  dead: number;
  oldestDueSeconds: number;
  succeeded: number;
  failed: number;
  p50Ms: number | null;
  p95Ms: number | null;
  buckets: { at: string; succeeded: number; failed: number }[];
}

export async function getStats(db: Db, projectId: string): Promise<Stats> {
  const { rows } = await db.query<Stats>(
    `with recent as (
       select succeeded, duration_ms, date_bin($2 * interval '1 second', finished_at, 'epoch') as bucket
       from attempts
       where project_id = $1
         and finished_at >= date_bin($2 * interval '1 second', now(), 'epoch') - ($3 - 1) * $2 * interval '1 second'
     ),
     counted as (
       select bucket, count(*) filter (where succeeded)::int as ok, count(*) filter (where not succeeded)::int as bad
       from recent group by bucket
     ),
     series as (
       select date_bin($2 * interval '1 second', now(), 'epoch') - n * $2 * interval '1 second' as at
       from generate_series(0, $3::int - 1) n
     ),
     queue as (
       select count(*) filter (where d.status = 'pending')::int as pending,
              count(*) filter (where d.status = 'delivering')::int as delivering,
              coalesce(extract(epoch from now() - min(d.next_attempt_at)
                filter (where d.status = 'pending' and d.next_attempt_at <= now() and e.status = 'active')), 0)::float8 as oldest
       from endpoints e join deliveries d on d.endpoint_id = e.id
       where e.project_id = $1 and e.deleted_at is null and d.status in ('pending', 'delivering')
     )
     select q.pending, q.delivering, q.oldest as "oldestDueSeconds",
       (select count(*)::int from deliveries d join endpoints e on e.id = d.endpoint_id
        where d.project_id = $1 and d.status = 'dead' and e.deleted_at is null) as dead,
       (select count(*)::int from recent where succeeded) as succeeded,
       (select count(*)::int from recent where not succeeded) as failed,
       (select percentile_cont(0.5) within group (order by duration_ms) from recent where succeeded) as "p50Ms",
       (select percentile_cont(0.95) within group (order by duration_ms) from recent where succeeded) as "p95Ms",
       (select json_agg(json_build_object('at', s.at, 'succeeded', coalesce(c.ok, 0), 'failed', coalesce(c.bad, 0)) order by s.at)
        from series s left join counted c on c.bucket = s.at) as buckets
     from queue q`,
    [projectId, BUCKET_SECONDS, BUCKETS],
  );
  return rows[0]!;
}

export function createStatsFeed(db: Db, intervalMs = 1000) {
  type Listener = (stats: Stats) => void;
  const feeds = new Map<string, { listeners: Set<Listener>; timer: NodeJS.Timeout; busy: boolean }>();

  async function tick(projectId: string) {
    const feed = feeds.get(projectId);
    if (!feed || feed.busy) return;
    feed.busy = true;
    try {
      const stats = await getStats(db, projectId);
      for (const listener of feed.listeners) listener(stats);
    } catch (error) {
      console.error("stats failed:", (error as Error).message);
    } finally {
      feed.busy = false;
    }
  }

  return {
    subscribe(projectId: string, listener: Listener) {
      let feed = feeds.get(projectId);
      if (!feed) {
        feed = { listeners: new Set(), timer: setInterval(() => void tick(projectId), intervalMs), busy: false };
        feeds.set(projectId, feed);
      }
      const current = feed;
      current.listeners.add(listener);
      void tick(projectId);
      return () => {
        current.listeners.delete(listener);
        if (current.listeners.size === 0) {
          clearInterval(current.timer);
          feeds.delete(projectId);
        }
      };
    },
  };
}
