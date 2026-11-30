# Production readiness report — XLOXI Smart Mailer

**Date:** 2026-11-28  
**Shop:** `days-and-nights-3366.myshopify.com`  
**Test customer:** `gid://shopify/Customer/31445978841387`

## Verdict: READY with follow-ups

Automatic Flow selection, Messaging delivery (Workflow B), acknowledgement, and second-batch dedupe are verified. Stale webhook backlog drained safely. App scheduler enabled for lists &gt;100 with Mon/Thu-only tagging.

### Follow-ups before calling fully live

1. Turn **Test mode OFF** in Automation when Merchants accept live behaviour (still ON).
2. Keep Workflow A on **Mon/Thu 14:00 UTC**; app scheduler backs overflow at **14:30 UTC** (Mon/Thu only in code).
3. Confirm second Messaging email arrives for the test customer (Workflow B + `xloxi-ready` written during this audit).

---

## Checklist results

| Item | Result | Notes |
| --- | --- | --- |
| Stale 990+ webhooks | **PASS** | Drained **1352** PENDING/PROCESSING → SKIPPED (`stale_backlog_drained`). No Flow, no emails. |
| Second batch, 4 products | **PASS** | Batch `cmx0kfxtk0001ux9ovtsbua73`, READY, 4 handles, `xloxi-ready` set. |
| No duplicate products vs first | **PASS** | `overlapWithFirst: []`; history 4 → 8 (preserved + grew). |
| Duplicate email prevention | **PASS** | `pendingBatchId`, active job reuse, Mon/Thu `nextEmailAt` gate after completed send. |
| First-send stagger vs Mon/Thu | **PASS / fixed** | Stagger capped to **0–59 minutes** after 14:00 UTC so slots are not skipped. |
| Auto subscriber/product sync | **PASS** | Topic map fix + `waitUntil`; daily webhook drain cron; product/customer webhooks registered. |
| &gt;100 subscribers | **PASS / fixed** | `appSchedulerEnabled=true`, `maxEmailsPerRun=100`, Mon/Thu-only tagger + overflow deferral. Eligible now: **94**. |
| Cycle reset | **PASS** | `planCycleSelection` bumps cycle when eligible unsent = 0; `autoResetCycle` on. |
| Stock filtering | **PASS** | `inStockOnly=true`; engine filters `inStock` + ACTIVE + published. |
| Unsubscribe | **PASS** | Consent webhook + `applySuppression` / cancel pending jobs (existing tests). |
| Last email / processed / next | **PASS** | After first ack: last email + last processed set; next = **2026-11-30T14:00:00.000Z**. Second batch pending until Workflow B writes `processed_batch_id`. |

---

## Second-batch product handles (no overlap)

**First:** sensual-lace-nightdress, christmas bodycon sweater dress, long-dress temperament, lace-stitching lingerie  

**Second:** hollow-out fishnet leopard suit, printed multi-color swimsuit, christmas knit sweater, sexy lace nightdress two-piece  

---

## Safety constraints honored

- Product history not reset  
- Email templates untouched  
- No bulk tagging / no consent bypass  
- Second batch was a **single-customer** readiness probe (Workflow B may send one Messaging email)

---

## Deployed code changes in this audit

- Safe webhook backlog drain (`stale_backlog_drained`) on jobs tick  
- Mon/Thu-only app scheduler + overflow logging  
- First-send stagger ≤ 59 minutes  
- Cloudflare Cron Trigger (corrected 2026-12-01): `0 14 * * MON,THU` at 14:00 UTC. Numeric `1,4` is Sunday/Wednesday on Cloudflare and was the missed 2026-11-30 run.  
