/**
 * Per-subscriber email subject rotation.
 *
 * Shopify Messaging subject lines only support limited personalization
 * (name/email/location) — not customer metafields or arbitrary Liquid.
 * XLOXI therefore selects a subject, writes xloxi.subject_id (flowKey), and
 * Shopify Flow routes to a Messaging campaign whose static subject matches.
 */
import type { EmailSubject, Prisma } from "@prisma/client";
import { FlowBatchStatus } from "../lib/prisma.server";
import { DEFAULT_EMAIL_SUBJECTS } from "./default-email-subjects.server";

type Tx = Prisma.TransactionClient;

export type SelectedSubject = {
  id: string;
  flowKey: string;
  subjectLine: string;
  cycleNumber: number;
  startedNewCycle: boolean;
};

export async function ensureDefaultEmailSubjects(
  tx: Tx,
  shopId: string,
): Promise<number> {
  const existing = await tx.emailSubject.count({
    where: { shopId, deletedAt: null },
  });
  if (existing > 0) return 0;

  await tx.emailSubject.createMany({
    data: DEFAULT_EMAIL_SUBJECTS.map((row) => ({
      shopId,
      flowKey: row.flowKey,
      subjectLine: row.subjectLine,
      sortOrder: row.sortOrder,
      enabled: true,
    })),
  });
  return DEFAULT_EMAIL_SUBJECTS.length;
}

/**
 * Pick a random enabled subject not yet used in the subscriber's current
 * subject cycle. Resets the cycle when all enabled subjects are exhausted.
 * Also excludes subjects already reserved on PENDING/READY batches.
 */
export async function selectNextEmailSubject(
  tx: Tx,
  options: {
    shopId: string;
    subscriberId: string;
    subjectCycleNumber: number;
  },
): Promise<SelectedSubject | null> {
  await ensureDefaultEmailSubjects(tx, options.shopId);

  let cycleNumber = options.subjectCycleNumber;
  let startedNewCycle = false;

  const enabled = await tx.emailSubject.findMany({
    where: { shopId: options.shopId, enabled: true, deletedAt: null },
    orderBy: [{ sortOrder: "asc" }, { flowKey: "asc" }],
  });
  if (enabled.length === 0) return null;

  const usedIds = await listUsedSubjectIdsInCycle(tx, {
    shopId: options.shopId,
    subscriberId: options.subscriberId,
    cycleNumber,
  });

  let pool = enabled.filter((s) => !usedIds.has(s.id));
  if (pool.length === 0) {
    cycleNumber += 1;
    startedNewCycle = true;
    pool = enabled;
  }

  const reservedIds = await listReservedSubjectIds(tx, {
    shopId: options.shopId,
    subscriberId: options.subscriberId,
  });
  const available = pool.filter((s) => !reservedIds.has(s.id));
  const finalPool = available.length > 0 ? available : pool;
  if (finalPool.length === 0) return null;

  const pick = finalPool[Math.floor(Math.random() * finalPool.length)]!;
  return {
    id: pick.id,
    flowKey: pick.flowKey,
    subjectLine: pick.subjectLine,
    cycleNumber,
    startedNewCycle,
  };
}

async function listUsedSubjectIdsInCycle(
  tx: Tx,
  options: { shopId: string; subscriberId: string; cycleNumber: number },
): Promise<Set<string>> {
  const rows = await tx.subjectHistory.findMany({
    where: {
      shopId: options.shopId,
      subscriberId: options.subscriberId,
      cycleNumber: options.cycleNumber,
    },
    select: { emailSubjectId: true },
  });
  return new Set(rows.map((r) => r.emailSubjectId));
}

async function listReservedSubjectIds(
  tx: Tx,
  options: { shopId: string; subscriberId: string },
): Promise<Set<string>> {
  const rows = await tx.emailJob.findMany({
    where: {
      shopId: options.shopId,
      subscriberId: options.subscriberId,
      flowStatus: { in: [FlowBatchStatus.PENDING, FlowBatchStatus.READY] },
      selectedSubjectId: { not: null },
    },
    select: { selectedSubjectId: true },
  });
  return new Set(
    rows
      .map((r) => r.selectedSubjectId)
      .filter((id): id is string => Boolean(id)),
  );
}

/** Commit subject history after Flow acknowledgement (not at ready). */
export async function commitSubjectHistoryAfterAck(
  tx: Tx,
  options: {
    shopId: string;
    subscriberId: string;
    emailSubjectId: string;
    cycleNumber: number;
    emailJobId: string;
  },
): Promise<void> {
  await tx.subjectHistory.upsert({
    where: {
      shopId_subscriberId_emailSubjectId_cycleNumber: {
        shopId: options.shopId,
        subscriberId: options.subscriberId,
        emailSubjectId: options.emailSubjectId,
        cycleNumber: options.cycleNumber,
      },
    },
    create: {
      shopId: options.shopId,
      subscriberId: options.subscriberId,
      emailSubjectId: options.emailSubjectId,
      cycleNumber: options.cycleNumber,
      emailJobId: options.emailJobId,
    },
    update: {
      emailJobId: options.emailJobId,
      usedAt: new Date(),
    },
  });

  await tx.subscriber.update({
    where: { id: options.subscriberId },
    data: { subjectCycleNumber: options.cycleNumber },
  });
}

export function formatFlowKey(sortOrderOrKey: string | number): string {
  const n = Number(sortOrderOrKey);
  if (Number.isFinite(n) && n >= 1 && n <= 99) {
    return String(Math.floor(n)).padStart(2, "0");
  }
  return String(sortOrderOrKey).trim().slice(0, 16);
}

export type { EmailSubject };
