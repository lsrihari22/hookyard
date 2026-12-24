import { useEffect, useMemo, useState, type FormEvent } from "react";
import { createApi, RequestError, useStats, type Api } from "./api.ts";
import { DeliveriesPanel } from "./components/Deliveries.tsx";
import { EndpointsPanel } from "./components/Endpoints.tsx";
import { SendEvent } from "./components/SendEvent.tsx";
import { StatsRow } from "./components/StatsRow.tsx";
import { TrafficChart } from "./components/TrafficChart.tsx";

const STORAGE = "hookyard-key";

function takeKeyFromLink(): string | null {
  const key = new URLSearchParams(location.hash.slice(1)).get("key");
  if (key) {
    sessionStorage.setItem(STORAGE, key);
    history.replaceState(null, "", location.pathname);
  }
  return key;
}

export function App() {
  const [key, setKey] = useState(() => takeKeyFromLink() ?? sessionStorage.getItem(STORAGE) ?? "");
  const [project, setProject] = useState<{ name: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const api = useMemo(() => createApi(key), [key]);

  const signOut = () => {
    sessionStorage.removeItem(STORAGE);
    setKey("");
    setProject(null);
  };

  useEffect(() => {
    const onHashChange = () => {
      const next = takeKeyFromLink();
      if (next) {
        setProject(null);
        setKey(next);
      }
    };
    addEventListener("hashchange", onHashChange);
    return () => removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    if (!key) return;
    let current = true;
    api.request<{ name: string }>("GET", "/project").then(
      (found) => {
        if (!current) return;
        sessionStorage.setItem(STORAGE, key);
        setProject(found);
        setError(null);
      },
      (problem: Error) => {
        if (!current) return;
        if (problem instanceof RequestError && problem.status === 401) sessionStorage.removeItem(STORAGE);
        setError(problem.message);
        setKey("");
      },
    );
    return () => {
      current = false;
    };
  }, [api, key]);

  if (!key) return <SignIn error={error} onSubmit={setKey} />;
  if (!project) return <p className="p-8 text-sm text-muted">Connecting…</p>;
  return <Dashboard api={api} name={project.name} onSignOut={signOut} />;
}

function SignIn({ error, onSubmit }: { error: string | null; onSubmit: (key: string) => void }) {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit(String(new FormData(event.currentTarget).get("key")).trim());
  };
  return (
    <main className="mx-auto mt-[18vh] max-w-sm px-4">
      <form onSubmit={submit} className="card p-6">
        <h1 className="flex items-center gap-2 text-lg font-semibold">
          <img src="/icon.svg" alt="" className="size-6" /> Hookyard
        </h1>
        <label className="mt-5 block text-sm font-medium" htmlFor="key">Project API key</label>
        <input id="key" name="key" type="password" required autoComplete="off" className="field mt-1.5 font-mono" />
        {error && <p role="alert" className="mt-2 text-sm">{error}</p>}
        <button className="btn btn-primary mt-4 w-full">Open dashboard</button>
      </form>
    </main>
  );
}

function Dashboard({ api, name, onSignOut }: { api: Api; name: string; onSignOut: () => void }) {
  const { stats, live } = useStats(api);
  const [endpointFilter, setEndpointFilter] = useState("");
  return (
    <div className="mx-auto max-w-6xl px-4 py-5 sm:px-6">
      <header className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-2">
        <img src="/icon.svg" alt="" className="size-7" />
        <h1 className="text-lg font-semibold">Hookyard</h1>
        <span className="text-sm text-muted">{name}</span>
        <span role="status" className="flex items-center gap-1.5 text-xs text-muted">
          <span className="size-2 rounded-full" style={{ background: live ? "var(--good)" : "var(--warning)" }} />
          {live ? "Live" : "Reconnecting"}
        </span>
        <div className="ml-auto flex gap-2">
          <SendEvent api={api} />
          <button className="btn" onClick={onSignOut}>Sign out</button>
        </div>
      </header>
      <main className="grid grid-cols-1 gap-4">
        <StatsRow stats={stats} />
        <TrafficChart buckets={stats?.buckets ?? []} />
        <EndpointsPanel api={api} onShowDeliveries={setEndpointFilter} />
        <DeliveriesPanel api={api} endpointId={endpointFilter} onClearEndpoint={() => setEndpointFilter("")} />
      </main>
    </div>
  );
}
