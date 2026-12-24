import http from "node:http";
import https from "node:https";
import { signatureHeader } from "./crypto.ts";
import { BlockedAddressError, createGuardedLookup, isPublicAddress, literalAddress } from "./net-guard.ts";
import { parseRetryAfter } from "./retry.ts";

const SNIPPET_BYTES = 1000;
const MAX_RESPONSE_BYTES = 65_536;
const HARD_LIMIT_GRACE_MS = 1000;

export interface Outcome {
  succeeded: boolean;
  statusCode: number | null;
  error: string | null;
  snippet: string | null;
  retryAfterMs: number | null;
  durationMs: number;
}

const noAnswer = { succeeded: false, statusCode: null, snippet: null, retryAfterMs: null };

export interface OutgoingWebhook {
  url: string;
  eventId: string;
  payload: string;
  secrets: string[];
}

export function createSender(options: { allowPrivate: boolean; timeoutMs: number; maxSockets?: number }) {
  const agentOptions = { keepAlive: true, maxSockets: options.maxSockets ?? 100, maxFreeSockets: 50 };
  const agents = { "http:": new http.Agent(agentOptions), "https:": new https.Agent(agentOptions) };
  const lookup = options.allowPrivate ? undefined : createGuardedLookup();

  async function send(webhook: OutgoingWebhook): Promise<Outcome> {
    let timer: NodeJS.Timeout | undefined;
    const hardLimit = new Promise<Outcome>((resolve) => {
      timer = setTimeout(
        () => resolve({ ...noAnswer, error: `no response within ${options.timeoutMs} ms`, durationMs: options.timeoutMs }),
        options.timeoutMs + HARD_LIMIT_GRACE_MS,
      );
    });
    try {
      return await Promise.race([attempt(webhook), hardLimit]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function attempt(webhook: OutgoingWebhook): Promise<Outcome> {
    const startedAt = performance.now();
    const failed = (error: string): Outcome => ({
      ...noAnswer, error,
      durationMs: Math.round(performance.now() - startedAt),
    });

    try {
      const url = new URL(webhook.url);
      const literal = literalAddress(url);
      if (!options.allowPrivate && literal && !isPublicAddress(literal)) throw new BlockedAddressError(literal);

      const timestamp = Math.floor(Date.now() / 1000);
      const body = Buffer.from(webhook.payload, "utf8");
      const signal = AbortSignal.timeout(options.timeoutMs);
      const response = await request(url, body, {
        method: "POST",
        lookup,
        signal,
        agent: agents[url.protocol as "http:" | "https:"],
        headers: {
          "content-type": "application/json",
          "content-length": body.length,
          "user-agent": "Hookyard/1.0",
          "webhook-id": webhook.eventId,
          "webhook-timestamp": String(timestamp),
          "webhook-signature": signatureHeader(webhook.eventId, timestamp, webhook.payload, webhook.secrets),
        },
      });
      const succeeded = response.statusCode >= 200 && response.statusCode < 300;
      return {
        succeeded,
        statusCode: response.statusCode,
        error: succeeded ? null : `HTTP ${response.statusCode}`,
        snippet: response.snippet,
        retryAfterMs: parseRetryAfter(response.retryAfter),
        durationMs: Math.round(performance.now() - startedAt),
      };
    } catch (error) {
      if (error instanceof BlockedAddressError) console.warn(`blocked ${new URL(webhook.url).hostname}: ${error.address} is not public`);
      return failed(describeError(error, options.timeoutMs));
    }
  }

  return {
    send,
    close() {
      agents["http:"].destroy();
      agents["https:"].destroy();
    },
  };
}

export type Sender = ReturnType<typeof createSender>;

function request(url: URL, body: Buffer, options: https.RequestOptions) {
  return new Promise<{ statusCode: number; snippet: string; retryAfter: string | undefined }>((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    let finishResponse: (() => void) | undefined;
    const outgoing = transport.request(url, options, (response) => {
      const chunks: Buffer[] = [];
      let kept = 0;
      let received = 0;
      const finish = () =>
        resolve({
          statusCode: response.statusCode ?? 0,
          snippet: Buffer.concat(chunks).subarray(0, SNIPPET_BYTES).toString("utf8").replaceAll("\0", ""),
          retryAfter: response.headers["retry-after"],
        });
      finishResponse = finish;
      response.on("data", (chunk: Buffer) => {
        received += chunk.length;
        if (kept < SNIPPET_BYTES) {
          chunks.push(chunk);
          kept += chunk.length;
        }
        if (received > MAX_RESPONSE_BYTES) {
          finish();
          response.destroy();
        }
      });
      response.on("end", finish);
      response.on("error", finish);
      response.on("close", finish);
    });
    outgoing.on("upgrade", (response, socket) => {
      socket.destroy();
      reject(new Error(`unexpected protocol upgrade (HTTP ${response.statusCode})`));
    });
    outgoing.on("error", (error) => (finishResponse ? finishResponse() : reject(error)));
    outgoing.on("close", () => {
      if (!finishResponse) reject(new Error("connection closed without a response"));
    });
    outgoing.end(body);
  });
}

function describeError(error: unknown, timeoutMs: number): string {
  if (!(error instanceof Error)) return "unknown error";
  if (error.name === "TimeoutError" || error.name === "AbortError") return `no response within ${timeoutMs} ms`;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "BLOCKED_ADDRESS") return error.message;
  return (code ? `${code}: ${error.message}` : error.message || error.name).replaceAll("\0", "").slice(0, 500);
}
