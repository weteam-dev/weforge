import { z } from "zod";

export const healthPaths = {
  live: "/healthz",
  ready: "/readyz",
  apiLive: "/api/healthz",
  apiReady: "/api/readyz",
} as const;

export const livenessSchema = z.object({ status: z.literal("ok") });

export const apiReadinessSchema = z
  .object({
    status: z.enum(["ready", "unavailable"]),
    checks: z.object({ database: z.boolean(), runner: z.boolean() }),
  })
  .refine(
    ({ status, checks }) =>
      (status === "ready") === (checks.database && checks.runner),
    { message: "Readiness must match dependency results" },
  );

export const runnerReadinessSchema = z.object({ status: z.literal("ready") });

export type ApiReadiness = z.infer<typeof apiReadinessSchema>;
