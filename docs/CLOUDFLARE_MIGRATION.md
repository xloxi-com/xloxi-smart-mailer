# Cloudflare Workers migration (Free Plan)

Baseline: `2f31ebe` · Branch: `cloudflare-migration`  
Production DB: existing Supabase Postgres (never reset)  
Production Worker: `https://xloxi-smart-mailer.nirojannirojan68.workers.dev`  
Rollback host: `https://xloxi-smart-mailer-one.vercel.app`

## Architecture

| Concern | Vercel (live until cutover) | Cloudflare staging |
| --- | --- | --- |
| HTTP / SSR | Node `react-router-serve` | Workers + CF Vite plugin |
| DB | Prisma + `DATABASE_URL` pooler | Prisma 6 + `@prisma/adapter-pg` + **Hyperdrive** |
| Scheduler | Vercel Cron → `/api/jobs/scheduler` + HTTP self-chain | Cron Mon/Thu 14:00 UTC → **Queues** |
| Background | `@vercel/functions` `waitUntil` | `ExecutionContext.waitUntil` |
| Email | Legacy ESP disabled | Legacy ESP disabled (`EMAIL_SENDING_ENABLED=false`) |

## Required secrets (Wrangler — never commit)

```bash
npx wrangler secret put SHOPIFY_API_KEY
npx wrangler secret put SHOPIFY_API_SECRET
npx wrangler secret put SHOPIFY_APP_URL
npx wrangler secret put SCOPES
npx wrangler secret put JOBS_SHARED_SECRET
npx wrangler secret put UNSUBSCRIBE_SIGNING_SECRET
npx wrangler secret put SCHEDULER_ENABLED   # staging: false
# Optional:
npx wrangler secret put SHOP_CUSTOM_DOMAIN
npx wrangler secret put CRON_SECRET
```

`DATABASE_URL` for the Worker comes from the **Hyperdrive** binding (origin = existing Supabase direct/session URL). Do not put DB passwords in git.

Plain vars in `wrangler.jsonc`: `EMAIL_SENDING_ENABLED=false`, `SCHEDULER_PLATFORM=cloudflare`.

## Dual-scheduler lock

1. Staging Worker: `SCHEDULER_ENABLED=false` (Cron/Queue no-op).
2. Vercel Cron stays active until cutover.
3. Cutover: disable Vercel crons **first**, then set Worker `SCHEDULER_ENABLED=true`.

## Staging deploy

```bash
npx wrangler queues create xloxi-smart-mailer-scheduler-staging
npx wrangler queues create xloxi-smart-mailer-scheduler-dlq-staging
npx wrangler hyperdrive create xloxi-smart-mailer-db --connection-string="$DIRECT_URL"
# Patch wrangler.jsonc hyperdrive.id, then:
npm run deploy:cf:staging
```

Verify:

```bash
curl -sS https://xloxi-smart-mailer-staging.<subdomain>.workers.dev/health
curl -sS https://xloxi-smart-mailer-staging.<subdomain>.workers.dev/health/ready
```

## Production cutover (merchant approval required)

1. Confirm staging `/health` + `/health/ready` + embedded auth smoke test.
2. Deploy production Worker name `xloxi-smart-mailer` (copy config; new queue names).
3. **Disable Vercel crons** (`vercel.json` empty crons or pause project cron) — prevent dual runs.
4. Set Cloudflare `SCHEDULER_ENABLED=true` and `SHOPIFY_APP_URL` to the Worker URL.
5. Update Shopify Partner app **Application URL**, OAuth redirect, and webhook endpoints to the Worker URL.
6. Re-install / re-auth shop if Shopify requires URL change acknowledgment.
7. Monitor first Mon/Thu 14:00 UTC queue lag; keep Messaging/Flow as delivery path.
8. Leave Vercel deployment intact for 48h as rollback.

## Rollback

1. Set Cloudflare `SCHEDULER_ENABLED=false`.
2. Restore Vercel crons / ensure Vercel project is serving.
3. Point Shopify app URLs back to `https://xloxi-smart-mailer-one.vercel.app`.
4. Do **not** run DB migrations that drop data.

## Free Plan limits (design assumptions)

| Resource | Free limit | App strategy |
| --- | --- | --- |
| CPU / invocation | 10 ms | Small queue ticks; I/O-bound tagging; SSR may need Paid |
| Queues | 10k ops/day | ~2 ops/page; 10k subscribers ≈ 200 ops/wave |
| Cron | Included | `0 14 * * 1,4` |
| Hyperdrive | Included | Binding to existing Supabase |

**Do not claim production success on Free until `/health/ready` and auth are verified on the deployed Worker.** SSR Shopify Admin pages often exceed 10 ms CPU — if staging shows CPU timeouts, Workers Paid ($5) is required for production SSR (still no paid Queues/Hyperdrive upgrade needed for this app’s scale).
