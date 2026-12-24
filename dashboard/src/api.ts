import { useCallback, useEffect, useRef, useState } from "react";
import { createSseParser } from "./sse.ts";
import type { Stats } from "./types.ts";

export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type Api = ReturnType<typeof createApi>;

export function createApi(key: string) {
  const authorization = `Bearer ${key}`;
  return {
    async request<T>(method: string, path: string, body?: unknown): Promise<T> {
      const response = await fetch(`/api${path}`, {
        method,
        headers: { authorization, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      if (!response.ok) {
        let message = `Request failed (${response.status})`;
        try {
          message = JSON.parse(text).error.message;
        } catch {}
        throw new RequestError(response.status, message);
      }
      return (text ? JSON.parse(text) : undefined) as T;
    },
    async stream(onStats: (stats: Stats) => void, signal: AbortSignal) {
      const response = await fetch("/api/stream", { headers: { authorization }, signal });
      if (!response.ok || !response.body) throw new RequestError(response.status, "The live connection was refused");
      const feed = createSseParser((data) => onStats(JSON.parse(data) as Stats));
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        feed(value);
      }
    },
  };
}

export function useStats(api: Api) {
  const [stats, setStats] = useState<Stats | null>(null);
  const [live, setLive] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const run = async () => {
      while (!controller.signal.aborted) {
        try {
          await api.stream((next) => {
            setStats(next);
            setLive(true);
          }, controller.signal);
        } catch {}
        if (controller.signal.aborted) return;
        setLive(false);
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    };
    void run();
    return () => controller.abort();
  }, [api]);
  return { stats, live };
}

export function usePolled<T>(load: () => Promise<T>, everyMs: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const version = useRef(0);
  const running = useRef(false);
  const refresh = useCallback(async () => {
    const mine = ++version.current;
    running.current = true;
    try {
      const next = await load();
      if (mine !== version.current) return;
      setData(next);
      setError(null);
    } catch (problem) {
      if (mine === version.current) setError((problem as Error).message);
    } finally {
      if (mine === version.current) running.current = false;
    }
  }, [load]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden && !running.current) void refresh();
    }, everyMs);
    return () => {
      version.current++;
      clearInterval(timer);
    };
  }, [refresh, everyMs]);
  return { data, error, refresh };
}
