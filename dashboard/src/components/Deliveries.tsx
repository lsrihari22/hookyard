import { useCallback, useEffect, useState } from "react";
import { usePolled, type Api } from "../api.ts";
import { clock, duration, prettyJson } from "../format.ts";
import type { Delivery, DeliveryDetail, DeliveryStatus } from "../types.ts";
import { Badge } from "./Badge.tsx";
import { Modal } from "./Modal.tsx";

const labels: Record<DeliveryStatus, string> = { pending: "Waiting", delivering: "Sending", succeeded: "Delivered", dead: "Gave up" };

function Status({ delivery }: { delivery: Delivery }) {
  if (delivery.status === "succeeded") return <Badge tone="good">Delivered</Badge>;
  if (delivery.status === "dead") return <Badge tone="critical">Gave up</Badge>;
  if (delivery.status === "pending" && delivery.attempts > 0) return <Badge tone="warning">Retrying</Badge>;
  return <Badge tone="neutral">{labels[delivery.status]}</Badge>;
}

interface Page {
  items: Delivery[];
  nextCursor: string | null;
}

export function DeliveriesPanel({ api, endpointId, onClearEndpoint }: { api: Api; endpointId: string; onClearEndpoint: () => void }) {
  const [status, setStatus] = useState<DeliveryStatus | "">("");
  const [cursors, setCursors] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const cursor = cursors.at(-1);

  useEffect(() => setCursors([]), [status, endpointId]);

  const load = useCallback(() => {
    const query = new URLSearchParams({ limit: "15" });
    if (status) query.set("status", status);
    if (endpointId) query.set("endpointId", endpointId);
    if (cursor) query.set("cursor", cursor);
    return api.request<Page>("GET", `/deliveries?${query}`);
  }, [api, status, endpointId, cursor]);
  const { data, error } = usePolled(load, 2000);

  return (
    <section className="card" aria-labelledby="deliveries-title">
      <div className="flex flex-wrap items-center gap-2 p-4 pb-3">
        <h2 id="deliveries-title" className="mr-auto text-sm font-semibold">Deliveries</h2>
        {endpointId && <button className="btn" onClick={onClearEndpoint}>Show all endpoints</button>}
        <select aria-label="Status" className="btn" value={status} onChange={(event) => setStatus(event.target.value as DeliveryStatus | "")}>
          <option value="">Every status</option>
          {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
      {error && <p role="alert" className="px-4 pb-3 text-sm">{error}</p>}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-left text-[13px]">
          <thead className="text-muted">
            <tr className="border-t border-line">
              {["Created", "Event", "Endpoint", "Status", "Attempts", "Last answer"].map((title) => <th key={title} className="px-4 py-2 font-medium">{title}</th>)}
            </tr>
          </thead>
          <tbody>
            {data?.items.map((delivery) => (
              <tr key={delivery.id} className="border-t border-line hover:bg-page">
                <td className="px-4 py-2 tabular-nums">{clock(delivery.createdAt)}</td>
                <td className="px-4 py-2"><button className="cursor-pointer font-mono text-accent underline-offset-2 hover:underline" onClick={() => setSelected(delivery.id)}>{delivery.eventType}</button></td>
                <td className="max-w-[230px] truncate px-4 py-2 font-mono text-xs text-muted" title={delivery.url}>{delivery.url}</td>
                <td className="px-4 py-2"><Status delivery={delivery} /></td>
                <td className="px-4 py-2 tabular-nums">{delivery.attempts} of {delivery.maxAttempts}</td>
                <td className="max-w-[200px] truncate px-4 py-2 text-muted" title={delivery.lastError ?? ""}>{delivery.lastError ?? (delivery.lastStatusCode ? `HTTP ${delivery.lastStatusCode}` : "–")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data?.items.length === 0 && <p className="border-t border-line p-4 text-sm text-muted">No deliveries match.</p>}
      <div className="flex justify-end gap-2 border-t border-line p-3">
        <button className="btn" disabled={cursors.length === 0} onClick={() => setCursors(cursors.slice(0, -1))}>Newer</button>
        <button className="btn" disabled={!data?.nextCursor} onClick={() => data?.nextCursor && setCursors([...cursors, data.nextCursor])}>Older</button>
      </div>
      {selected && <DeliveryDialog key={selected} api={api} id={selected} onClose={() => setSelected(null)} />}
    </section>
  );
}

function DeliveryDialog({ api, id, onClose }: { api: Api; id: string; onClose: () => void }) {
  const load = useCallback(() => api.request<DeliveryDetail>("GET", `/deliveries/${id}`), [api, id]);
  const { data, error, refresh } = usePolled(load, 1500);
  const [problem, setProblem] = useState<string | null>(null);
  const replay = async () => {
    setProblem(null);
    try {
      await api.request("POST", `/deliveries/${id}/replay`);
    } catch (failure) {
      setProblem((failure as Error).message);
    }
    await refresh();
  };
  return (
    <Modal title="Delivery" wide onClose={onClose}>
      {(error ?? problem) && <p role="alert" className="mb-3 text-sm">{error ?? problem}</p>}
      {data && (
        <div className="grid gap-4 text-sm">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <Status delivery={data} />
            <span className="font-mono">{data.eventType}</span>
            {data.nextAttemptAt && data.attempts > 0 && <span className="text-muted">next try {clock(data.nextAttemptAt)}</span>}
            {(data.status === "dead" || data.status === "succeeded") && <button className="btn ml-auto" onClick={replay}>Replay</button>}
          </div>
          <p className="font-mono text-xs break-all text-muted">{data.eventId}<br />{data.url}</p>
          <div>
            <h3 className="mb-1.5 font-medium">Payload</h3>
            <pre className="field max-h-48 overflow-auto font-mono text-xs" tabIndex={0}>{prettyJson(data.payload)}</pre>
          </div>
          <div>
            <h3 className="mb-1.5 font-medium">Attempts</h3>
            {data.attemptLog.length === 0 && <p className="text-muted">Not tried yet.</p>}
            <ol>
              {data.attemptLog.map((attempt) => (
                <li key={attempt.attemptNo} className="border-t border-line py-2">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    <Badge tone={attempt.succeeded ? "good" : "critical"}>{`#${attempt.attemptNo} ${attempt.error ?? `HTTP ${attempt.statusCode}`}`}</Badge>
                    <span className="ml-auto text-xs text-muted tabular-nums">{clock(attempt.finishedAt)} · {duration(attempt.durationMs)} · {attempt.workerId}</span>
                  </div>
                  {attempt.responseSnippet && <pre className="mt-1 overflow-auto font-mono text-xs text-muted">{attempt.responseSnippet}</pre>}
                </li>
              ))}
            </ol>
          </div>
        </div>
      )}
    </Modal>
  );
}
