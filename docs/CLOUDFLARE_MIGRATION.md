# Cloudflare Workers migration (Free Plan)

Baseline: `2f31ebe` · Branch: `cloudflare-migration` · Verified commit: `c119be5`  
Production DB: existing Supabase Postgres (never reset) — `db.nkiiwiqqfbxjghjycyza.supabase.co`  
Production Worker: `https://xloxi-smart-mailer.nirojannirojan68.workers.dev`  
Rollback host: `https://xloxi-smart-mailer-one.vercel.app` (project **Paused**)

## Architecture

| Concern | Vercel (rollback only) | Cloudflare production |
| --- | --- | --- |
| HTTP / SSR | Node `react-router-serve` | Workers + CF Vite plugin |
| DB | Prisma + `DATABASE_URL` pooler | Prisma 6 + `@prisma/adapter-pg` + **Hyperdrive** |
| Scheduler | Vercel Cron → `/api/jobs/scheduler` | Cron Mon/Thu 14:00 UTC → **Queues** |
| Background | `@vercel/functions` `waitUntil` | Queue consumer + `waitUntil` dispose |
| Email | Legacy ESP disabled | Legacy ESP disabled (`EMAIL_SENDING_ENABLED=false`) |

## Dual-scheduler lock (verified)

1. Worker secret `SCHEDULER_ENABLED` ≠ `true` → Cron/Queue no-op (`/health` shows `schedulerEnabled:false`).
2. `vercel.json` → `"crons": []` on `c119be5`.
3. Vercel project `xloxi-smart-mailer` status **Paused** (`DEPLOYMENT_PAUSED`).
4. HTTP `/api/jobs/scheduler` on CF refuses ticks unless `SCHEDULER_ENABLED=true` (or explicit force header for recovery).

**Cutover order:** keep Vercel paused / crons empty **first**, then set Worker `SCHEDULER_ENABLED=true`.

## Required secrets (Wrangler — never commit)

```bash
npx wrangler secret put SHOPIFY_API_KEY
npx wrangler secret put SHOPIFY_API_SECRET
npx wrangler secret put SHOPIFY_APP_URL   # https://xloxi-smart-mailer.nirojannirojan68.workers.dev
npx wrangler secret put SCOPES
npx wrangler secret put JOBS_SHARED_SECRET
npx wrangler secret put UNSUBSCRIBE_SIGNING_SECRET
npx wrangler secret put SCHEDULER_ENABLED   # production gate: false until merchant approval
```

`DATABASE_URL` for the Worker comes from the **Hyperdrive** binding (origin = existing Supabase). Do not put DB passwords in git.

Plain vars in `wrangler.jsonc`: `EMAIL_SENDING_ENABLED=false`, `EMAIL_PROVIDER=dry_run`, `EMAIL_PROVIDER_APPROVED=false`, `SCHEDULER_PLATFORM=cloudflare`.

## Shopify URLs (active version)

Active app version: **`cloudflare-workers-prod`**

| Setting | Value |
| --- | --- |
| Application URL | `https://xloxi-smart-mailer.nirojannirojan68.workers.dev` |
| OAuth redirect | `https://xloxi-smart-mailer.nirojannirojan68.workers.dev/auth/callback` |
| Webhooks | Relative URIs in `shopify.app.toml` → resolve on Worker host (products/customers/inventory/compliance) |

## Queues / Free Plan

| Resource | Free limit | App strategy |
| --- | --- | --- |
| CPU / invocation | 10 ms (I/O excluded) | Queue ticks ≤100 tags; soft-cap delay; SSR Admin already verified |
| Queues | 10k ops/day | ~2 ops/page; 10k subscribers ≈ 200 ops/wave |
| Retries | Consumer `max_retries: 5` + app re-enqueue backoff (≤8 attempts) → DLQ |
| Cron | Included | `0 14 * * MON,THU` (Monday and Thursday 14:00 UTC). Numeric `1,4` is Sunday and Wednesday on Cloudflare (1=Sunday … 7=Saturday) and must not be used. JS `getUTCDay()` 1=Monday, 4=Thursday stays in `SCHEDULE_WEEKDAYS_UTC`. |
| Hyperdrive | Included | Binding `34d11ff9…` → existing Supabase |
| Audience | No fixed cap | Cursor pages of 100 until due set exhausted; incomplete runs resume off Mon/Thu |

Queues present: `xloxi-smart-mailer-scheduler` (producer+consumer), `xloxi-smart-mailer-scheduler-dlq`.

## Activation readiness (c119be5) — checklist

| Check | Result |
| --- | --- |
| Worker `/health` | `platform=cloudflare`, `schedulerEnabled=false`, `emailSendingEnabled=false` |
| `/health/ready` | Hyperdrive + Prisma OK |
| `/health/session` | Session storage OK |
| Embedded Admin | Dashboard + Products load (live counts) |
| Vercel dual-run | Paused + empty crons |
| Shopify version | `cloudflare-workers-prod` ★ active |
| 4 products / subscriber | `productsPerEmail=4`; recent jobs `ACCEPTED` + `ACKNOWLEDGED` with positions `0..3` |
| History preserved | Product history + subscribers intact (no DB reset) |
| Bulk ESP | **Off** — Messaging/Flow only |

### Exact steps to enable `SCHEDULER_ENABLED=true`

Do **not** run these until merchant approves automation. Keep `EMAIL_SENDING_ENABLED=false`.

1. Confirm Vercel still **Paused** and `vercel.json` has `"crons": []`.
2. Confirm `/health` shows `emailSendingEnabled:false` and Shopify Messaging/Flow workflows are live.
3. From repo root (production Worker):

```bash
npx wrangler secret put SCHEDULER_ENABLED
# when prompted, enter exactly:
true
```

4. Verify:

```bash
curl -sS https://xloxi-smart-mailer.nirojannirojan68.workers.dev/health
# expect: "schedulerEnabled":true,"emailSendingEnabled":false
```

5. Optional dry tick (auth with jobs secret; does **not** send ESP mail):

```bash
curl -sS -H "Authorization: Bearer $JOBS_SHARED_SECRET" \
  -H "x-xloxi-scheduler-force: 1" \
  "https://xloxi-smart-mailer.nirojannirojan68.workers.dev/api/jobs/scheduler"
```

6. Monitor the next **Monday or Thursday 14:00 UTC** trigger (`0 14 * * MON,THU`) in Cloudflare → Workers → `xloxi-smart-mailer` → Triggers / Logs / Queues (lag, retries, DLQ). A numeric `1,4` trigger fires Sunday and Wednesday and must be replaced before relying on it.
7. To disable again immediately:

```bash
npx wrangler secret put SCHEDULER_ENABLED
# enter:
false
```

## Rollback

1. `npx wrangler secret put SCHEDULER_ENABLED` → `false`.
2. Unpause Vercel only if needed; restore Shopify URLs to `https://xloxi-smart-mailer-one.vercel.app`.
3. Do **not** run DB migrations that drop data.

## Read-only probe scripts

```bash
# Uses DIRECT_URL from .env — never prints secrets
npx tsx scripts/activation-readiness-check.mts
npx tsx scripts/shop-settings-check.mts
```

## Workers Builds (Git → Cloudflare)

**Must use production account** `a6b4c2aee2d5d9a43154d2e2b2930a09` (`nirojannirojan68@gmail.com`).  
Do **not** connect Git under Lumix514 (`f384ce5d…`) — that is a shadow Worker (`*.lumix514.workers.dev`) and deploy fails with `account_id` mismatch.

Dashboard path: Workers → `xloxi-smart-mailer` → Settings → Builds

| Setting | Required value |
| --- | --- |
| Git repository | `xloxi-com/xloxi-smart-mailer` |
| Git branch | `main` |
| Root directory | `/` |
| Node.js version | `22` (or `.node-version` → `22.15.0`) |
| Install command | `npm ci` (default) |
| Build command | `npm run build` |
| Deploy command | `npx wrangler deploy --config ./build/server/wrangler.json` |
| Preview command | `npx wrangler versions upload --config ./build/server/wrangler.json` |

**Why deploy `--config`:** Vite writes `build/server/wrangler.json`. Bare `npx wrangler deploy` fails in Workers Builds when user-config and `.wrangler/deploy/config.json` resolve under different base paths.

**Fallback auto-deploy:** GitHub Action `.github/workflows/deploy-cloudflare.yml` on `main` (secret `CLOUDFLARE_API_TOKEN`).

Local / CLI (Free Plan) — must be logged in as **`nirojannirojan68@gmail.com`** (account `a6b4c2aee2d5d9a43154d2e2b2930a09`):

```bash
npm run deploy:cf
# same as: npm run build && wrangler deploy --config ./build/server/wrangler.json
```

Preserve runtime secrets (`SCHEDULER_ENABLED=true`, Shopify secrets, jobs secret). Plain vars stay `EMAIL_SENDING_ENABLED=false`.

## Missed Monday 2026-11-30 (do not send until approved)

The old cron `0 14 * * 1,4` did not run on Monday 2026-11-30 (Cloudflare `1` is Sunday). Revalidate and prepare a recovery plan (read-only):

```bash
npx tsx --env-file=.env scripts/prepare-nov30-recovery.mts
# optional earlier preview:
npx tsx --env-file=.env scripts/preview-missed-schedule.mts
```

Scripts do not print email addresses and do not write tags, jobs, product history, or subject cycles. `prepare-nov30-recovery.mts` writes `tmp-nov30-recovery-plan.json` (gitignored locally if present).

Recovery, after explicit merchant approval only:

- Keep `EMAIL_SENDING_ENABLED=false`. Messaging stays on Workflow B. Leave Workflow A off so the app scheduler is the only tagger.
- Audience = `stillEligibleNow` from the plan only.
- Idempotency key is campaign-slot scoped (`flow-request:{subscriberId}:campaign:{slot}` / Flow `flow:{id}:campaign:{slot}:…`).
- Recovered customers must remain due for the next Mon/Thu 14:00 UTC campaign (do **not** stamp `nextEmailAt` to skip Thursday 2026-12-03).
- Do not reset `currentCycleNumber`, `subjectCycleNumber`, `ProductHistory`, or `SubjectHistory`.
- Do not execute from a deploy. Wait for merchant approval.
- Alignment (read/write schedules only, no sends): `npx tsx --env-file=.env scripts/align-dec3-campaign-next-email-at.mts`

## Prisma / Hyperdrive on Workers

Each `fetch` / `scheduled` / `queue` invocation uses AsyncLocalStorage request-scoped Prisma (`max:1`, `connectionTimeoutMillis:4000`). Background webhook work is tracked and settled before the request pool disconnects via `waitUntil`. Do not reintroduce a module-level Prisma Pool on Cloudflare.
