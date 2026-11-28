import type { EmailSubject } from "@prisma/client";
import prisma from "../db.server";
import {
  ensureDefaultEmailSubjects,
  formatFlowKey,
} from "./subject-rotation.server";

export async function listEmailSubjects(shopId: string) {
  await prisma.$transaction(async (tx) => {
    await ensureDefaultEmailSubjects(tx, shopId);
  });

  return prisma.emailSubject.findMany({
    where: { shopId, deletedAt: null },
    orderBy: [{ sortOrder: "asc" }, { flowKey: "asc" }],
  });
}

export async function createEmailSubject(options: {
  shopId: string;
  subjectLine: string;
  flowKey?: string;
  enabled?: boolean;
}): Promise<EmailSubject> {
  const subjectLine = options.subjectLine.trim();
  if (!subjectLine) throw new Error("subject_line_required");
  if (subjectLine.length > 150) throw new Error("subject_line_too_long");

  const maxOrder = await prisma.emailSubject.aggregate({
    where: { shopId: options.shopId, deletedAt: null },
    _max: { sortOrder: true },
  });
  const nextOrder = (maxOrder._max.sortOrder ?? 0) + 1;
  const flowKey =
    formatFlowKey(options.flowKey ?? nextOrder) || formatFlowKey(nextOrder);

  return prisma.emailSubject.create({
    data: {
      shopId: options.shopId,
      flowKey,
      subjectLine,
      sortOrder: nextOrder,
      enabled: options.enabled !== false,
    },
  });
}

export async function updateEmailSubject(options: {
  shopId: string;
  id: string;
  subjectLine?: string;
  enabled?: boolean;
  sortOrder?: number;
}): Promise<EmailSubject> {
  const existing = await prisma.emailSubject.findFirstOrThrow({
    where: { id: options.id, shopId: options.shopId, deletedAt: null },
  });

  const subjectLine =
    options.subjectLine != null
      ? options.subjectLine.trim()
      : existing.subjectLine;
  if (!subjectLine) throw new Error("subject_line_required");
  if (subjectLine.length > 150) throw new Error("subject_line_too_long");

  return prisma.emailSubject.update({
    where: { id: existing.id },
    data: {
      subjectLine,
      enabled: options.enabled ?? existing.enabled,
      sortOrder: options.sortOrder ?? existing.sortOrder,
    },
  });
}

export async function softDeleteEmailSubject(options: {
  shopId: string;
  id: string;
}): Promise<void> {
  const existing = await prisma.emailSubject.findFirstOrThrow({
    where: { id: options.id, shopId: options.shopId, deletedAt: null },
  });
  await prisma.emailSubject.update({
    where: { id: existing.id },
    data: { deletedAt: new Date(), enabled: false },
  });
}
