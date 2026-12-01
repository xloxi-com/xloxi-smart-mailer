/**
 * Client-safe upcoming campaign helpers (no Prisma / Node imports).
 */

export type ExclusionReason =
  | "not_subscribed"
  | "suppressed"
  | "paused"
  | "ineligible"
  | "pending_batch"
  | "not_due_yet";

export type UpcomingCampaignStatus = "scheduled" | "not_scheduled";

export function exclusionReasonLabel(reason: ExclusionReason | null): string {
  switch (reason) {
    case "not_subscribed":
      return "Not subscribed / invalid consent";
    case "suppressed":
      return "Suppressed";
    case "paused":
      return "Paused";
    case "ineligible":
      return "Ineligible";
    case "pending_batch":
      return "Unresolved pending batch";
    case "not_due_yet":
      return "Next email after campaign";
    default:
      return "";
  }
}
