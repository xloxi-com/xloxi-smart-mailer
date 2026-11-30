import path from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import { reactRouter } from "@react-router/dev/vite";
import { defineConfig, type UserConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

/** Docker / Node / Vercel image builds set CF_BUILD=0 to skip the Workers plugin. */
const useCloudflareBuild = process.env.CF_BUILD !== "0";

// Related: https://github.com/remix-run/remix/issues/2835#issuecomment-1144102176
// Replace the HOST env var with SHOPIFY_APP_URL so that it doesn't break the Vite server.
if (
  process.env.HOST &&
  (!process.env.SHOPIFY_APP_URL ||
    process.env.SHOPIFY_APP_URL === process.env.HOST)
) {
  process.env.SHOPIFY_APP_URL = process.env.HOST;
  delete process.env.HOST;
}

const host = new URL(process.env.SHOPIFY_APP_URL || "http://localhost")
  .hostname;

let hmrConfig;
if (host === "localhost") {
  hmrConfig = {
    protocol: "ws",
    host: "localhost",
    port: 64999,
    clientPort: 64999,
  };
} else {
  hmrConfig = {
    protocol: "wss",
    host: host,
    port: parseInt(process.env.FRONTEND_PORT!) || 8002,
    clientPort: 443,
  };
}

export default defineConfig({
  // Worker builds must use Prisma wasm; Node/tsx scripts use the library engine.
  define: {
    __PRISMA_WASM__: JSON.stringify(useCloudflareBuild ? "true" : "false"),
  },
  server: {
    // Shopify CLI rotates Cloudflare tunnel hostnames; allow the configured
    // app host plus any *.trycloudflare.com tunnel (Vite leading-dot rule).
    allowedHosts: [host, ".trycloudflare.com"],
    cors: {
      preflightContinue: true,
    },
    port: Number(process.env.PORT || 3000),
    hmr: hmrConfig,
    fs: {
      allow: ["app", "node_modules", "workers"],
    },
  },
  plugins: [
    ...(useCloudflareBuild
      ? [cloudflare({ viteEnvironment: { name: "ssr" } })]
      : []),
    reactRouter(),
    tsconfigPaths(),
  ],
  resolve: {
    // Runtime: ESM shim over wasm CJS client. Types: tsconfig paths → generated/.
    // pg-native is an optional peer of `pg` and is unavailable on Workers.
    alias: {
      "@prisma/client": path.resolve(
        __dirname,
        "app/lib/prisma-client-shim.server.ts",
      ),
      "pg-native": path.resolve(__dirname, "app/lib/empty-module.ts"),
    },
  },
  assetsInclude: ["**/*.wasm"],
  build: {
    assetsInlineLimit: 0,
    commonjsOptions: {
      transformMixedEsModules: true,
      include: [/app\/generated\/prisma/, /node_modules/],
    },
  },
  optimizeDeps: {
    include: ["@shopify/app-bridge-react"],
  },
  // Cloudflare Vite plugin forbids resolve.external in the Worker SSR env.
  // Prisma / pg are bundled into the Worker with nodejs_compat.
}) satisfies UserConfig;
