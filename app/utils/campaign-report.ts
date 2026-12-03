/**
 * Client-safe Campaign Report types and formatting helpers (no Prisma / Node imports).
 */

export type CampaignCustomerStatus =
  | "acknowledged"
  | "ready"
  | "pending"
  | "failed"
  | "remaining";

export type CampaignFilterStatus =
  | "all"
  | "acknowledged"
  | "pending"
  | "failed"
  | "remaining";

export function campaignStatusLabel(status: CampaignCustomerStatus): string {
  switch (status) {
    case "acknowledged":
      return "Acknowledged";
    case "ready":
      return "Ready (Flow B)";
    case "pending":
      return "Pending selection";
    case "failed":
      return "Failed";
    case "remaining":
      return "Remaining / Not processed";
  }
}

export function campaignStatusBadgeTone(
  status: CampaignCustomerStatus,
): "success" | "info" | "caution" | "critical" {
  switch (status) {
    case "acknowledged":
      return "success";
    case "ready":
    case "pending":
      return "info";
    case "failed":
      return "critical";
    case "remaining":
      return "caution";
  }
}
