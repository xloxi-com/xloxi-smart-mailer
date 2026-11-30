process.env.EMAIL_SENDING_ENABLED = "false";
process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION = "1";

const { resetPrismaClient } = await import("../app/db.server");
const { getOfflineAdmin } = await import("../app/shopify/offline-admin.server");
const { adminGraphql } = await import("../app/shopify/admin-graphql.server");

const SHOP = "days-and-nights-3366.myshopify.com";
const GID = "gid://shopify/Customer/7988309098795";
const { admin } = await getOfflineAdmin(SHOP);

const attempts: Array<{ name: string; ok: boolean; detail: unknown }> = [];

for (const [name, query] of [
  [
    "events",
    `#graphql
      query ProbeEvents($id: ID!) {
        customer(id: $id) {
          id
          events(first: 10) {
            nodes { __typename message createdAt }
          }
        }
      }`,
  ],
  [
    "marketingActivities",
    `#graphql
      query ProbeMarketing {
        marketingActivities(first: 5) {
          nodes { id title status createdAt }
        }
      }`,
  ],
] as const) {
  try {
    const res = await adminGraphql(admin, query, {
      shop: SHOP,
      variables: name === "events" ? { id: GID } : {},
    });
    attempts.push({ name, ok: true, detail: res.data });
  } catch (error) {
    attempts.push({
      name,
      ok: false,
      detail: error instanceof Error ? error.message.slice(0, 240) : "error",
    });
  }
}

console.log(JSON.stringify(attempts, null, 2));
resetPrismaClient();
