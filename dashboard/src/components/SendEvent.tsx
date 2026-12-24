import { useState, type FormEvent } from "react";
import type { Api } from "../api.ts";
import { Modal } from "./Modal.tsx";

export function SendEvent({ api }: { api: Api }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      const payload: unknown = JSON.parse(String(form.get("payload")));
      const result = await api.request<{ deliveries: number }>("POST", "/events", { type: form.get("type"), payload });
      setMessage(result.deliveries ? `Sent to ${result.deliveries} endpoint${result.deliveries === 1 ? "" : "s"}` : "Saved, but no endpoint listens to this event type");
    } catch (problem) {
      setMessage(problem instanceof SyntaxError ? "The payload is not valid JSON" : (problem as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button className="btn btn-primary" onClick={() => { setMessage(null); setOpen(true); }}>Send event</button>
      {open && (
        <Modal title="Send event" onClose={() => setOpen(false)}>
          <form onSubmit={submit} className="grid gap-3 text-sm">
            <label className="grid gap-1">Event type<input name="type" className="field font-mono" defaultValue="order.paid" required /></label>
            <label className="grid gap-1">Payload<textarea name="payload" rows={6} className="field font-mono" defaultValue={'{\n  "orderId": 1042,\n  "total": 499\n}'} /></label>
            {message && <p role="status">{message}</p>}
            <button className="btn btn-primary justify-self-end" disabled={busy}>Send event</button>
          </form>
        </Modal>
      )}
    </>
  );
}
