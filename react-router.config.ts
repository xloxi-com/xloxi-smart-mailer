import type { Config } from "@react-router/dev/config";

/** Required for @cloudflare/vite-plugin; disable for Docker/Node (CF_BUILD=0). */
const useCloudflareBuild = process.env.CF_BUILD !== "0";

export default {
  ssr: true,
  future: {
    v8_viteEnvironmentApi: useCloudflareBuild,
  },
} satisfies Config;
