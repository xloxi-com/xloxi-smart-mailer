import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import { getPrismaClient } from "./db.server";
import { assertEnvReady, getShopifyAppEnv } from "./lib/env.server";
import { getWorkerRequestScope } from "./lib/execution-context.server";

type ShopifyApp = ReturnType<typeof shopifyApp>;

let shopifySingleton: ShopifyApp | null = null;

/** Clear after a hung/canceled Worker request so session storage gets a fresh Prisma client. */
export function resetShopifyApp(): void {
  const scope = getWorkerRequestScope();
  if (scope) {
    scope.shopifyApp = undefined;
  }
  shopifySingleton = null;
}

function createShopifyInstance(): ShopifyApp {
  const env =
    process.env.NODE_ENV === "production" &&
    process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION !== "1"
      ? assertEnvReady()
      : getShopifyAppEnv();

  /**
   * Custom distribution (Partner Dashboard) maps to AppDistribution.SingleMerchant.
   * Offline tokens required for scheduled jobs via unauthenticated.admin(shop).
   */
  return shopifyApp({
    apiKey: env.SHOPIFY_API_KEY,
    apiSecretKey: env.SHOPIFY_API_SECRET,
    apiVersion: ApiVersion.October26,
    scopes: env.SCOPES.split(",").map((s) => s.trim()).filter(Boolean),
    appUrl: env.SHOPIFY_APP_URL,
    authPathPrefix: "/auth",
    // Real PrismaClient (not Proxy) — bound to this invocation's Prisma store.
    sessionStorage: new PrismaSessionStorage(getPrismaClient()),
    distribution: AppDistribution.SingleMerchant,
    // Token refresh during authenticate.admin has hung Workers Free isolates
    // (cross-request promise cancellation). Keep offline sessions stable.
    future: {
      expiringOfflineAccessTokens: false,
    },
    ...(env.SHOP_CUSTOM_DOMAIN
      ? { customShopDomains: [env.SHOP_CUSTOM_DOMAIN] }
      : {}),
  });
}

/**
 * Lazy init — scoped per Worker request via AsyncLocalStorage so concurrent
 * requests on the same Cloudflare isolate never clobber a shared singleton or
 * touch another request's disposed PrismaClient.
 */
function getShopify(): ShopifyApp {
  const scope = getWorkerRequestScope();
  if (scope) {
    if (!scope.shopifyApp) {
      scope.shopifyApp = createShopifyInstance();
    }
    return scope.shopifyApp as ShopifyApp;
  }

  if (shopifySingleton) return shopifySingleton;
  shopifySingleton = createShopifyInstance();
  return shopifySingleton;
}

const shopify = new Proxy({} as ShopifyApp, {
  get(_target, prop, receiver) {
    const instance = getShopify();
    const value = Reflect.get(instance, prop, receiver);
    return typeof value === "function" ? value.bind(instance) : value;
  },
});

export default shopify;
export const apiVersion = ApiVersion.October26;
export const addDocumentResponseHeaders = ((...args: Parameters<ShopifyApp["addDocumentResponseHeaders"]>) =>
  getShopify().addDocumentResponseHeaders(...args)) as ShopifyApp["addDocumentResponseHeaders"];
export const authenticate = new Proxy({} as ShopifyApp["authenticate"], {
  get(_t, prop, receiver) {
    const auth = getShopify().authenticate;
    const value = Reflect.get(auth, prop, receiver);
    return typeof value === "function" ? value.bind(auth) : value;
  },
});
export const unauthenticated = new Proxy({} as ShopifyApp["unauthenticated"], {
  get(_t, prop, receiver) {
    const unauth = getShopify().unauthenticated;
    const value = Reflect.get(unauth, prop, receiver);
    return typeof value === "function" ? value.bind(unauth) : value;
  },
});
export const login = ((...args: Parameters<ShopifyApp["login"]>) =>
  getShopify().login(...args)) as ShopifyApp["login"];
export const registerWebhooks = ((...args: Parameters<ShopifyApp["registerWebhooks"]>) =>
  getShopify().registerWebhooks(...args)) as ShopifyApp["registerWebhooks"];
export const sessionStorage = new Proxy({} as ShopifyApp["sessionStorage"], {
  get(_t, prop, receiver) {
    const storage = getShopify().sessionStorage;
    const value = Reflect.get(storage as object, prop, receiver);
    return typeof value === "function"
      ? (value as (...a: unknown[]) => unknown).bind(storage)
      : value;
  },
});
