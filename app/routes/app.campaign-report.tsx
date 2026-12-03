import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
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
  exportCampaignReportCsv,
  getCampaignReportSummary,
  listCampaignReportCustomers,
} from "../services/campaign-report.server";
import { clampPage, formatDateTime } from "../utils/admin-format";
import {
  campaignStatusBadgeTone,
  campaignStatusLabel,
  type CampaignFilterStatus,
} from "../utils/campaign-report";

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

const VALID_FILTERS = new Set<CampaignFilterStatus>([
  "all",
  "acknowledged",
  "pending",
  "failed",
  "remaining",
]);

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdminAuth(request);
  const shopRow = await ensureShop(shop);
  const url = new URL(request.url);
  const scheduleDate = url.searchParams.get("date");
  const q = url.searchParams.get("q");
  const rawStatus = (url.searchParams.get("status") ?? "all") as CampaignFilterStatus;
  const status: CampaignFilterStatus = VALID_FILTERS.has(rawStatus)
    ? rawStatus
    : "all";
  const page = clampPage(url.searchParams.get("page"));

  if (url.searchParams.get("export") === "csv") {
    const csv = await exportCampaignReportCsv({
      shopId: shopRow.id,
      scheduleDate,
      status,
      q,
    });
    const stamp = scheduleDate || new Date().toISOString().slice(0, 10);
    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="campaign-report-${stamp}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  }

  const summary = await getCampaignReportSummary({
    shopId: shopRow.id,
    scheduleDate,
    storeTimezone: shopRow.timezone || "UTC",
  });

  const list = await listCampaignReportCustomers({
    shopId: shopRow.id,
    scheduleDate: summary.scheduleDate,
    status,
    q,
    page,
    pageSize: 25,
  });

  return {
    shop,
    summary,
    list,
    filters: {
      date: summary.scheduleDate,
      status,
      q: q ?? "",
    },
  };
};

export default function CampaignReportPage() {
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
    return `/app/campaign-report?${next.toString()}`;
  };

  const csvHref = (() => {
    const next = new URLSearchParams(params);
    next.set("date", filters.date);
    next.set("export", "csv");
    next.delete("page");
    return `/app/campaign-report?${next.toString()}`;
  })();

  return (
    <s-page heading="Campaign Report">
      <s-button
        slot="primary-action"
        variant="primary"
        onClick={() => revalidator.revalidate()}
        {...(refreshing ? { loading: true } : {})}
      >
        Refresh report
      </s-button>
      <s-button slot="secondary-actions" href={csvHref} variant="secondary">
        Export CSV
      </s-button>

      <s-banner tone="info" heading="Read-only campaign telemetry">
        Strictly read-only view of Mon/Thu 14:00 UTC campaign execution.
        Acknowledgement confirms Shopify Flow wrote{" "}
        <code>processed_batch_id</code> after Messaging; missing acknowledgement
        does not prove an email was never sent.
      </s-banner>

      <s-section heading={`Campaign window · ${summary.scheduleDate}`}>
        <s-stack direction="block" gap="small-200">
          <s-stack direction="inline" gap="small-200">
            <s-badge tone="info">{summary.slotStartIso}</s-badge>
            <s-badge
              tone={
                summary.scheduleRunStatus === "COMPLETED"
                  ? "success"
                  : summary.scheduleRunStatus === "FAILED"
                    ? "critical"
                    : "caution"
              }
            >
              {summary.scheduleRunStatus ?? "NO_RUN_RECORD"}
            </s-badge>
          </s-stack>
          <s-paragraph>
            Sri Lanka (Asia/Colombo):{" "}
            <strong>{summary.slotSriLankaLabel}</strong> · Store (
            {summary.storeTimezone}): <strong>{summary.slotStoreLabel}</strong>
          </s-paragraph>
        </s-stack>
      </s-section>

      <s-section heading="Campaign counts">
        <s-grid
          gridTemplateColumns="repeat(auto-fill, minmax(155px, 1fr))"
          gap="base"
        >
          <StatCard
            label="Expected"
            value={summary.expectedCount}
            hint={`Tagged: ${summary.taggedCount}`}
          />
          <StatCard
            label="Processed"
            value={summary.processedCount}
            hint="Batches created"
          />
          <StatCard
            label="Acknowledged"
            value={summary.acknowledgedCount}
            hint="Flow B confirmed"
          />
          <StatCard
            label="Pending"
            value={summary.pendingCount}
            hint={`Ready: ${summary.readyCount} · Pending: ${summary.pendingSelectionCount}`}
          />
          <StatCard
            label="Failed"
            value={summary.failedCount}
            hint="No active batch"
          />
          <StatCard
            label="Remaining"
            value={summary.remainingCount}
            hint={`Eligible missed: ${summary.missedEligibleCount}`}
          />
          <StatCard
            label="Completion"
            value={`${summary.completionPct}%`}
          />
        </s-grid>
      </s-section>

      <s-section heading="Webhook queue activity (window)">
        <s-grid
          gridTemplateColumns="repeat(auto-fill, minmax(140px, 1fr))"
          gap="base"
        >
          <StatCard label="Succeeded" value={summary.webhooks.succeeded} />
          <StatCard label="Pending" value={summary.webhooks.pending} />
          <StatCard label="Processing" value={summary.webhooks.processing} />
          <StatCard label="Failed" value={summary.webhooks.failed} />
          <StatCard label="Skipped" value={summary.webhooks.skipped} />
        </s-grid>
      </s-section>

      <s-section heading="Failure reasons">
        {summary.failureReasons.length === 0 ? (
          <s-paragraph>No batch or webhook failures recorded in this window.</s-paragraph>
        ) : (
          <s-stack direction="block" gap="small-200">
            {summary.failureReasons.map((item, idx) => (
              <s-paragraph key={`${item.source}-${item.code}-${idx}`}>
                <s-badge tone="critical">{item.source}</s-badge>{" "}
                <code>{item.code}</code>: {item.message} —{" "}
                <strong>{item.count}</strong>
              </s-paragraph>
            ))}
          </s-stack>
        )}
      </s-section>

      <s-section heading="Filter campaign audience">
        <Form method="get">
          <s-stack direction="block" gap="base">
            <s-select label="Campaign date" name="date" value={filters.date}>
              {summary.availableDates.map((d) => (
                <s-option key={d} value={d}>
                  {d} (14:00 UTC)
                </s-option>
              ))}
            </s-select>
            <s-select label="Status" name="status" value={filters.status}>
              <s-option value="all">All</s-option>
              <s-option value="acknowledged">Acknowledged</s-option>
              <s-option value="pending">Pending / Ready</s-option>
              <s-option value="failed">Failed</s-option>
              <s-option value="remaining">Remaining / Missed</s-option>
            </s-select>
            <s-search-field
              label="Search"
              name="q"
              defaultValue={filters.q}
              placeholder="email or customer GID"
            />
            <s-button type="submit" variant="secondary">
              Apply
            </s-button>
          </s-stack>
        </Form>
      </s-section>

      <s-section heading={`Audience (${list.total})`}>
        {list.rows.length === 0 ? (
          <s-banner tone="info" heading="No matching subscribers">
            No subscribers match the selected campaign filter.
          </s-banner>
        ) : (
          <s-stack direction="block" gap="base">
            {list.rows.map((row) => (
              <s-box
                key={row.subscriberId}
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
                    <s-badge tone={campaignStatusBadgeTone(row.status)}>
                      {campaignStatusLabel(row.status)}
                    </s-badge>
                    <s-badge>{row.marketingConsentState}</s-badge>
                  </s-stack>
                  <s-text color="subdued">{row.email}</s-text>
                  <s-text color="subdued">
                    Batch: {row.batchId ?? "—"} · Products: {row.productCount} ·
                    Subject: {row.subjectFlowKey ?? "—"} · Created:{" "}
                    {formatDateTime(row.batchCreatedAt)} · Next:{" "}
                    {formatDateTime(row.nextEmailAt)}
                  </s-text>
                  {row.failureReason ? (
                    <s-text tone="critical">
                      Failure: {row.failureReason}
                    </s-text>
                  ) : null}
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
