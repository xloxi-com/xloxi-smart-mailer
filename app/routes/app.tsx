import type {
  HeadersFunction,
  LoaderFunctionArgs,
  ShouldRevalidateFunctionArgs,
} from "react-router";
import { Outlet, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";

import { requireAdminAuth } from "../shopify/auth.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { shop } = await requireAdminAuth(request);

  return {
    apiKey: process.env.SHOPIFY_API_KEY || "",
    shop,
  };
};

/**
 * Selection fetcher actions must not revalidate this parent loader — parallel
 * authenticate.admin + Prisma Session reads contend with the action on the
 * Workers pool (max:1) and crash the iframe with a blank Application Error.
 */
export function shouldRevalidate({
  formMethod,
  formData,
  formAction,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (formMethod && formMethod !== "GET") {
    const actionPath =
      typeof formAction === "string"
        ? formAction
        : formAction != null
          ? String(formAction)
          : "";
    const onSelection =
      actionPath.includes("/app/selection") ||
      actionPath.endsWith("/selection");
    const intent = String(formData?.get("intent") ?? "");
    if (onSelection && (intent === "preview" || intent === "prepare")) {
      return false;
    }
  }
  return defaultShouldRevalidate;
}

export default function App() {
  const { apiKey } = useLoaderData<typeof loader>();

  return (
    <AppProvider apiKey={apiKey}>
      <s-app-nav>
        <s-link href="/app">Dashboard</s-link>
        <s-link href="/app/upcoming-campaign">Upcoming Campaign</s-link>
        <s-link href="/app/campaign-report">Campaign Report</s-link>
        <s-link href="/app/products">Products</s-link>
        <s-link href="/app/subscribers">Subscribers</s-link>
        <s-link href="/app/selection">Random Selection</s-link>
        <s-link href="/app/automation">Automation</s-link>
        <s-link href="/app/flow">Shopify Flow Integration</s-link>
        <s-link href="/app/messaging">Shopify Messaging</s-link>
        <s-link href="/app/subjects">Email Subjects</s-link>
        <s-link href="/app/selection-history">Selection History</s-link>
        <s-link href="/app/settings">Settings</s-link>
      </s-app-nav>
      <Outlet />
    </AppProvider>
  );
}

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
