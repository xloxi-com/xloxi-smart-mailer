# Email subject rotation — Shopify Flow setup

## Why Flow routing (not Liquid subjects)

Shopify Messaging **does not** support arbitrary Liquid or customer metafields in the
**subject line**. Subjects only allow limited personalization (first name, last name,
email, city, state/province, country — max two values).

Therefore XLOXI:

1. Selects a subject per subscriber (no repeats until the enabled set is exhausted).
2. Writes customer metafield `xloxi.subject_id` = Flow key (`01`…`20`).
3. Adds `xloxi-ready`.
4. **Shopify Flow** branches on `xloxi.subject_id` and runs **exactly one**
   “Send marketing email” action — each Messaging campaign has a **static** subject
   matching the XLOXI Email Subjects page.

## Metafield

| Namespace | Key | Type | Example |
| --- | --- | --- | --- |
| `xloxi` | `subject_id` | Single line text | `07` |

Create via **Shopify Flow Integration → Test integration (metafields)** in the app.

## Workflow B — replace the single Messaging step

Keep your existing Workflow B trigger (`xloxi-ready` added + subscribed).

**Remove** the single unconditional “Send marketing email” action.

**Add** a condition tree so **only one** Messaging action can run:

### Pattern (recommended)

After conditions (ready tag + SUBSCRIBED):

1. **Condition:** Customer metafield `xloxi.subject_id` **is equal to** `01`  
   - **Then:** Shopify Messaging → Send marketing email → campaign **XLOXI Subject 01**  
     (subject line = exact text for key `01` on the Email Subjects page)  
   - **Otherwise:** continue
2. **Condition:** `xloxi.subject_id` **is equal to** `02`  
   - **Then:** Send campaign **XLOXI Subject 02**  
   - **Otherwise:** continue  
3. Repeat for keys `03` … `20` (or every enabled key on the Email Subjects page).
4. **Final Otherwise (fallback):** Send campaign **XLOXI Subject 01** (or a safe default)  
   so a missing/unknown key still sends **exactly one** email.
5. **After the condition tree (shared path):**  
   - Update metafield `xloxi.processed_batch_id` = `xloxi.pending_batch_id`  
   - Remove tag `xloxi-ready` **only** (do **not** remove `xloxi-pick:*` tags — Messaging
     Liquid needs them while rendering; XLOXI replaces picks on the next batch)

> Critical: do **not** place multiple Send marketing email actions on the same
> unconditional path. Use mutually exclusive Then branches so one batch = one email.

> Critical: every subject campaign (01–20) must use the **same** Custom Liquid from
> App → Shopify Messaging. If Subject 01 shows “No products selected” while 02 works,
> re-paste the shared Liquid into campaign 01.

### Messaging campaigns to create

For each enabled subject on **App → Email Subjects**:

| Campaign name | Static subject line | Flow condition |
| --- | --- | --- |
| XLOXI Subject 01 | *(copy from app key 01)* | `xloxi.subject_id` = `01` |
| XLOXI Subject 02 | *(copy from app key 02)* | `xloxi.subject_id` = `02` |
| … | … | … |
| XLOXI Subject 20 | *(copy from app key 20)* | `xloxi.subject_id` = `20` |

Body/HTML: reuse your existing Custom Liquid product template for every campaign
(product tags/metafields unchanged). Only the **subject** differs.

### When you edit a subject in the app

- Editing the **text** for key `07` → update Messaging campaign **XLOXI Subject 07** subject to match.
- **Disable** a subject in the app → XLOXI stops selecting it; you can leave the Flow branch.
- **Add** a subject → note its new `flowKey`, create a Messaging campaign, add a Flow branch.
- **Delete** a subject → remove or repoint that Flow branch.

## Acknowledgement

Subject history is recorded when Flow writes `processed_batch_id` (same as today).
Until acknowledgement, the subject is reserved on the pending/ready batch only.

## Safety

- Product selection, Mon/Thu schedule, consent, and duplicate product rules are unchanged.
- Test with **one** subscriber (Random Selection → Prepare) before enabling bulk Workflow A.
