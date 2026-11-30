/** Diagnostics without printing email/PII. */
process.env.EMAIL_SENDING_ENABLED = "false";
process.env.SHOPIFY_APP_SKIP_ENV_VALIDATION = "1";

const { default: prisma, resetPrismaClient } = await import("../app/db.server");
const { getOfflineAdmin } = await import("../app/shopify/offline-admin.server");
const { adminGraphql } = await import("../app/shopify/admin-graphql.server");

const SHOP = "days-and-nights-3366.myshopify.com";
const GID = "gid://shopify/Customer/7988309098795";

const { admin } = await getOfflineAdmin(SHOP);
const { data } = await adminGraphql<{
  customer: {
    id: string;
    email: string | null;
    verifiedEmail: boolean;
    state: string;
    emailMarketingConsent: { marketingState: string } | null;
    smsMarketingConsent: { marketingState: string } | null;
  } | null;
}>(
  admin,
  `#graphql
    query DiagnoseCustomer($id: ID!) {
      customer(id: $id) {
        id
        email
        verifiedEmail
        state
        emailMarketingConsent { marketingState }
        smsMarketingConsent { marketingState }
      }
    }`,
  { shop: SHOP, variables: { id: GID } },
);

const email = data.customer?.email ?? "";
const at = email.indexOf("@");
const domain = at >= 0 ? email.slice(at + 1).toLowerCase() : null;
const localLen = at >= 0 ? at : 0;

const readyJobs = await prisma.emailJob.count({
  where: { flowStatus: "READY" },
});
const readyOlder = await prisma.emailJob.count({
  where: {
    flowStatus: "READY",
    flowReadyAt: { lt: new Date(Date.now() - 30 * 60 * 1000) },
  },
});

console.log(
  JSON.stringify(
    {
      customerId: data.customer?.id,
      state: data.customer?.state,
      verifiedEmail: data.customer?.verifiedEmail,
      marketingState: data.customer?.emailMarketingConsent?.marketingState,
      hasEmail: Boolean(email),
      emailLocalLength: localLen,
      emailDomain: domain,
      emailLooksValid: Boolean(domain && localLen > 0 && domain.includes(".")),
      readyJobsTotal: readyJobs,
      readyOlderThan30m: readyOlder,
    },
    null,
    2,
  ),
);

resetPrismaClient();
