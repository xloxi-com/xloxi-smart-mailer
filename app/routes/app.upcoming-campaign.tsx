import type {
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  Form,
  useLoaderData,
  useRevalidator,
  useSearchParams,
} from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { requireAdminAuth } from "../shopify/auth.server";
import { ensureShop } from "../services/shop.server";
import {
  exportUpcomingCampaignCsv,
  getUpcomingCampaignSummary,
  listUpcomingCampaignAudience,
  resolveNextCampaignAt,
} from "../services/upcoming-campaign.server";
import { clampPage, formatDateTime } from "../utils/admin-format";
import {
  exclusionReasonLabel,
  type UpcomingCampaignStatus,
} from "../utils/upcoming-campaign";

function StatCard({
  label,
  value,
  hint,
}: {
  label: string;
  value: string | number;
  hint?: string;
}) {
  return (
    <s-box
      padding="base"
      borderWidth="base"
      borderRadius="base"
      background="subdued"
    >
      <s-stack direction="block" gap="small-200">
        <s-text color="subdued">{label}</s-text>
        <s-heading>{value}</s-heading>
        {hint ? <s-text color="subdued">{hint}</s-text> : null}
      </s-stack>
    </s-box>
  );
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdminAuth(request);
  const shopRow = await ensureShop(shop);
  const url = new URL(request.url);
  const now = new Date();
  const campaignAt = resolveNextCampaignAt(now);
  const q = url.searchParams.get("q");
  const statusParam = url.searchParams.get("status");
  const status: UpcomingCampaignStatus | "all" =
    statusParam === "not_scheduled" || statusParam === "all"
      ? statusParam
      : "scheduled";
  const page = clampPage(url.searchParams.get("page"));

  if (url.searchParams.get("export") === "csv") {
    const csv = await exportUpcomingCampaignCsv({
      shopId: shopRow.id,
      campaignAt,
      q,
    });
    const stamp = campaignAt.toISOString().slice(0, 10);
    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="upcoming-campaign-${stamp}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  }

  const [summary, list] = await Promise.all([
    getUpcomingCampaignSummary({
      shopId: shopRow.id,
      now,
      storeTimezone: shopRow.timezone || "UTC",
    }),
    listUpcomingCampaignAudience({
      shopId: shopRow.id,
      campaignAt,
      q,
      status,
      page,
      pageSize: 25,
    }),
  ]);

  return {
    shop,
    summary,
    list,
    filters: { q: q ?? "", status },
  };
};

export default function UpcomingCampaignPage() {
  const { summary, list, filters } = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const revalidator = useRevalidator();
  const totalPages = Math.max(1, Math.ceil(list.total / list.pageSize));
  const refreshing = revalidator.state === "loading";

  const queryWith = (updates: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(updates)) {
      if (v == null || v === "") next.delete(k);
      else next.set(k, v);
    }
    next.delete("export");
    return `/app/upcoming-campaign?${next.toString()}`;
  };

  const csvHref = (() => {
    const next = new URLSearchParams(params);
    next.set("export", "csv");
    next.delete("page");
    return `/app/upcoming-campaign?${next.toString()}`;
  })();

  const exclusionEntries = (
    Object.entries(summary.exclusions) as [
      keyof typeof summary.exclusions,
      number,
    ][]
  ).filter(([, count]) => count > 0);

  return (
    <s-page heading="Upcoming Campaign">
      <s-button
        slot="primary-action"
        variant="primary"
        onClick={() => revalidator.revalidate()}
        {...(refreshing ? { loading: true } : {})}
      >
        Refresh audience
      </s-button>
      <s-button slot="secondary-actions" href={csvHref} variant="secondary">
        Export CSV
      </s-button>

      <s-banner tone="info" heading="Read-only forecast">
        This page never sends email, creates batches, or changes subscriber
        schedules. Every eligible subscribed customer is forecast for the next
        Mon/Thu 14:00 UTC campaign (same-day stagger included). Unsubscribed,
        suppressed, paused, and unresolved pending-batch customers are excluded.
      </s-banner>

      <s-section heading="Next campaign">
        <s-stack direction="block" gap="small-200">
          <s-paragraph>
            <strong>{summary.campaignAtUtcLabel}</strong>
          </s-paragraph>
          <s-paragraph>
            Sri Lanka ({summary.sriLankaTimezone}):{" "}
            <strong>{summary.campaignAtSriLanka}</strong>
          </s-paragraph>
          <s-paragraph>
            Store ({summary.storeTimezone}):{" "}
            <strong>{summary.campaignAtStore}</strong>
          </s-paragraph>
        </s-stack>
      </s-section>

      <s-section heading="Audience summary">
        <s-grid
          gridTemplateColumns="repeat(auto-fill, minmax(160px, 1fr))"
          gap="base"
        >
          <StatCard
            label="Total subscribers"
            value={summary.totalSubscribers}
          />
          <StatCard
            label="Total eligible"
            value={summary.totalEligibleSubscribers}
          />
          <StatCard
            label="Due for campaign"
            value={summary.subscribersDue}
            hint="As of campaign time"
          />
          <StatCard
            label="Expected emails"
            value={summary.expectedEmailCount}
          />
          <StatCard
            label="Excluded"
            value={summary.excludedCount}
          />
          <StatCard
            label="Pending batches"
            value={summary.pendingBatchCount}
            hint="Unresolved PENDING/READY"
          />
        </s-grid>
      </s-section>

      <s-section heading="Exclusion reasons">
        {exclusionEntries.length === 0 ? (
          <s-paragraph>No exclusions for this forecast.</s-paragraph>
        ) : (
          <s-stack direction="block" gap="small-200">
            {exclusionEntries.map(([reason, count]) => (
              <s-paragraph key={reason}>
                {exclusionReasonLabel(reason)}: <strong>{count}</strong>
              </s-paragraph>
            ))}
          </s-stack>
        )}
      </s-section>

      <s-section heading="Audience filters">
        <Form method="get">
          <s-stack direction="block" gap="base">
            <s-search-field
              label="Search"
              name="q"
              defaultValue={filters.q}
              placeholder="email or customer GID"
            />
            <s-select label="Status" name="status" value={filters.status}>
              <s-option value="scheduled">Scheduled</s-option>
              <s-option value="not_scheduled">Not scheduled</s-option>
              <s-option value="all">All</s-option>
            </s-select>
            <s-button type="submit" variant="secondary">
              Apply
            </s-button>
          </s-stack>
        </Form>
      </s-section>

      <s-section heading={`Customers (${list.total})`}>
        {list.rows.length === 0 ? (
          <s-banner tone="info" heading="No customers match">
            No customers match this forecast filter.
          </s-banner>
        ) : (
          <s-stack direction="block" gap="base">
            {list.rows.map((row) => (
              <s-box
                key={row.id}
                padding="base"
                borderWidth="base"
                borderRadius="base"
                background="subdued"
              >
                <s-stack direction="block" gap="small-200">
                  <s-stack direction="inline" gap="small-200">
                    <s-paragraph>
                      <strong>{row.customerName}</strong>
                    </s-paragraph>
                    <s-badge
                      tone={
                        row.status === "scheduled" ? "success" : "caution"
                      }
                    >
                      {row.status === "scheduled"
                        ? "Scheduled"
                        : "Not scheduled"}
                    </s-badge>
                    <s-badge>{row.marketingConsentState}</s-badge>
                  </s-stack>
                  <s-text color="subdued">{row.email}</s-text>
                  <s-text color="subdued">
                    Last email: {formatDateTime(row.lastEmailAt)} · Next:{" "}
                    {formatDateTime(row.nextEmailAt)}
                    {row.exclusionReason
                      ? ` · ${exclusionReasonLabel(row.exclusionReason)}`
                      : ""}
                  </s-text>
                </s-stack>
              </s-box>
            ))}
          </s-stack>
        )}

        <s-stack direction="inline" gap="base">
          {list.page > 1 ? (
            <s-link href={queryWith({ page: String(list.page - 1) })}>
              Previous
            </s-link>
          ) : null}
          <s-paragraph>
            Page {list.page} / {totalPages}
          </s-paragraph>
          {list.page < totalPages ? (
            <s-link href={queryWith({ page: String(list.page + 1) })}>
              Next
            </s-link>
          ) : null}
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
