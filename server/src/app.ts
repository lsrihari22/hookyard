import { existsSync } from "node:fs";
import { resolve } from "node:path";
import express, { type ErrorRequestHandler, type Request, type RequestHandler } from "express";
import { z } from "zod";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { getDelivery, listDeliveries, replayDead, replayDelivery } from "./deliveries.ts";
import { createEndpoint, deleteEndpoint, getEndpoint, listEndpoints, rotateSecret, updateEndpoint } from "./endpoints.ts";
import { ApiError } from "./errors.ts";
import { publish } from "./events.ts";
import { validateTargetUrl } from "./net-guard.ts";
import { findProjectByKey, type Project } from "./projects.ts";
import { createStatsFeed, getStats } from "./stats.ts";
import { createWaker } from "./wake.ts";

declare global {
  interface JSON {
    rawJSON(text: string): unknown;
  }
}

function keepExactNumbers(_key: string, value: unknown, context?: { source?: string }) {
  const exact = typeof value !== "number" || context?.source === undefined || String(value) === context.source;
  return exact ? value : JSON.rawJSON(context.source!);
}

const isJsonObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);

export type AppConfig = Pick<Config, "MASTER_KEY" | "ALLOW_PRIVATE_TARGETS" | "MAX_ATTEMPTS" | "CIRCUIT_THRESHOLD">;

const eventType = z.string().regex(/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/, "use letters, digits, _ and dots, like order.paid").max(100);
const uuid = z.uuid();
const noNul = (value: string) => !value.includes("\0");

export function createApp(db: Db, config: AppConfig) {
  const app = express();
  app.disable("x-powered-by");
  const wake = createWaker(db);
  const feed = createStatsFeed(db);

  const url = z.string().max(2000).superRefine((value, context) => {
    const problem = validateTargetUrl(value, config.ALLOW_PRIVATE_TARGETS);
    if (problem) context.addIssue({ code: "custom", message: problem });
  });
  const endpointFields = {
    url,
    description: z.string().max(200).refine(noNul, "must not contain a NUL character"),
    eventTypes: z.array(eventType).max(50),
    maxInFlight: z.number().int().min(1).max(100),
  };
  const createEndpointBody = z.strictObject({
    ...endpointFields,
    description: endpointFields.description.default(""),
    eventTypes: endpointFields.eventTypes.default([]),
    maxInFlight: endpointFields.maxInFlight.default(10),
  });
  const updateEndpointBody = z.strictObject({ ...endpointFields, status: z.enum(["active", "paused"]) }).partial();
  const publishBody = z.strictObject({ type: eventType, payload: z.custom<object>(isJsonObject, "must be a JSON object") });
  const deliveryQuery = z.object({
    status: z.enum(["pending", "delivering", "succeeded", "dead"]).optional(),
    endpointId: uuid.optional(),
    cursor: z.string().max(300).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  });

  const idOf = (request: Request) => {
    const parsed = uuid.safeParse(request.params.id);
    if (!parsed.success) throw new ApiError(400, "invalid_request", "id is not a valid UUID");
    return parsed.data;
  };

  app.get("/healthz", async (_request, response) => {
    await db.query("select 1");
    response.json({ ok: true });
  });

  const api = express.Router();
  const authenticate: RequestHandler = async (request, response, next) => {
    const key = request.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
    const project = key ? await findProjectByKey(db, key) : undefined;
    if (!project) throw new ApiError(401, "unauthorized", "Missing or unknown API key");
    response.locals.project = project;
    next();
  };
  api.use(authenticate);
  api.use("/events", express.json({ limit: "256kb", reviver: keepExactNumbers }));
  api.use(express.json({ limit: "256kb" }));

  api.get("/project", (_request, response) => {
    response.json(response.locals.project as Project);
  });

  api.post("/events", async (request, response) => {
    const body = publishBody.parse(request.body);
    const idempotencyKey = request.get("idempotency-key");
    if (idempotencyKey !== undefined && (idempotencyKey === "" || idempotencyKey.length > 200)) {
      throw new ApiError(400, "invalid_request", "Idempotency-Key must be 1 to 200 characters");
    }
    const result = await publish(db, response.locals.project.id, { ...body, idempotencyKey }, config.MAX_ATTEMPTS);
    if (!result.duplicate && result.deliveries) wake();
    response.status(result.duplicate ? 200 : 202).json(result);
  });

  api.get("/endpoints", async (_request, response) => {
    response.json({ items: await listEndpoints(db, response.locals.project.id, config.CIRCUIT_THRESHOLD) });
  });
  api.post("/endpoints", async (request, response) => {
    const { id, secret } = await createEndpoint(db, response.locals.project.id, createEndpointBody.parse(request.body), config.MASTER_KEY);
    const endpoint = await getEndpoint(db, response.locals.project.id, id, config.CIRCUIT_THRESHOLD);
    response.status(201).json({ ...endpoint, secret });
  });
  api.patch("/endpoints/:id", async (request, response) => {
    const id = idOf(request);
    await updateEndpoint(db, response.locals.project.id, id, updateEndpointBody.parse(request.body));
    wake();
    response.json(await getEndpoint(db, response.locals.project.id, id, config.CIRCUIT_THRESHOLD));
  });
  api.delete("/endpoints/:id", async (request, response) => {
    await deleteEndpoint(db, response.locals.project.id, idOf(request));
    response.status(204).end();
  });
  api.post("/endpoints/:id/rotate-secret", async (request, response) => {
    response.json(await rotateSecret(db, response.locals.project.id, idOf(request), config.MASTER_KEY));
  });
  api.post("/endpoints/:id/replay-dead", async (request, response) => {
    const id = idOf(request);
    await getEndpoint(db, response.locals.project.id, id, config.CIRCUIT_THRESHOLD);
    const result = await replayDead(db, response.locals.project.id, id, config.MAX_ATTEMPTS);
    wake();
    response.json(result);
  });

  api.get("/deliveries", async (request, response) => {
    response.json(await listDeliveries(db, response.locals.project.id, deliveryQuery.parse(request.query)));
  });
  api.get("/deliveries/:id", async (request, response) => {
    response.json(await getDelivery(db, response.locals.project.id, idOf(request)));
  });
  api.post("/deliveries/:id/replay", async (request, response) => {
    await replayDelivery(db, response.locals.project.id, idOf(request), config.MAX_ATTEMPTS);
    wake();
    response.status(202).json({ ok: true });
  });

  api.get("/stats", async (_request, response) => {
    response.json(await getStats(db, response.locals.project.id));
  });
  api.get("/stream", (_request, response) => {
    if (response.destroyed || response.closed) return;
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" });
    const unsubscribe = feed.subscribe(response.locals.project.id, (stats) => {
      if (response.writableNeedDrain) return;
      response.write(`event: stats\ndata: ${JSON.stringify(stats)}\n\n`);
    });
    response.on("close", unsubscribe);
  });
  api.use(() => {
    throw new ApiError(404, "not_found", "Unknown API route");
  });
  app.use("/api", api);

  const dashboard = resolve(import.meta.dirname, "../../dashboard/dist");
  if (existsSync(dashboard)) {
    app.use((_request, response, next) => {
      response.set({
        "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      });
      next();
    });
    app.use(express.static(dashboard));
  }

  const onError: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) return next(error);
    if (error instanceof ApiError) {
      return void response.status(error.status).json({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof z.ZodError) {
      const issue = error.issues[0];
      const field = issue?.path.join(".");
      return void response.status(400).json({
        error: { code: "invalid_request", message: field ? `${field}: ${issue?.message}` : (issue?.message ?? "Invalid request") },
      });
    }
    if (typeof error?.status === "number" && error.status >= 400 && error.status < 500) {
      return void response.status(error.status).json({ error: { code: "invalid_request", message: error.message } });
    }
    console.error(error);
    response.status(500).json({ error: { code: "internal", message: "Something went wrong" } });
  };
  app.use(onError);
  return app;
}
