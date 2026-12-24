import pg from "pg";
import type { Db } from "./db.ts";

const CHANNEL = "hookyard_wake";

export function createWaker(db: Db, windowMs = 20) {
  let timer: NodeJS.Timeout | undefined;
  return () => {
    timer ??= setTimeout(() => {
      timer = undefined;
      db.query(`notify ${CHANNEL}`).catch((error: Error) => console.error("wake-up failed:", error.message));
    }, windowMs);
  };
}

export function listenForWakes(connectionString: string, onWake: () => void) {
  let client: pg.Client | undefined;
  let retry: NodeJS.Timeout | undefined;
  let closed = false;

  const reconnect = () => {
    if (!closed && !retry) {
      retry = setTimeout(() => {
        retry = undefined;
        void connect();
      }, 1000);
    }
  };

  async function connect() {
    const next = new pg.Client({ connectionString });
    client = next;
    next.on("error", () => undefined);
    next.on("end", reconnect);
    next.on("notification", onWake);
    try {
      await next.connect();
      await next.query(`listen ${CHANNEL}`);
      onWake();
    } catch {
      await next.end().catch(() => undefined);
      reconnect();
    }
  }

  const ready = connect();
  return {
    ready,
    async close() {
      closed = true;
      clearTimeout(retry);
      await client?.end().catch(() => undefined);
    },
  };
}
