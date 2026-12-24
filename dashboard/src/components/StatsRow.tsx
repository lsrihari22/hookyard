import { compact, duration } from "../format.ts";
import type { Stats } from "../types.ts";

export function StatsRow({ stats }: { stats: Stats | null }) {
  const total = stats ? stats.succeeded + stats.failed : 0;
  const tiles: [string, string, string][] = [
    ["Waiting", stats ? compact(stats.pending) : "–", stats && stats.oldestDueSeconds >= 1 ? `oldest is ${duration(stats.oldestDueSeconds * 1000)} late` : "nothing overdue"],
    ["Sending now", stats ? compact(stats.delivering) : "–", "requests in progress"],
    ["Attempts delivered", total ? `${((stats!.succeeded / total) * 100).toFixed(1)}%` : "–", `${compact(total)} attempts in 5 min`],
    ["Median response", duration(stats?.p50Ms ?? null), `95% within ${duration(stats?.p95Ms ?? null)}`],
    ["Gave up", stats ? compact(stats.dead) : "–", "can be replayed"],
  ];
  return (
    <section aria-label="Summary" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      {tiles.map(([label, value, note]) => (
        <div key={label} className="card px-4 py-3">
          <p className="text-[13px] text-muted">{label}</p>
          <p className="mt-0.5 text-2xl font-semibold">{value}</p>
          <p className="text-xs text-muted">{note}</p>
        </div>
      ))}
    </section>
  );
}
