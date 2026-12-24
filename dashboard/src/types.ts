export interface Stats {
  pending: number;
  delivering: number;
  dead: number;
  oldestDueSeconds: number;
  succeeded: number;
  failed: number;
  p50Ms: number | null;
  p95Ms: number | null;
  buckets: Bucket[];
}
export interface Bucket {
  at: string;
  succeeded: number;
  failed: number;
}
export interface Endpoint {
  id: string;
  url: string;
  description: string;
  eventTypes: string[];
  maxInFlight: number;
  status: "active" | "paused" | "disabled";
  disabledReason: string | null;
  circuit: "closed" | "open" | "half_open";
  circuitOpenUntil: string | null;
  consecutiveFailures: number;
  pending: number;
  dead: number;
}
export type DeliveryStatus = "pending" | "delivering" | "succeeded" | "dead";
export interface Delivery {
  id: string;
  eventId: string;
  eventType: string;
  endpointId: string;
  url: string;
  status: DeliveryStatus;
  attempts: number;
  maxAttempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  nextAttemptAt: string | null;
  createdAt: string;
}
export interface DeliveryDetail extends Delivery {
  payload: string;
  attemptLog: {
    attemptNo: number;
    succeeded: boolean;
    statusCode: number | null;
    error: string | null;
    responseSnippet: string | null;
    durationMs: number;
    workerId: string;
    finishedAt: string;
  }[];
}
