import { decrypt } from "./crypto.ts";
import type { Db } from "./db.ts";
import { claim, complete, type ClaimedDelivery, type QueueOptions } from "./queue.ts";
import { retryDelayMs } from "./retry.ts";
import type { Sender } from "./send.ts";

export interface WorkerOptions extends QueueOptions {
  id: string;
  concurrency: number;
  masterKey: Buffer;
  retryBaseMs: number;
  retryCapMs: number;
  projectShare?: number;
  pollMs?: number;
}

export function createWorker(db: Db, sender: Sender, options: WorkerOptions) {
  const inFlight = new Set<Promise<void>>();
  const perProject = new Map<string, number>();
  const projectLimit = Math.max(1, Math.ceil(options.concurrency * (options.projectShare ?? 0.5)));
  const pollMs = options.pollMs ?? 500;
  let running = false;
  let loop: Promise<void> | undefined;
  let signalled = false;
  let release: (() => void) | undefined;

  function wake() {
    signalled = true;
    release?.();
  }

  function track(projectId: string, change: number) {
    const count = (perProject.get(projectId) ?? 0) + change;
    if (count > 0) perProject.set(projectId, count);
    else perProject.delete(projectId);
  }

  async function idle() {
    if (!signalled) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        release = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      release = undefined;
    }
    signalled = false;
  }

  async function deliver(delivery: ClaimedDelivery) {
    try {
      const secrets = [delivery.secretEnc, delivery.previousSecretEnc]
        .filter((secret) => secret !== null)
        .map((secret) => decrypt(secret, options.masterKey));
      const outcome = await sender.send({ url: delivery.url, eventId: delivery.eventId, payload: delivery.payload, secrets });
      const delay = retryDelayMs(delivery.attemptNo, outcome.retryAfterMs, options.retryBaseMs, options.retryCapMs);
      const result = await complete(db, delivery, options.id, outcome, delay, options);
      if (result === "lease_lost") console.warn(`delivery ${delivery.id}: lease expired before the result was saved`);
    } catch (error) {
      console.error(`delivery ${delivery.id}: result not saved, the lease will expire and it will be retried:`, error);
    }
  }

  async function run() {
    while (running) {
      const free = options.concurrency - inFlight.size;
      let claimed: ClaimedDelivery[] = [];
      if (free > 0) {
        try {
          claimed = await claim(db, options.id, free, options, { limit: projectLimit, current: perProject });
        } catch (error) {
          console.error("could not claim deliveries:", (error as Error).message);
        }
      }
      for (const delivery of claimed) {
        track(delivery.projectId, 1);
        const task = deliver(delivery).finally(() => {
          track(delivery.projectId, -1);
          inFlight.delete(task);
          wake();
        });
        inFlight.add(task);
      }
      if (claimed.length === 0) await idle();
    }
  }

  return {
    wake,
    start() {
      running = true;
      loop = run();
    },
    async stop() {
      running = false;
      wake();
      await loop;
      await Promise.all(inFlight);
    },
  };
}
