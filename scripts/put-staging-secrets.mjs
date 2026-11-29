/**
 * Push staging secrets from local .env via wrangler (never prints values).
 * SCHEDULER_ENABLED is forced to false for staging.
 */
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

function readEnvValue(name) {
  for (const file of [".env.local", ".env"]) {
    try {
      const raw = readFileSync(file, "utf8");
      const m = raw.match(new RegExp(`^${name}=(.+)$`, "m"));
      if (m) return m[1].trim().replace(/^["']|["']$/g, "");
    } catch {
      // missing file
    }
  }
  return undefined;
}

const secrets = [
  "SHOPIFY_API_KEY",
  "SHOPIFY_API_SECRET",
  "SCOPES",
  "JOBS_SHARED_SECRET",
  "UNSUBSCRIBE_SIGNING_SECRET",
  "SHOP_CUSTOM_DOMAIN",
  "CRON_SECRET",
];

// Staging Worker URL placeholder — update after first deploy if needed.
const appUrl =
  process.env.STAGING_SHOPIFY_APP_URL ||
  readEnvValue("SHOPIFY_APP_URL") ||
  "";

const forced = {
  SCHEDULER_ENABLED: "false",
  EMAIL_SENDING_ENABLED: "false",
  EMAIL_PROVIDER: "dry_run",
  EMAIL_PROVIDER_APPROVED: "false",
  ...(appUrl ? { SHOPIFY_APP_URL: appUrl } : {}),
};

let failed = 0;
for (const [name, value] of Object.entries(forced)) {
  if (!value) continue;
  const r = spawnSync("npx", ["wrangler", "secret", "put", name], {
    input: value,
    encoding: "utf8",
    shell: true,
  });
  if (r.status !== 0) {
    console.error(`FAIL ${name}`);
    failed += 1;
  } else {
    console.log(`OK ${name}`);
  }
}

for (const name of secrets) {
  const value = readEnvValue(name);
  if (!value) {
    console.log(`SKIP ${name} (unset)`);
    continue;
  }
  const r = spawnSync("npx", ["wrangler", "secret", "put", name], {
    input: value,
    encoding: "utf8",
    shell: true,
  });
  if (r.status !== 0) {
    console.error(`FAIL ${name}`);
    failed += 1;
  } else {
    console.log(`OK ${name}`);
  }
}

process.exit(failed ? 1 : 0);
