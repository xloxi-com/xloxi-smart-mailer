/**
 * ESM named-export shim over Prisma's CommonJS wasm client.
 * Vite aliases `@prisma/client` → this file for Cloudflare Worker bundles.
 * Node/tsx/Vitest resolve `@prisma/client` via tsconfig paths → generated/.
 */
// eslint-disable-next-line import/namespace -- generated CJS wasm client
import * as PrismaWasmNs from "../generated/prisma/wasm.js";

type PrismaPackage = typeof import("../generated/prisma");

function loadPrismaPackage(): PrismaPackage {
  const ns = PrismaWasmNs as Record<string, unknown>;
  if (ns.PrismaClient) {
    return ns as unknown as PrismaPackage;
  }
  const def = ns.default;
  if (def && typeof def === "object" && "PrismaClient" in (def as object)) {
    return def as PrismaPackage;
  }
  throw new Error("Failed to load Prisma wasm client exports");
}

const pkg = loadPrismaPackage();

export const PrismaClient = pkg.PrismaClient;
export const Prisma = pkg.Prisma;
export const WebhookEventStatus = pkg.WebhookEventStatus;
export const EmailJobStatus = pkg.EmailJobStatus;
export const EmailEventType = pkg.EmailEventType;
export const MarketingConsentState = pkg.MarketingConsentState;
export const SuppressionReason = pkg.SuppressionReason;
export const SyncJobStatus = pkg.SyncJobStatus;
export const SyncJobType = pkg.SyncJobType;
export const AuditAction = pkg.AuditAction;
export const FlowBatchStatus = pkg.FlowBatchStatus;
export const ScheduleRunStatus = pkg.ScheduleRunStatus;

export default pkg;
