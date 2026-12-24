import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

const envFile = resolve(import.meta.dirname, "../../.env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  MASTER_KEY: z
    .string()
    .transform((value) => Buffer.from(value, "base64"))
    .refine((key) => key.length === 32, "MASTER_KEY must be 32 bytes, base64 encoded. Run: pnpm bootstrap"),
  PORT: z.coerce.number().int().default(4400),
  ALLOW_PRIVATE_TARGETS: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(1000).default(50),
  PROJECT_SHARE: z.coerce.number().positive().max(1).default(0.5),
  RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
  MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(10),
  RETRY_BASE_MS: z.coerce.number().int().min(1).default(5000),
  RETRY_CAP_MS: z.coerce.number().int().min(1).default(43_200_000),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1).default(15_000),
  LEASE_MS: z.coerce.number().int().min(1).default(45_000),
  CIRCUIT_THRESHOLD: z.coerce.number().int().min(1).default(5),
  CIRCUIT_COOLDOWN_MS: z.coerce.number().int().min(1).default(30_000),
});

export function loadConfig() {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  if (parsed.data.LEASE_MS <= parsed.data.REQUEST_TIMEOUT_MS) {
    throw new Error("LEASE_MS must be longer than REQUEST_TIMEOUT_MS");
  }
  return parsed.data;
}

export type Config = ReturnType<typeof loadConfig>;
