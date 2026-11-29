import { useEffect, useMemo, useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
  ShouldRevalidateFunctionArgs,
} from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import {
  requireAdminAuth,
  throwReauthorizeIfSessionInvalid,
} from "../shopify/auth.server";
import { ensureShop } from "../services/shop.server";
import {
  prepareTestBatch,
  previewRandomSelection,
  searchTestSubscribers,
  type TestSubscriberRow,
} from "../services/selection-preview.server";
import { clampPage, formatMoney } from "../utils/admin-format";
import { toMerchantSafeError } from "../lib/safe-error.server";

const SEARCH_DEBOUNCE_MS = 300;

/**
 * Preview (and prepare UI feedback) is fully carried by the fetcher action
 * response. Revalidating parent + child loaders right after POST contends for
 * the Cloudflare Workers Prisma pool (max:1) and surfaces as a blank
 * "Application Error" even when the action itself succeeded.
 */
export function shouldRevalidate({
  formMethod,
  formData,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (formMethod && formMethod !== "GET") {
    const intent = String(formData?.get("intent") ?? "");
    if (intent === "preview" || intent === "prepare") {
      return false;
    }
  }
  return defaultShouldRevalidate;
}

function blockReasonLabel(reason: string | null): string | null {
  switch (reason) {
    case "marketing_not_subscribed":
      return "Not subscribed to marketing";
    case "customer_suppressed":
      return "Suppressed — cannot send";
    case "customer_paused":
      return "Paused";
    case "customer_ineligible":
      return "Ineligible";
    case "customer_deleted":
      return "Deleted";
    default:
      return reason;
  }
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdminAuth(request);
  const shopRow = await ensureShop(shop);
  const url = new URL(request.url);
  const subscribers = await searchTestSubscribers({
    shopId: shopRow.id,
    q: url.searchParams.get("q"),
    page: clampPage(url.searchParams.get("page")),
    pageSize: 25,
  });
  return {
    shop,
    subscribers,
    defaults: {
      productsPerEmail: shopRow.automationSettings?.productsPerEmail ?? 4,
      inStockOnly: shopRow.automationSettings?.inStockOnly !== false,
      intervalDays: shopRow.automationSettings?.intervalDays ?? 3,
    },
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const subscriberId = String(form.get("subscriberId") ?? "");
  const batchSize = Number(form.get("batchSize") ?? 4);

  if (!subscriberId) {
    return { ok: false, intent, error: "Select a test customer" };
  }

  try {
    const { shop, admin } = await requireAdminAuth(request);
    const shopRow = await ensureShop(shop);

    if (intent === "preview") {
      const selection = await previewRandomSelection({
        shopId: shopRow.id,
        subscriberId,
        batchSize,
        inStockOnly: shopRow.automationSettings?.inStockOnly !== false,
      });
      // Plain JSON only — Prisma Decimal / raw-query values must be strings
      // so the fetcher response never trips React Router serialization.
      return {
        ok: true,
        intent,
        selection: selection
          ? {
              cycleNumber: Number(selection.cycleNumber),
              startedNewCycle: Boolean(selection.startedNewCycle),
              products: selection.products.map((p) => ({
                id: String(p.id),
                title: String(p.title ?? ""),
                handle: p.handle != null ? String(p.handle) : null,
                imageUrl: p.imageUrl != null ? String(p.imageUrl) : null,
                price: p.priceMin != null ? String(p.priceMin) : null,
                currencyCode:
                  p.currencyCode != null ? String(p.currencyCode) : null,
              })),
            }
          : null,
      };
    }

    if (intent === "prepare") {
      if (String(form.get("confirm") ?? "") !== "1") {
        return {
          ok: false,
          intent,
          error: "Confirm preparing the test batch",
        };
      }
      const result = await prepareTestBatch({
        client: admin,
        shopDomain: shop,
        shopId: shopRow.id,
        subscriberId,
        batchSize,
        inStockOnly: shopRow.automationSettings?.inStockOnly !== false,
        intervalDays: shopRow.automationSettings?.intervalDays ?? 3,
      });
      if (!result.ok) {
        return {
          ok: false,
          intent,
          error: "Could not prepare a single-customer Flow test batch",
          detail:
            result.flow.status === "skipped" || result.flow.status === "failed"
              ? result.flow.reason
              : result.flow.status,
        };
      }
      return {
        ok: true,
        intent,
        flowStatus: result.flow.status,
        batchId:
          result.flow.status === "ready" || result.flow.status === "acknowledged"
            ? result.flow.batchId
            : null,
      };
    }
  } catch (error) {
    if (error instanceof Response) throw error;
    throwReauthorizeIfSessionInvalid(error);
    const message =
      error instanceof Error ? error.message : "Selection failed";
    const friendly =
      blockReasonLabel(message) ??
      toMerchantSafeError(error, "Selection failed");
    return {
      ok: false,
      intent,
      error: friendly,
    };
  }

  return { ok: false, intent, error: "unknown_intent" };
};

export default function RandomSelectionPage() {
  const initial = useLoaderData<typeof loader>();
  const actionFetcher = useFetcher<typeof action>();
  const searchFetcher = useFetcher<typeof loader>();
  const shopify = useAppBridge();

  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<TestSubscriberRow | null>(null);
  const [batchSize, setBatchSize] = useState(
    String(initial.defaults.productsPerEmail),
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query.trim());
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    // Skip while an action is in flight so we don't contend for the Workers
    // Prisma pool (max:1). Do not depend on actionFetcher.state — becoming
    // idle again must not trigger another load (that reintroduces the race).
    if (actionFetcher.state !== "idle") return;
    const params = new URLSearchParams();
    if (debouncedQuery) params.set("q", debouncedQuery);
    if (page > 1) params.set("page", String(page));
    const qs = params.toString();
    searchFetcher.load(qs ? `/app/selection?${qs}` : "/app/selection");
    // searchFetcher identity changes; depend on query inputs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional
  }, [debouncedQuery, page]);

  const subscribers = searchFetcher.data?.subscribers ?? initial.subscribers;
  const totalPages = Math.max(
    1,
    Math.ceil(subscribers.total / subscribers.pageSize),
  );
  const searching =
    searchFetcher.state === "loading" || searchFetcher.state === "submitting";

  const selectedBlocked = useMemo(() => {
    if (!selected) return "Select a test customer";
    if (!selected.selectable) {
      return (
        blockReasonLabel(selected.blockReason) ??
        "This customer cannot receive a test batch"
      );
    }
    return null;
  }, [selected]);

  useEffect(() => {
    if (!actionFetcher.data) return;
    if (!actionFetcher.data.ok && actionFetcher.data.error) {
      shopify.toast.show(actionFetcher.data.error, { isError: true });
      return;
    }
    if (actionFetcher.data.intent === "preview") {
      shopify.toast.show(
        actionFetcher.data.selection
          ? `Preview · ${actionFetcher.data.selection.products.length} product(s)`
          : "No eligible products for preview",
      );
    }
    if (actionFetcher.data.intent === "prepare" && actionFetcher.data.ok) {
      shopify.toast.show(
        `Test batch ${actionFetcher.data.flowStatus}${actionFetcher.data.batchId ? ` · ${actionFetcher.data.batchId}` : ""}`,
      );
    }
  }, [actionFetcher.data, shopify]);

  const preview =
    actionFetcher.data?.intent === "preview"
      ? actionFetcher.data.selection
      : null;

  const submitPreview = () => {
    if (!selected || selectedBlocked) {
      shopify.toast.show(selectedBlocked ?? "Select a test customer", {
        isError: true,
      });
      return;
    }
    actionFetcher.submit(
      {
        intent: "preview",
        subscriberId: selected.id,
        batchSize,
      },
      { method: "POST" },
    );
  };

  return (
    <s-page heading="Random Selection">
      <s-section heading="Test selection">
        <s-paragraph>
          Safe single-customer test: preview or prepare one subscribed customer
          only (no bulk tags). Preparing writes Shopify tags/metafields for Flow
          — this app never sends email. Messaging still requires Workflow B.
          Product history is preserved.
        </s-paragraph>
        <s-stack direction="block" gap="base">
          <s-search-field
            label="Search customers"
            name="q"
            value={query}
            placeholder="Email or Shopify customer ID"
            onInput={(event) =>
              setQuery(String(event.currentTarget.value ?? ""))
            }
            onChange={(event) =>
              setQuery(String(event.currentTarget.value ?? ""))
            }
          />

          <s-box padding="base" borderWidth="base" borderRadius="base">
            <s-stack direction="block" gap="base">
              <s-stack direction="inline" gap="base">
                <s-paragraph>
                  {searching ? "Searching…" : `${subscribers.total} match(es)`}
                  {subscribers.q ? ` for “${subscribers.q}”` : ""}
                </s-paragraph>
              </s-stack>

              {subscribers.rows.length === 0 ? (
                <s-banner tone="info" heading="No subscriber found">
                  No customers match this search. Try a full email (for example
                  wndgayan@gmail.com) or the Shopify customer ID, then sync
                  subscribers if the customer is missing.
                </s-banner>
              ) : (
                <s-stack direction="block" gap="small-200">
                  {subscribers.rows.map((row) => {
                    const isSelected = selected?.id === row.id;
                    return (
                      <s-box
                        key={row.id}
                        padding="base"
                        borderWidth="base"
                        borderRadius="base"
                        {...(isSelected ? { background: "subdued" } : {})}
                      >
                        <s-stack direction="block" gap="small-200">
                          <s-stack direction="inline" gap="base">
                            <s-stack direction="block" gap="small-200">
                              <s-paragraph>
                                <strong>{row.emailNormalized}</strong>
                                {isSelected ? " · selected" : ""}
                              </s-paragraph>
                              <s-text color="subdued">
                                {row.shopifyCustomerGid}
                              </s-text>
                            </s-stack>
                            <s-button
                              variant={isSelected ? "primary" : "secondary"}
                              onClick={() => setSelected(row)}
                            >
                              {isSelected ? "Selected" : "Select"}
                            </s-button>
                          </s-stack>
                          <s-stack direction="inline" gap="small-200">
                            <s-badge
                              tone={
                                row.marketingConsentState === "SUBSCRIBED"
                                  ? "success"
                                  : "warning"
                              }
                            >
                              {row.marketingConsentState}
                            </s-badge>
                            <s-badge
                              tone={row.eligible ? "success" : "caution"}
                            >
                              {row.eligible ? "Eligible" : "Ineligible"}
                            </s-badge>
                            {row.paused ? (
                              <s-badge tone="warning">Paused</s-badge>
                            ) : null}
                            {row.isSuppressed ? (
                              <s-badge tone="critical">Suppressed</s-badge>
                            ) : null}
                            {!row.selectable ? (
                              <s-badge tone="critical">
                                {blockReasonLabel(row.blockReason) ?? "Blocked"}
                              </s-badge>
                            ) : (
                              <s-badge tone="success">Selectable</s-badge>
                            )}
                          </s-stack>
                        </s-stack>
                      </s-box>
                    );
                  })}
                </s-stack>
              )}

              {subscribers.total > subscribers.pageSize ? (
                <s-stack direction="inline" gap="base">
                  <s-button
                    variant="secondary"
                    disabled={page <= 1 || searching}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    Previous
                  </s-button>
                  <s-paragraph>
                    Page {subscribers.page} of {totalPages}
                  </s-paragraph>
                  <s-button
                    variant="secondary"
                    disabled={page >= totalPages || searching}
                    onClick={() =>
                      setPage((p) => Math.min(totalPages, p + 1))
                    }
                  >
                    Next
                  </s-button>
                </s-stack>
              ) : null}
            </s-stack>
          </s-box>

          {selected ? (
            <s-banner
              tone={selected.selectable ? "success" : "warning"}
              heading={
                selected.selectable
                  ? "Customer selected"
                  : "Customer cannot receive a test batch"
              }
            >
              {selected.emailNormalized} · {selected.marketingConsentState}
              {selected.paused ? " · paused" : ""}
              {selected.isSuppressed ? " · suppressed" : ""}
              {!selected.eligible ? " · ineligible" : ""}
              {selectedBlocked && !selected.selectable
                ? ` — ${selectedBlocked}`
                : ""}
            </s-banner>
          ) : (
            <s-banner tone="info" heading="No customer selected">
              Search and select a subscribed, eligible customer to preview or
              prepare a test batch.
            </s-banner>
          )}

          <s-number-field
            label="Product quantity"
            name="batchSize"
            min={1}
            max={6}
            value={batchSize}
            onChange={(event) =>
              setBatchSize(String(event.currentTarget.value ?? "4"))
            }
          />
          <s-stack direction="inline" gap="base">
            <s-button
              variant="primary"
              disabled={Boolean(selectedBlocked)}
              onClick={submitPreview}
            >
              Preview random products
            </s-button>
            <s-button
              variant="secondary"
              disabled={Boolean(selectedBlocked)}
              onClick={submitPreview}
            >
              Regenerate selection
            </s-button>
            <s-button
              variant="secondary"
              disabled={Boolean(selectedBlocked)}
              onClick={() => {
                if (!selected || selectedBlocked) {
                  shopify.toast.show(
                    selectedBlocked ?? "Select a test customer",
                    { isError: true },
                  );
                  return;
                }
                if (
                  !window.confirm(
                    "Prepare a test batch? This writes customer tags and metafields. It will not send email from XLOXI. Shopify Messaging may send if Workflow B is live.",
                  )
                ) {
                  return;
                }
                actionFetcher.submit(
                  {
                    intent: "prepare",
                    subscriberId: selected.id,
                    batchSize,
                    confirm: "1",
                  },
                  { method: "POST" },
                );
              }}
            >
              Prepare test batch
            </s-button>
          </s-stack>
        </s-stack>
      </s-section>

      <s-section heading="Preview">
        {!preview ? (
          <s-banner tone="info" heading="No preview yet">
            Run a preview to see products before reservation. Preview does not
            write history or tags.
          </s-banner>
        ) : preview.products.length === 0 ? (
          <s-banner tone="warning" heading="No eligible products">
            Nothing to show for this customer right now. Sync products or check
            eligibility, then try again.
          </s-banner>
        ) : (
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Cycle {preview.cycleNumber}
              {preview.startedNewCycle ? " · new cycle" : ""} ·{" "}
              {preview.products.length} product(s)
            </s-paragraph>
            {preview.products.map((p) => (
              <s-box
                key={p.id}
                padding="base"
                borderWidth="base"
                borderRadius="base"
              >
                <s-stack direction="inline" gap="base">
                  <s-thumbnail
                    src={p.imageUrl ?? undefined}
                    alt={p.title || "Product"}
                    size="small"
                  />
                  <s-stack direction="block" gap="small-200">
                    <s-paragraph>
                      <strong>{p.title || "Untitled product"}</strong>
                    </s-paragraph>
                    <s-text color="subdued">
                      {p.handle ? `xloxi-pick:${p.handle}` : "missing handle"}
                      {" · "}
                      {formatMoney(p.price, p.currencyCode)}
                    </s-text>
                  </s-stack>
                </s-stack>
              </s-box>
            ))}
          </s-stack>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
