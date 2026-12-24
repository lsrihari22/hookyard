import { useCallback, useState, type FormEvent } from "react";
import { usePolled, type Api } from "../api.ts";
import { clock } from "../format.ts";
import type { Endpoint } from "../types.ts";
import { Badge } from "./Badge.tsx";
import { Modal } from "./Modal.tsx";

type Dialog = { kind: "add" } | { kind: "secret"; secret: string; rotated: boolean } | { kind: "delete" | "rotate"; endpoint: Endpoint };

function Health({ endpoint }: { endpoint: Endpoint }) {
  if (endpoint.status === "disabled") return <Badge tone="critical">Turned off</Badge>;
  if (endpoint.status === "paused") return <Badge tone="neutral">Paused by you</Badge>;
  if (endpoint.circuit === "open") return <Badge tone="critical">{`Failing, next try ${clock(endpoint.circuitOpenUntil!)}`}</Badge>;
  if (endpoint.circuit === "half_open") return <Badge tone="warning">Testing recovery</Badge>;
  if (endpoint.consecutiveFailures > 0) return <Badge tone="warning">Some failures</Badge>;
  return <Badge tone="good">Healthy</Badge>;
}

export function EndpointsPanel({ api, onShowDeliveries }: { api: Api; onShowDeliveries: (id: string) => void }) {
  const load = useCallback(() => api.request<{ items: Endpoint[] }>("GET", "/endpoints"), [api]);
  const { data, error, refresh } = usePolled(load, 2000);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const act = async (work: () => Promise<unknown>) => {
    setProblem(null);
    setBusy(true);
    try {
      await work();
    } catch (failure) {
      setProblem((failure as Error).message);
    }
    setBusy(false);
    await refresh();
  };
  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const eventTypes = String(form.get("eventTypes")).split(/[\s,]+/).filter(Boolean);
    void act(async () => {
      const created = await api.request<{ secret: string }>("POST", "/endpoints", { url: form.get("url"), description: form.get("description"), eventTypes });
      setDialog({ kind: "secret", secret: created.secret, rotated: false });
    });
  };
  const open = (next: Dialog) => {
    setProblem(null);
    setDialog(next);
  };

  return (
    <section className="card" aria-labelledby="endpoints-title">
      <div className="flex items-center justify-between p-4 pb-3">
        <h2 id="endpoints-title" className="text-sm font-semibold">Endpoints</h2>
        <button className="btn" onClick={() => open({ kind: "add" })}>Add endpoint</button>
      </div>
      {(error ?? (dialog ? null : problem)) && <p role="alert" className="px-4 pb-3 text-sm">{error ?? problem}</p>}
      {data?.items.length === 0 && <p className="border-t border-line p-4 text-sm text-muted">No endpoints yet. Add the URL that should receive your events.</p>}
      <ul>
        {data?.items.map((endpoint) => (
          <li key={endpoint.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line px-4 py-3">
            <div className="min-w-0 flex-[1_1_260px]">
              <p className="truncate text-sm font-medium">{endpoint.description || endpoint.url}</p>
              <p className="truncate font-mono text-xs text-muted" title={endpoint.url}>{endpoint.url}</p>
            </div>
            <div className="flex-[0_0_210px]"><Health endpoint={endpoint} /></div>
            <p className="flex-[0_0_130px] text-xs text-muted tabular-nums">{endpoint.pending} waiting<br />{endpoint.dead} gave up</p>
            <div className="flex flex-wrap gap-1.5">
              <button className="btn" onClick={() => onShowDeliveries(endpoint.id)}>Deliveries</button>
              {endpoint.dead > 0 && <button className="btn" onClick={() => act(() => api.request("POST", `/endpoints/${endpoint.id}/replay-dead`))}>Replay failed</button>}
              <button className="btn" onClick={() => act(() => api.request("PATCH", `/endpoints/${endpoint.id}`, { status: endpoint.status === "active" ? "paused" : "active" }))}>
                {endpoint.status === "active" ? "Pause" : "Resume"}
              </button>
              <button className="btn" onClick={() => open({ kind: "rotate", endpoint })}>New secret</button>
              <button className="btn" onClick={() => open({ kind: "delete", endpoint })}>Delete</button>
            </div>
          </li>
        ))}
      </ul>
      {dialog && (
        <Modal
          title={{ add: "Add endpoint", secret: "Signing secret", delete: "Delete endpoint", rotate: "New signing secret" }[dialog.kind]}
          onClose={() => setDialog(null)}
        >
          {dialog.kind === "add" && (
            <form onSubmit={add} className="grid gap-3 text-sm">
              <label className="grid gap-1">URL<input name="url" type="url" required className="field font-mono" placeholder="https://example.com/webhooks" /></label>
              <label className="grid gap-1">Name (optional)<input name="description" maxLength={200} className="field" /></label>
              <label className="grid gap-1">Event types (optional)<input name="eventTypes" className="field font-mono" placeholder="order.paid, order.refunded" /><span className="text-xs text-muted">Leave empty to receive every event.</span></label>
              {problem && <p role="alert">{problem}</p>}
              <button className="btn btn-primary justify-self-end" disabled={busy}>Add endpoint</button>
            </form>
          )}
          {dialog.kind === "secret" && (
            <div className="grid gap-3 text-sm">
              <p>Copy this now, it won't be shown again. The receiver uses it to check that a webhook really came from you.</p>
              <code className="field font-mono break-all select-all">{dialog.secret}</code>
              {dialog.rotated && <p className="text-muted">The old secret keeps working for 24 hours.</p>}
            </div>
          )}
          {(dialog.kind === "delete" || dialog.kind === "rotate") && (
            <div className="grid gap-4 text-sm">
              <p className="break-all">
                {dialog.kind === "delete"
                  ? `Delete ${dialog.endpoint.url} with its delivery history? This can't be undone.`
                  : `Create a new secret for ${dialog.endpoint.url}? The old one keeps working for 24 hours.`}
              </p>
              {problem && <p role="alert">{problem}</p>}
              <button
                className="btn btn-primary justify-self-end"
                disabled={busy}
                onClick={() =>
                  act(async () => {
                    if (dialog.kind === "delete") {
                      await api.request("DELETE", `/endpoints/${dialog.endpoint.id}`);
                      setDialog(null);
                    } else {
                      const { secret } = await api.request<{ secret: string }>("POST", `/endpoints/${dialog.endpoint.id}/rotate-secret`);
                      setDialog({ kind: "secret", secret, rotated: true });
                    }
                  })}
              >
                {dialog.kind === "delete" ? "Delete endpoint" : "Create new secret"}
              </button>
            </div>
          )}
        </Modal>
      )}
    </section>
  );
}
