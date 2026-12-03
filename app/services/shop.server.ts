import type { AutomationSettings, Shop } from "@prisma/client";
import prisma from "../db.server";
import { normalizeShopDomain } from "../lib/shop-domain.server";

export type ShopWithSettings = Shop & {
  automationSettings: AutomationSettings | null;
};

const SHOP_ID_CACHE_TTL_MS = 60_000;
const shopIdCache = new Map<string, { id: string; expiresAt: number }>();

/**
 * Read-first shop ID lookup for high-volume webhook ingress.
 * Avoids taking an UPDATE row lock on `Shop` for every incoming webhook and
 * never clears `uninstalledAt` on post-uninstall webhook deliveries.
 */
export async function resolveShopIdFast(
  shopDomainInput: string,
): Promise<string> {
  const shopDomain = normalizeShopDomain(shopDomainInput);
  const now = Date.now();
  const cached = shopIdCache.get(shopDomain);
  if (cached && cached.expiresAt > now) {
    return cached.id;
  }

  const existing = await prisma.shop.findUnique({
    where: { shopDomain },
    select: { id: true },
  });
  if (existing) {
    shopIdCache.set(shopDomain, {
      id: existing.id,
      expiresAt: now + SHOP_ID_CACHE_TTL_MS,
    });
    return existing.id;
  }

  const created = await ensureShop(shopDomain);
  shopIdCache.set(shopDomain, {
    id: created.id,
    expiresAt: now + SHOP_ID_CACHE_TTL_MS,
  });
  return created.id;
}

export function clearShopIdCache(): void {
  shopIdCache.clear();
}

/**
 * Ensure a Shop + AutomationSettings row exists for an authenticated shop domain.
 */
export async function ensureShop(
  shopDomainInput: string,
  extras?: { name?: string | null; currencyCode?: string | null },
): Promise<ShopWithSettings> {
  const shopDomain = normalizeShopDomain(shopDomainInput);

  const shop = await prisma.shop.upsert({
    where: { shopDomain },
    create: {
      shopDomain,
      name: extras?.name ?? null,
      currencyCode: extras?.currencyCode ?? null,
      automationSettings: { create: {} },
    },
    update: {
      ...(extras?.name != null ? { name: extras.name } : {}),
      ...(extras?.currencyCode != null
        ? { currencyCode: extras.currencyCode }
        : {}),
      uninstalledAt: null,
    },
    include: { automationSettings: true },
  });

  if (!shop.automationSettings) {
    await prisma.automationSettings.create({ data: { shopId: shop.id } });
    return prisma.shop.findUniqueOrThrow({
      where: { id: shop.id },
      include: { automationSettings: true },
    });
  }

  return shop;
}

export async function getShopByDomain(
  shopDomainInput: string,
): Promise<ShopWithSettings | null> {
  const shopDomain = normalizeShopDomain(shopDomainInput);
  return prisma.shop.findUnique({
    where: { shopDomain },
    include: { automationSettings: true },
  });
}
