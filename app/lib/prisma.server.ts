/**
 * Prisma runtime exports.
 *
 * - Cloudflare Worker Vite build: `@prisma/client` → wasm shim (vite alias)
 * - Node / tsx / Vitest: `@prisma/client` → generated library client (tsconfig paths)
 *
 * For the `Prisma` namespace types (`Prisma.EmailJobWhereInput`, etc.), also:
 *   import type { Prisma } from "@prisma/client";
 */
import {
  Prisma as PrismaValue,
  PrismaClient as PrismaClientValue,
  WebhookEventStatus as WebhookEventStatusValue,
  EmailJobStatus as EmailJobStatusValue,
  EmailEventType as EmailEventTypeValue,
  MarketingConsentState as MarketingConsentStateValue,
  SuppressionReason as SuppressionReasonValue,
  SyncJobStatus as SyncJobStatusValue,
  SyncJobType as SyncJobTypeValue,
  AuditAction as AuditActionValue,
  FlowBatchStatus as FlowBatchStatusValue,
  ScheduleRunStatus as ScheduleRunStatusValue,
} from "@prisma/client";
import type {
  AuditAction as AuditActionType,
  EmailEventType as EmailEventTypeType,
  EmailJobStatus as EmailJobStatusType,
  FlowBatchStatus as FlowBatchStatusType,
  MarketingConsentState as MarketingConsentStateType,
  PrismaClient as PrismaClientType,
  ScheduleRunStatus as ScheduleRunStatusType,
  SuppressionReason as SuppressionReasonType,
  SyncJobStatus as SyncJobStatusType,
  SyncJobType as SyncJobTypeType,
  WebhookEventStatus as WebhookEventStatusType,
} from "@prisma/client";

const PrismaClient = PrismaClientValue;
type PrismaClient = PrismaClientType;
export { PrismaClient };

export const Prisma = PrismaValue;

const WebhookEventStatus = WebhookEventStatusValue;
type WebhookEventStatus = WebhookEventStatusType;
export { WebhookEventStatus };

const EmailJobStatus = EmailJobStatusValue;
type EmailJobStatus = EmailJobStatusType;
export { EmailJobStatus };

const EmailEventType = EmailEventTypeValue;
type EmailEventType = EmailEventTypeType;
export { EmailEventType };

const MarketingConsentState = MarketingConsentStateValue;
type MarketingConsentState = MarketingConsentStateType;
export { MarketingConsentState };

const SuppressionReason = SuppressionReasonValue;
type SuppressionReason = SuppressionReasonType;
export { SuppressionReason };

const SyncJobStatus = SyncJobStatusValue;
type SyncJobStatus = SyncJobStatusType;
export { SyncJobStatus };

const SyncJobType = SyncJobTypeValue;
type SyncJobType = SyncJobTypeType;
export { SyncJobType };

const AuditAction = AuditActionValue;
type AuditAction = AuditActionType;
export { AuditAction };

const FlowBatchStatus = FlowBatchStatusValue;
type FlowBatchStatus = FlowBatchStatusType;
export { FlowBatchStatus };

const ScheduleRunStatus = ScheduleRunStatusValue;
type ScheduleRunStatus = ScheduleRunStatusType;
export { ScheduleRunStatus };
