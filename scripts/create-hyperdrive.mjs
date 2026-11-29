/**
 * One-shot Hyperdrive create from local .env (never prints passwords).
 * Usage: node scripts/create-hyperdrive.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

function readEnvValue(name) {
  const raw = readFileSync(".env", "utf8");
  const re = new RegExp(`^${name}=(.+)$`, "m");
  const m = raw.match(re);
  if (!m) return undefined;
  return m[1].trim().replace(/^["']|["']$/g, "");
}

const connectionString =
  readEnvValue("DIRECT_URL") || readEnvValue("DATABASE_URL");
if (!connectionString) {
  console.error("Missing DIRECT_URL / DATABASE_URL in .env");
  process.exit(1);
}

const result = spawnSync(
  "npx",
  [
    "wrangler",
    "hyperdrive",
    "create",
    "xloxi-smart-mailer-db",
    `--connection-string=${connectionString}`,
  ],
  { encoding: "utf8", shell: true },
);

const combined = `${result.stdout || ""}\n${result.stderr || ""}`;
const redacted = combined.replace(
  /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@/gi,
  "postgres://***:***@",
);
console.log(redacted);

const idMatch =
  combined.match(/"id"\s*:\s*"([a-f0-9]{32})"/i) ||
  combined.match(/\bid\s*[:=]\s*([a-f0-9]{32})/i) ||
  combined.match(/([a-f0-9]{32})/);

if (!idMatch) {
  console.error("Could not parse Hyperdrive id");
  process.exit(result.status || 1);
}

writeFileSync(".hyperdrive-id.tmp", idMatch[1], "utf8");
console.log("HYPERDRIVE_ID_SAVED");
process.exit(result.status ?? 0);
