import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import { createApp, type AppConfig } from "./app.ts";
import type { Db } from "./db.ts";
import { createEndpoint } from "./endpoints.ts";
import { publish } from "./events.ts";
import { createProject } from "./projects.ts";
import { createWaker } from "./wake.ts";

export const SANDBOX_NAME = "Demo sandbox";
const COOKIE = "hookyard_demo";

export interface HostedDemoOptions {
  maxActive: number;
  trafficMs: number;
  keepMs: number;
  eventGapMs: number;
  requestsPerMinute: number;
  requestsPerSandbox: number;
  startsPerClient: number;
  trustProxy: number;
  maxBodyBytes: number;
}

export const defaultOptions: HostedDemoOptions = {
  maxActive: 8,
  trafficMs: 10 * 60_000,
  keepMs: 20 * 60_000,
  eventGapMs: 500,
  requestsPerMinute: 30,
  requestsPerSandbox: 150,
  startsPerClient: 3,
  trustProxy: 0,
  maxBodyBytes: 8 * 1024,
};

interface Receiver {
  name: string;
  types: string[];
  delay: number;
  fails: () => boolean;
}

const page = (message: string, button: boolean) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Hookyard live demo</title>
<link rel="icon" href="/icon.svg">
<style>
:root{color-scheme:dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1117;color:#e6edf3;font:16px/1.6 system-ui,sans-serif}
main{max-width:34rem;padding:2rem}
h1{font-size:1.75rem;line-height:1.2;margin:0 0 1rem}
p,li{color:#b1bac4}
button{font:inherit;font-weight:600;padding:.75rem 1.25rem;border:0;border-radius:.5rem;background:#e6edf3;color:#0d1117;cursor:pointer}
button:focus-visible,a:focus-visible{outline:3px solid #58a6ff;outline-offset:3px}
a{color:#79c0ff}
</style>
</head>
<body>
<main>
<h1>Hookyard live demo</h1>
<p>${message}</p>
${button ? `<ul>
<li>A pretend shop sends events to four receivers for ten minutes. Billing breaks every 90 seconds, then recovers.</li>
<li>Send your own event, open a delivery to see each attempt, or replay one.</li>
<li>The receivers are fixed, so this demo can't send requests to other sites.</li>
</ul>
<form method="post" action="/demo"><button>Start my demo</button></form>` : ""}
<p><a href="https://github.com/lsrihari22/hookyard">Source code</a></p>
</main>
</body>
</html>`;

function clientKey(address = "") {
  if (!address.includes(":") || address.includes(".")) return address;
  const [head = "", tail] = address.split("::");
  const start = head.split(":").filter(Boolean);
  const end = tail?.split(":").filter(Boolean) ?? [];
  const middle = tail === undefined ? [] : Array<string>(Math.max(0, 8 - start.length - end.length)).fill("0");
  return [...start, ...middle, ...end].slice(0, 4).join(":");
}

async function startReceivers() {
  const startedAt = Date.now();
  const billingIsDown = () => {
    const phase = (Date.now() - startedAt) % 90_000;
    return phase > 30_000 && phase < 70_000;
  };
  const receivers: Receiver[] = [
    { name: "Order service (healthy)", types: ["order.paid", "order.shipped"], delay: 40, fails: () => false },
    { name: "Email service (fails 1 in 5)", types: ["order.paid", "user.created"], delay: 90, fails: () => Math.random() < 0.2 },
    { name: "Analytics (slow)", types: [], delay: 700, fails: () => false },
    { name: "Billing (breaks every 90 seconds)", types: ["order.paid"], delay: 60, fails: billingIsDown },
  ];
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const receiver = receivers[Number(request.url?.slice(1))];
      if (!receiver) return void response.writeHead(404).end();
      setTimeout(() => {
        const failed = receiver.fails();
        response.writeHead(failed ? 503 : 200, { "content-type": "application/json" });
        response.end(failed ? '{"error":"temporarily unavailable"}' : '{"received":true}');
      }, receiver.delay * (0.6 + Math.random() * 0.8));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    list: receivers.map((receiver, index) => ({ ...receiver, url: `${base}/${index}` })),
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

export async function createHostedDemo(db: Db, config: AppConfig, overrides: Partial<HostedDemoOptions> = {}) {
  const options = { ...defaultOptions, ...overrides };
  const receivers = await startReceivers();
  const wake = createWaker(db);
  const active = new Map<string, NodeJS.Timeout>();
  const usage = new Map<string, { createdAt: number; windowStart: number; count: number; total: number }>();
  const starts = new Map<string, number[]>();
  let starting = 0;

  const removeOld = async (ageMs: number) => {
    await db.query("delete from projects where name = $1 and created_at <= now() - $2 * interval '1 millisecond'", [SANDBOX_NAME, ageMs]);
    for (const [key, entry] of usage) if (Date.now() - entry.createdAt >= ageMs) usage.delete(key);
    for (const [client, times] of starts) if (times.every((time) => Date.now() - time >= options.trafficMs)) starts.delete(client);
  };
  await removeOld(0);
  const sweeper = setInterval(() => {
    removeOld(options.keepMs).catch((error: Error) => console.error("sandbox cleanup failed:", error.message));
  }, 60_000);

  function startTraffic(projectId: string) {
    const endsAt = Date.now() + options.trafficMs;
    const types = ["order.paid", "order.paid", "order.shipped", "user.created"];
    let orderId = 1000;
    const tick = async () => {
      const type = types[Math.floor(Math.random() * types.length)]!;
      orderId++;
      const payload = type === "user.created" ? { userId: orderId, plan: "free" } : { orderId, total: Math.round(Math.random() * 5000), currency: "INR" };
      try {
        await publish(db, projectId, { type, payload }, config.MAX_ATTEMPTS);
        wake();
      } catch (error) {
        console.error("demo event failed:", (error as Error).message);
      }
      if (!active.has(projectId)) return;
      if (Date.now() >= endsAt) return void active.delete(projectId);
      active.set(projectId, setTimeout(() => void tick(), options.eventGapMs * (0.6 + Math.random() * 0.8)));
    };
    active.set(projectId, setTimeout(() => void tick(), 0));
  }

  async function createSandbox() {
    const { project, apiKey } = await createProject(db, SANDBOX_NAME);
    for (const receiver of receivers.list) {
      await createEndpoint(db, project.id, { url: receiver.url, description: receiver.name, eventTypes: receiver.types, maxInFlight: 5 }, config.MASTER_KEY);
    }
    const now = Date.now();
    usage.set(`Bearer ${apiKey}`, { createdAt: now, windowStart: now, count: 0, total: 0 });
    startTraffic(project.id);
    return apiKey;
  }

  const refuse = (status: number, code: string, message: string): RequestHandler => (_request, response) => {
    response.status(status).json({ error: { code, message } });
  };
  const fixed = refuse(403, "demo_limit", "The hosted demo uses fixed receivers. Run Hookyard yourself to change them");

  const limited: RequestHandler = (request, response, next) => {
    const entry = usage.get(request.headers.authorization ?? "");
    if (!entry) return next();
    if (Date.now() - entry.windowStart > 60_000) {
      entry.windowStart = Date.now();
      entry.count = 0;
    }
    if (entry.total >= options.requestsPerSandbox) {
      return refuse(429, "demo_limit", "This demo has used all its requests. Start a new one at /demo")(request, response, next);
    }
    if (++entry.count > options.requestsPerMinute) {
      return refuse(429, "rate_limited", "Too many requests, wait a minute and try again")(request, response, next);
    }
    entry.total++;
    next();
  };
  const smallBody: RequestHandler = (request, response, next) => {
    const length = Number(request.headers["content-length"] ?? Number.NaN);
    if (request.headers["transfer-encoding"] !== undefined || request.headers["content-encoding"] !== undefined || !(length <= options.maxBodyBytes)) {
      return refuse(413, "demo_limit", "Events in the hosted demo can be at most 8 KB")(request, response, next);
    }
    next();
  };
  const statusOnly: RequestHandler = (request, response, next) => {
    const keys = Object.keys((request.body ?? {}) as object);
    if (keys.length === 1 && keys[0] === "status") return next();
    fixed(request, response, next);
  };

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", options.trustProxy);

  const guard = express.Router();
  guard.get("/{*path}", (_request, _response, next) => next("router"));
  guard.post(["/events", "/deliveries/:id/replay", "/endpoints/:id/replay-dead"], limited, smallBody, (_request, _response, next) => next("router"));
  guard.patch("/endpoints/:id", limited, smallBody, express.json(), statusOnly, (_request, _response, next) => next("router"));
  guard.use(fixed);
  app.use("/api", guard);

  const html = (message: string, button = true) => page(message, button);
  app.use("/demo", (_request, response, next) => {
    response.set({
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    next();
  });
  app.get("/demo", (_request, response) => {
    response.send(html(`You get a private copy with live traffic. It is deleted after ${Math.round(options.keepMs / 60_000)} minutes.`));
  });
  app.post("/demo", async (request, response) => {
    const client = clientKey(request.ip);
    const recent = (starts.get(client) ?? []).filter((time) => Date.now() - time < options.trafficMs);
    if (recent.length >= options.startsPerClient) {
      return void response.status(429).send(html("You have started several demos already. Please try again in ten minutes.", false));
    }
    if (active.size + starting >= options.maxActive) {
      return void response.status(503).send(html("All demo places are in use right now. Please try again in a few minutes.", false));
    }
    starting++;
    starts.set(client, [...recent, Date.now()]);
    try {
      const apiKey = await createSandbox();
      response.cookie(COOKIE, randomBytes(8).toString("hex"), { httpOnly: true, sameSite: "lax", maxAge: options.keepMs });
      response.redirect(303, `/#key=${apiKey}`);
    } finally {
      starting--;
    }
  });
  app.get("/", (request, response, next) => {
    if (request.headers.cookie?.includes(`${COOKIE}=`)) return next();
    response.redirect(302, "/demo");
  });

  app.use(createApp(db, { ...config, ALLOW_PRIVATE_TARGETS: false }));

  const onError: ErrorRequestHandler = (error, request, response, next) => {
    if (response.headersSent) return next(error);
    const status = typeof error?.status === "number" && error.status >= 400 && error.status < 500 ? error.status : 500;
    if (status === 500) console.error(error);
    if (request.path.startsWith("/demo")) return void response.status(status).send(html("The demo could not start. Please try again in a minute.", false));
    refuse(status, status === 500 ? "internal" : "invalid_request", status === 500 ? "Something went wrong" : "Invalid request")(request, response, next);
  };
  app.use(onError);

  return {
    app,
    async close() {
      clearInterval(sweeper);
      for (const timer of active.values()) clearTimeout(timer);
      active.clear();
      await receivers.close();
    },
  };
}
