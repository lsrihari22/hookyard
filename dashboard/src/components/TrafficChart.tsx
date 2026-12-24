import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { clock, compact, niceCeiling } from "../format.ts";
import type { Bucket } from "../types.ts";

const HEIGHT = 190;
const TOP = 10;
const BOTTOM = 22;
const LEFT = 40;
const PLOT = HEIGHT - TOP - BOTTOM;

function column(x: number, top: number, width: number, height: number) {
  const r = Math.min(4, width / 2, height);
  return `M${x},${top + height}V${top + r}Q${x},${top} ${x + r},${top}H${x + width - r}Q${x + width},${top} ${x + width},${top + r}V${top + height}Z`;
}

export function TrafficChart({ buckets }: { buckets: Bucket[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  const [active, setActive] = useState<number | null>(null);
  const [table, setTable] = useState(false);

  useEffect(() => {
    if (!box.current) return;
    const observer = new ResizeObserver(([entry]) => entry && setWidth(entry.contentRect.width));
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [table]);

  const max = niceCeiling(Math.max(0, ...buckets.map((bucket) => bucket.succeeded + bucket.failed)));
  const band = (width - LEFT) / Math.max(1, buckets.length);
  const bar = Math.max(1, Math.min(24, band - 2));
  const y = (value: number) => TOP + PLOT - (value / max) * PLOT;
  const shown = active === null ? undefined : buckets[active];

  const point = (event: PointerEvent<SVGSVGElement>) => {
    const x = event.clientX - event.currentTarget.getBoundingClientRect().left - LEFT;
    setActive(Math.max(0, Math.min(buckets.length - 1, Math.floor(x / band))));
  };
  const step = (event: KeyboardEvent) => {
    const move = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (!move) return;
    event.preventDefault();
    setActive((current) => Math.max(0, Math.min(buckets.length - 1, (current ?? buckets.length - 1) + move)));
  };

  return (
    <section className="card p-4" aria-labelledby="traffic-title">
      <div className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-1">
        <h2 id="traffic-title" className="text-sm font-semibold">Delivery attempts, last 5 minutes</h2>
        <span className="flex items-center gap-1.5 text-xs text-muted"><i className="size-2.5 rounded-xs bg-[var(--delivered)]" />Delivered</span>
        <span className="flex items-center gap-1.5 text-xs text-muted"><i className="size-2.5 rounded-xs bg-[var(--failed)]" />Failed</span>
        <button className="btn ml-auto" aria-pressed={table} onClick={() => setTable(!table)}>{table ? "Show chart" : "Show table"}</button>
      </div>
      {table ? (
        <div className="max-h-[190px] overflow-auto" tabIndex={0} role="region" aria-label="Attempts table">
          <table className="w-full text-right text-xs tabular-nums">
            <thead className="sticky top-0 bg-card text-muted">
              <tr><th className="py-1 text-left font-medium">5 seconds from</th><th className="font-medium">Delivered</th><th className="font-medium">Failed</th></tr>
            </thead>
            <tbody>
              {buckets.toReversed().map((bucket) => (
                <tr key={bucket.at} className="border-t border-line"><td className="py-1 text-left">{clock(bucket.at)}</td><td>{bucket.succeeded}</td><td>{bucket.failed}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div ref={box} className="relative">
          <svg
            width={width} height={HEIGHT} className="block" role="img" tabIndex={0}
            aria-label="Delivered and failed attempts in 5 second steps. Use the arrow keys to read values."
            onPointerMove={point} onPointerLeave={() => setActive(null)} onBlur={() => setActive(null)} onKeyDown={step}
          >
            {[0, max / 2, max].map((tick) => (
              <g key={tick}>
                <line x1={LEFT} x2={width} y1={y(tick)} y2={y(tick)} stroke="var(--line)" />
                <text x={LEFT - 8} y={y(tick) + 4} textAnchor="end" fontSize="11" fill="var(--muted)">{compact(tick)}</text>
              </g>
            ))}
            {active !== null && <rect x={LEFT + active * band} y={TOP} width={band} height={PLOT} fill="var(--line)" opacity="0.6" />}
            {buckets.map((bucket, index) => {
              const x = LEFT + index * band + (band - bar) / 2;
              const ok = (bucket.succeeded / max) * PLOT;
              const bad = (bucket.failed / max) * PLOT;
              const gap = ok > 0 && bad > 3 ? 2 : 0;
              return (
                <g key={bucket.at}>
                  {ok > 0 && (bad > 0
                    ? <rect x={x} y={y(bucket.succeeded)} width={bar} height={ok} fill="var(--delivered)" />
                    : <path d={column(x, y(bucket.succeeded), bar, ok)} fill="var(--delivered)" />)}
                  {bad > 0 && <path d={column(x, y(bucket.succeeded + bucket.failed), bar, bad - gap)} fill="var(--failed)" />}
                </g>
              );
            })}
            {buckets.map((bucket, index) =>
              index % 12 === 0 && (
                <text key={bucket.at} x={LEFT + index * band} y={HEIGHT - 6} fontSize="11" fill="var(--muted)">{clock(bucket.at).slice(0, 5)}</text>
              ))}
          </svg>
          {shown && active !== null && (
            <div
              role="status"
              className="card pointer-events-none absolute top-1 px-3 py-2 text-xs shadow-lg"
              style={active < buckets.length / 2 ? { left: LEFT + (active + 1) * band + 8 } : { right: width - LEFT - active * band + 8 }}
            >
              <p className="text-muted">{clock(shown.at)}</p>
              <p className="mt-1 flex items-center gap-1.5"><i className="size-2 rounded-xs bg-[var(--delivered)]" /><b>{shown.succeeded}</b> delivered</p>
              <p className="flex items-center gap-1.5"><i className="size-2 rounded-xs bg-[var(--failed)]" /><b>{shown.failed}</b> failed</p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
