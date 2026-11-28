import { useEffect } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { Form, useFetcher, useLoaderData, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { requireAdminAuth } from "../shopify/auth.server";
import { ensureShop } from "../services/shop.server";
import {
  createEmailSubject,
  listEmailSubjects,
  softDeleteEmailSubject,
  updateEmailSubject,
} from "../services/admin-subjects.server";
import { toMerchantSafeError } from "../lib/safe-error.server";
import {
  XLOXI_METAFIELD_KEYS,
  XLOXI_METAFIELD_NAMESPACE,
} from "../services/flow-tags.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdminAuth(request);
  const shopRow = await ensureShop(shop);
  const subjects = await listEmailSubjects(shopRow.id);
  return {
    shop,
    subjects: subjects.map((s) => ({
      id: s.id,
      flowKey: s.flowKey,
      subjectLine: s.subjectLine,
      enabled: s.enabled,
      sortOrder: s.sortOrder,
    })),
    metafield: `${XLOXI_METAFIELD_NAMESPACE}.${XLOXI_METAFIELD_KEYS.subjectId}`,
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await requireAdminAuth(request);
  const shopRow = await ensureShop(shop);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");

  try {
    if (intent === "create") {
      const row = await createEmailSubject({
        shopId: shopRow.id,
        subjectLine: String(form.get("subjectLine") ?? ""),
        flowKey: String(form.get("flowKey") ?? "") || undefined,
      });
      return { ok: true, intent, id: row.id };
    }

    if (intent === "update") {
      const id = String(form.get("id") ?? "");
      await updateEmailSubject({
        shopId: shopRow.id,
        id,
        subjectLine: String(form.get("subjectLine") ?? ""),
        enabled: form.get("enabled") === "on" || form.get("enabled") === "true",
        sortOrder: Number(form.get("sortOrder") ?? 0),
      });
      return { ok: true, intent, id };
    }

    if (intent === "toggle") {
      const id = String(form.get("id") ?? "");
      const enabled = String(form.get("enabled") ?? "") === "true";
      await updateEmailSubject({ shopId: shopRow.id, id, enabled });
      return { ok: true, intent, id };
    }

    if (intent === "delete") {
      const id = String(form.get("id") ?? "");
      await softDeleteEmailSubject({ shopId: shopRow.id, id });
      return { ok: true, intent, id };
    }
  } catch (error) {
    return {
      ok: false,
      intent,
      error: toMerchantSafeError(error, "Could not save subject"),
    };
  }

  return { ok: false, intent, error: "unknown_intent" };
};

export default function EmailSubjectsPage() {
  const { subjects, metafield } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const revalidator = useRevalidator();

  useEffect(() => {
    if (!fetcher.data) return;
    if (!fetcher.data.ok && fetcher.data.error) {
      shopify.toast.show(fetcher.data.error, { isError: true });
      return;
    }
    if (fetcher.data.ok) {
      shopify.toast.show("Subjects updated");
      revalidator.revalidate();
    }
  }, [fetcher.data, shopify, revalidator]);

  return (
    <s-page heading="Email Subjects">
      <s-section heading="How subject rotation works">
        <s-paragraph>
          Shopify Messaging subject lines do not support customer metafield
          Liquid. XLOXI selects a subject per subscriber, writes{" "}
          <code>{metafield}</code>, then Flow routes to one Messaging campaign
          with a matching static subject. Subjects do not repeat for a
          subscriber until every enabled subject has been used.
        </s-paragraph>
        <s-paragraph>
          See <code>docs/SUBJECT_ROTATION_FLOW.md</code> for exact Flow branches
          (keys 01–20). Use{" "}
          <s-link href="/app/flow">Shopify Flow Integration</s-link> to ensure
          metafield definitions exist.
        </s-paragraph>
      </s-section>

      <s-section heading={`Subjects (${subjects.length})`}>
        <s-stack direction="block" gap="base">
          {subjects.map((row) => (
            <s-box
              key={row.id}
              padding="base"
              borderWidth="base"
              borderRadius="base"
              background="subdued"
            >
              <fetcher.Form method="post">
                <input type="hidden" name="intent" value="update" />
                <input type="hidden" name="id" value={row.id} />
                <s-stack direction="block" gap="small-200">
                  <s-stack direction="inline" gap="base">
                    <s-badge>Key {row.flowKey}</s-badge>
                    <s-badge tone={row.enabled ? "success" : "caution"}>
                      {row.enabled ? "enabled" : "disabled"}
                    </s-badge>
                  </s-stack>
                  <s-text-field
                    label="Subject line"
                    name="subjectLine"
                    defaultValue={row.subjectLine}
                    required
                  />
                  <s-number-field
                    label="Sort order"
                    name="sortOrder"
                    defaultValue={String(row.sortOrder)}
                    min={0}
                  />
                  <s-checkbox
                    name="enabled"
                    label="Enabled for rotation"
                    defaultChecked={row.enabled}
                  />
                  <s-stack direction="inline" gap="base">
                    <s-button type="submit" variant="primary">
                      Save
                    </s-button>
                    <s-button
                      type="button"
                      onClick={() =>
                        fetcher.submit(
                          {
                            intent: "toggle",
                            id: row.id,
                            enabled: String(!row.enabled),
                          },
                          { method: "POST" },
                        )
                      }
                    >
                      {row.enabled ? "Disable" : "Enable"}
                    </s-button>
                    <s-button
                      type="button"
                      tone="critical"
                      onClick={() => {
                        if (
                          !confirm(
                            `Delete subject ${row.flowKey}? Update Flow routing for this key.`,
                          )
                        ) {
                          return;
                        }
                        fetcher.submit(
                          { intent: "delete", id: row.id },
                          { method: "POST" },
                        );
                      }}
                    >
                      Delete
                    </s-button>
                  </s-stack>
                </s-stack>
              </fetcher.Form>
            </s-box>
          ))}
        </s-stack>
      </s-section>

      <s-section heading="Add subject">
        <Form method="post">
          <input type="hidden" name="intent" value="create" />
          <s-stack direction="block" gap="base">
            <s-text-field
              label="New subject line"
              name="subjectLine"
              required
            />
            <s-button type="submit" variant="primary">
              Add subject
            </s-button>
          </s-stack>
        </Form>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
