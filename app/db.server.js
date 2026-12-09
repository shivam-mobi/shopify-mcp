import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";

if (process.env.NODE_ENV !== "production") {
  if (!global.prismaGlobal) {
    global.prismaGlobal = new PrismaClient();
  }
}

const prisma = global.prismaGlobal ?? new PrismaClient();

export default prisma;

/**
 * Store a code verifier for PKCE authentication.
 * Upserts by state so retries replace the verifier that matches the latest auth URL.
 * @param {string} state - The state parameter used in OAuth flow
 * @param {string} verifier - The code verifier to store
 * @returns {Promise<Object>} - The saved code verifier object
 */
export async function storeCodeVerifier(state, verifier) {
  // Keep long enough for slow Shopify Customer Account logins / MFA.
  // Keep PKCE verifier long enough for Shopify login + MFA; short TTL caused
  // "code_verifier missing" when shoppers finished authorize after ~30 minutes.
  const expiresAt = new Date();
  expiresAt.setMinutes(expiresAt.getMinutes() + 120);

  try {
    return await prisma.codeVerifier.upsert({
      where: { state },
      create: {
        id: `cv_${randomUUID()}`,
        state,
        verifier,
        expiresAt
      },
      update: {
        verifier,
        expiresAt
      }
    });
  } catch (error) {
    console.error('Error storing code verifier:', error);
    throw error;
  }
}

/**
 * Read a code verifier by state without consuming it.
 * @param {string} state - The state parameter used in OAuth flow
 * @returns {Promise<Object|null>} - The code verifier object or null if not found
 */
export async function getCodeVerifier(state) {
  try {
    return await prisma.codeVerifier.findFirst({
      where: {
        state,
        expiresAt: {
          gt: new Date()
        }
      }
    });
  } catch (error) {
    console.error('Error retrieving code verifier:', error);
    return null;
  }
}

/**
 * Delete a code verifier after a successful token exchange.
 * @param {string} state - The state parameter used in OAuth flow
 */
export async function consumeCodeVerifier(state) {
  try {
    await prisma.codeVerifier.deleteMany({ where: { state } });
  } catch (error) {
    console.error('Error consuming code verifier:', error);
  }
}

/**
 * Store a customer access token in the database
 * @param {string} conversationId - The conversation ID to associate with the token
 * @param {string} accessToken - The access token to store
 * @param {Date} expiresAt - When the token expires
 * @returns {Promise<Object>} - The saved customer token
 */
export async function storeCustomerToken(conversationId, accessToken, expiresAt) {
  try {
    // Check if a token already exists for this conversation
    const existingToken = await prisma.customerToken.findFirst({
      where: { conversationId }
    });

    if (existingToken) {
      // Update existing token
      return await prisma.customerToken.update({
        where: { id: existingToken.id },
        data: {
          accessToken,
          expiresAt,
          updatedAt: new Date()
        }
      });
    }

    // Create a new token record
    return await prisma.customerToken.create({
      data: {
        id: `ct_${randomUUID()}`,
        conversationId,
        accessToken,
        expiresAt,
        createdAt: new Date(),
        updatedAt: new Date()
      }
    });
  } catch (error) {
    console.error('Error storing customer token:', error);
    throw error;
  }
}

/**
 * Get a customer access token by conversation ID
 * @param {string} conversationId - The conversation ID
 * @returns {Promise<Object|null>} - The customer token or null if not found/expired
 */
export async function getCustomerToken(conversationId) {
  try {
    const token = await prisma.customerToken.findFirst({
      where: {
        conversationId,
        expiresAt: {
          gt: new Date() // Only return non-expired tokens
        }
      }
    });

    return token;
  } catch (error) {
    console.error('Error retrieving customer token:', error);
    return null;
  }
}

/**
 * Delete customer access token(s) for a conversation.
 * Used when Customer MCP returns 401 so the next login can replace a bad token.
 * @param {string} conversationId
 * @returns {Promise<number>} number of deleted rows
 */
export async function deleteCustomerToken(conversationId) {
  try {
    const result = await prisma.customerToken.deleteMany({
      where: { conversationId }
    });
    return result.count;
  } catch (error) {
    console.error('Error deleting customer token:', error);
    return 0;
  }
}

/**
 * Create or update a conversation in the database
 * @param {string} conversationId - The conversation ID
 * @returns {Promise<Object>} - The created or updated conversation
 */
export async function createOrUpdateConversation(conversationId) {
  try {
    const existingConversation = await prisma.conversation.findUnique({
      where: { id: conversationId }
    });

    if (existingConversation) {
      return await prisma.conversation.update({
        where: { id: conversationId },
        data: {
          updatedAt: new Date()
        }
      });
    }

    return await prisma.conversation.create({
      data: {
        id: conversationId
      }
    });
  } catch (error) {
    console.error('Error creating/updating conversation:', error);
    throw error;
  }
}

/**
 * Save a message to the database
 * @param {string} conversationId - The conversation ID
 * @param {string} role - The message role (user or assistant)
 * @param {string} content - The message content
 * @returns {Promise<Object>} - The saved message
 */
export async function saveMessage(conversationId, role, content) {
  try {
    // Ensure the conversation exists
    await createOrUpdateConversation(conversationId);

    // Create the message
    return await prisma.message.create({
      data: {
        conversationId,
        role,
        content
      }
    });
  } catch (error) {
    console.error('Error saving message:', error);
    throw error;
  }
}

/**
 * Get conversation history
 * @param {string} conversationId - The conversation ID
 * @returns {Promise<Array>} - Array of messages in the conversation
 */
export async function getConversationHistory(conversationId) {
  try {
    const messages = await prisma.message.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'asc' }
    });

    return messages;
  } catch (error) {
    console.error('Error retrieving conversation history:', error);
    return [];
  }
}

/**
 * Stored Shopify catalog pagination cursor for this conversation (search_catalog).
 * @param {string} conversationId
 * @returns {Promise<string|null>}
 */
export async function getConversationCatalogPaginationCursor(conversationId) {
  if (!conversationId) return null;
  try {
    await createOrUpdateConversation(conversationId);
    const row = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { catalogPaginationCursor: true }
    });
    const cursor = row?.catalogPaginationCursor;
    return typeof cursor === "string" && cursor.trim() ? cursor.trim() : null;
  } catch (error) {
    console.error("Error reading catalog pagination cursor:", error);
    return null;
  }
}

/**
 * @param {string} conversationId
 * @param {string|null} cursor
 */
export async function setConversationCatalogPaginationCursor(conversationId, cursor) {
  if (!conversationId) return;
  try {
    await createOrUpdateConversation(conversationId);
    const value =
      typeof cursor === "string" && cursor.trim() ? cursor.trim() : null;
    await prisma.conversation.update({
      where: { id: conversationId },
      data: { catalogPaginationCursor: value }
    });
  } catch (error) {
    console.error("Error saving catalog pagination cursor:", error);
  }
}

/**
 * Get stored running LLM summary for this conversation.
 * @param {string} conversationId
 * @returns {Promise<string|null>}
 */
export async function getConversationSummary(conversationId) {
  const state = await getConversationMemoryState(conversationId);
  return state.summary;
}

/**
 * Running shopper memory plus the last message id already included in it.
 * @param {string} conversationId
 * @returns {Promise<{ summary: string|null, throughMessageId: string|null }>}
 */
export async function getConversationMemoryState(conversationId) {
  if (!conversationId) return { summary: null, throughMessageId: null };
  try {
    await createOrUpdateConversation(conversationId);
    const row = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { summary: true, summaryThroughMessageId: true }
    });
    const summary =
      typeof row?.summary === "string" && row.summary.trim() ? row.summary.trim() : null;
    const throughMessageId =
      typeof row?.summaryThroughMessageId === "string" && row.summaryThroughMessageId.trim()
        ? row.summaryThroughMessageId.trim()
        : null;
    return { summary, throughMessageId };
  } catch (error) {
    console.error("Error reading conversation summary:", error);
    return { summary: null, throughMessageId: null };
  }
}

/**
 * Save updated running LLM summary for this conversation.
 * @param {string} conversationId
 * @param {string|null} summary
 * @param {string|null} [throughMessageId] last Message.id folded into this summary
 */
export async function setConversationSummary(conversationId, summary, throughMessageId = null) {
  if (!conversationId) return;
  try {
    await createOrUpdateConversation(conversationId);
    const value =
      typeof summary === "string" && summary.trim() ? summary.trim() : null;
    const through =
      typeof throughMessageId === "string" && throughMessageId.trim()
        ? throughMessageId.trim()
        : null;
    await prisma.conversation.update({
      where: { id: conversationId },
      data: {
        summary: value,
        summaryThroughMessageId: value ? through : null
      }
    });
  } catch (error) {
    console.error("Error saving conversation summary:", error);
  }
}

/**
 * Resolve the shopper id used as ShopperCart.id (localStorage shopper id).
 * Never use conversation id — that would create one cart per chat.
 */
export function resolveShopperId({ anonymousShopperId = null } = {}) {
  const anonId = String(anonymousShopperId || "").trim();
  return anonId || null;
}

/** @deprecated use resolveShopperId — kept for older imports */
export function buildShopperKey(args = {}) {
  return resolveShopperId(args);
}

async function getConversationShopperMeta(conversationId) {
  if (!conversationId) return null;
  return prisma.conversation.findUnique({
    where: { id: conversationId },
    select: { shopperId: true }
  });
}

async function upsertShopperCartFields(shopperId, fields = {}, meta = {}) {
  if (!shopperId) return null;

  const data = { ...fields };
  if (meta.shopifyCustomerId != null) {
    data.shopifyCustomerId = String(meta.shopifyCustomerId).trim() || null;
  }
  if (meta.customerFirstName != null) {
    data.customerFirstName = String(meta.customerFirstName).trim() || null;
  }
  if (meta.customerLastName != null) {
    data.customerLastName = String(meta.customerLastName).trim() || null;
  }
  if (meta.customerLoggedIn != null) {
    data.customerLoggedIn = Boolean(meta.customerLoggedIn);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  delete data.createdAt;
  delete data.updatedAt;
  delete data.id;

  return prisma.shopperCart.upsert({
    where: { id: shopperId },
    create: {
      id: shopperId,
      shopifyCustomerId:
        data.shopifyCustomerId ??
        (meta.shopifyCustomerId ? String(meta.shopifyCustomerId).trim() : null),
      customerFirstName: data.customerFirstName ?? null,
      customerLastName: data.customerLastName ?? null,
      customerLoggedIn: Boolean(data.customerLoggedIn),
      activeConversationId: data.activeConversationId ?? null,
      activeCartId: data.activeCartId ?? null,
      activeCheckoutId: data.activeCheckoutId ?? null,
      checkoutUrl: data.checkoutUrl ?? null,
      shippingAddress: data.shippingAddress ?? null,
      createdAt: nowSec,
      updatedAt: nowSec
    },
    update: {
      ...data,
      updatedAt: nowSec
    }
  });
}

/**
 * Ensure conversation is linked to an existing ShopperCart.
 * Does not create a per-conversation shopper id.
 */
async function ensureConversationShopperKey(conversationId) {
  if (!conversationId) return null;

  await createOrUpdateConversation(conversationId);
  const existing = await getConversationShopperMeta(conversationId);
  if (existing?.shopperId) {
    await upsertShopperCartFields(existing.shopperId, {});
    return { shopperId: existing.shopperId };
  }

  console.warn(
    "[shopper-cart] conversation has no shopperId yet; bind shopper_id before cart writes",
    { conversationId }
  );
  return null;
}

async function resolveCartStateForConversation(conversationId) {
  const empty = {
    activeCartId: null,
    activeCheckoutId: null,
    checkoutUrl: null,
    shippingAddress: null,
    shopperId: null
  };

  if (!conversationId) return empty;

  const meta = await getConversationShopperMeta(conversationId);
  const shopperId = meta?.shopperId || null;
  if (!shopperId) return empty;

  const shared = await prisma.shopperCart.findUnique({
    where: { id: shopperId }
  });
  if (!shared) {
    return { ...empty, shopperId };
  }

  return {
    activeCartId: shared.activeCartId || null,
    activeCheckoutId: shared.activeCheckoutId || null,
    checkoutUrl: shared.checkoutUrl || null,
    shippingAddress: shared.shippingAddress || null,
    shopperId
  };
}

async function writeCartStateForConversation(conversationId, fields = {}) {
  if (!conversationId) return null;

  const ensured = await ensureConversationShopperKey(conversationId);
  const shopperId = ensured?.shopperId;
  if (!shopperId) return null;

  await upsertShopperCartFields(shopperId, fields);
  return shopperId;
}

function normalizeShopifyCustomerId(value) {
  const id = String(value || "").trim();
  return id || null;
}

function createShopperCartId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `anon_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/** Cart/checkout fields: newer updatedAt wins; fall back to the other row. */
function pickLastActiveCartFields(a, b) {
  const aTime = Number(a?.updatedAt) || 0;
  const bTime = Number(b?.updatedAt) || 0;
  const newer = aTime >= bTime ? a : b;
  const older = aTime >= bTime ? b : a;
  return {
    activeCartId: newer?.activeCartId || older?.activeCartId || null,
    activeCheckoutId: newer?.activeCheckoutId || older?.activeCheckoutId || null,
    checkoutUrl: newer?.checkoutUrl || older?.checkoutUrl || null,
    shippingAddress: newer?.shippingAddress || older?.shippingAddress || null,
    activeConversationId:
      newer?.activeConversationId || older?.activeConversationId || null
  };
}

/**
 * Merge cart/profile from one shopper id into another; remount conversations.
 * Refuses to merge when both sides are owned by different Shopify customers.
 */
async function mergeShopperCartIds(fromId, toId) {
  if (!fromId || !toId || fromId === toId) {
    return { ok: true, skipped: true };
  }

  const from = await prisma.shopperCart.findUnique({ where: { id: fromId } });
  if (!from) {
    await prisma.conversation.updateMany({
      where: { shopperId: fromId },
      data: { shopperId: toId }
    });
    return { ok: true };
  }

  const to = await prisma.shopperCart.findUnique({ where: { id: toId } });
  const fromOwner = normalizeShopifyCustomerId(from.shopifyCustomerId);
  const toOwner = normalizeShopifyCustomerId(to?.shopifyCustomerId);

  if (fromOwner && toOwner && fromOwner !== toOwner) {
    console.warn("[shopper-cart] merge blocked: different customers", {
      fromId,
      toId,
      fromOwner,
      toOwner
    });
    return { ok: false, reason: "owned_by_other" };
  }

  const cartFields = pickLastActiveCartFields(from, to || {});
  const merged = {
    ...cartFields,
    shopifyCustomerId: toOwner || fromOwner || null,
    customerFirstName: to?.customerFirstName || from.customerFirstName || null,
    customerLastName: to?.customerLastName || from.customerLastName || null,
    customerLoggedIn: Boolean(to?.customerLoggedIn || from.customerLoggedIn)
  };

  await upsertShopperCartFields(toId, merged);
  await prisma.conversation.updateMany({
    where: { shopperId: fromId },
    data: { shopperId: toId }
  });

  try {
    await prisma.shopperCart.delete({ where: { id: fromId } });
  } catch {
    // ignore — row may already be gone
  }

  return { ok: true };
}

async function countShopperConversations(shopperId) {
  const id = String(shopperId || "").trim();
  if (!id) return 0;
  return prisma.conversation.count({ where: { shopperId: id } });
}

/**
 * Prefer a cart that already has conversations; then most recently updated.
 */
async function pickCanonicalCustomerShopper(
  customerId,
  { excludeId = null } = {}
) {
  const id = normalizeShopifyCustomerId(customerId);
  if (!id) return null;

  const rows = await prisma.shopperCart.findMany({
    where: {
      shopifyCustomerId: id,
      ...(excludeId ? { NOT: { id: String(excludeId) } } : {})
    }
  });
  if (!rows.length) return null;

  const ranked = await Promise.all(
    rows.map(async (row) => ({
      row,
      convCount: await countShopperConversations(row.id)
    }))
  );

  ranked.sort((a, b) => {
    if (a.convCount > 0 && b.convCount === 0) return -1;
    if (b.convCount > 0 && a.convCount === 0) return 1;
    return (Number(b.row.updatedAt) || 0) - (Number(a.row.updatedAt) || 0);
  });

  return ranked[0].row;
}

async function collapseCustomerShoppersInto(customerId, canonicalId) {
  const id = normalizeShopifyCustomerId(customerId);
  const target = String(canonicalId || "").trim();
  if (!id || !target) return;

  const others = await prisma.shopperCart.findMany({
    where: { shopifyCustomerId: id, NOT: { id: target } },
    select: { id: true }
  });
  for (const other of others) {
    await mergeShopperCartIds(other.id, target);
  }
}

/**
 * Align a browser shopper id with a logged-in Shopify customer.
 * - Guest / same customer → merge into existing customer cart (canonical wins)
 * - Local cart owned by a different customer → leave it; switch to customer cart
 * - Empty guest cart (no conversations) → delete after transferring last-active cart fields
 */
export async function reconcileShopperForCustomer({
  anonymousShopperId = null,
  shopifyCustomerId = null,
  firstName = null,
  lastName = null
} = {}) {
  const localId = String(anonymousShopperId || "").trim();
  const customerId = normalizeShopifyCustomerId(shopifyCustomerId);
  if (!localId) return { ok: false, error: "shopper_id_required" };
  if (!customerId) return { ok: false, error: "customer_id_required" };

  const nowSec = Math.floor(Date.now() / 1000);
  const namePatch = {
    ...(firstName && String(firstName).trim()
      ? { customerFirstName: String(firstName).trim() }
      : {}),
    ...(lastName && String(lastName).trim()
      ? { customerLastName: String(lastName).trim() }
      : {})
  };

  let local = await prisma.shopperCart.findUnique({ where: { id: localId } });
  const localOwner = normalizeShopifyCustomerId(local?.shopifyCustomerId);

  // Local cart belongs to another Shopify customer — never merge or overwrite.
  if (localOwner && localOwner !== customerId) {
    let canonical = await pickCanonicalCustomerShopper(customerId);
    if (!canonical) {
      const freshId = createShopperCartId();
      canonical = await prisma.shopperCart.create({
        data: {
          id: freshId,
          shopifyCustomerId: customerId,
          customerLoggedIn: true,
          ...namePatch,
          createdAt: nowSec,
          updatedAt: nowSec
        }
      });
      return {
        ok: true,
        shopperId: freshId,
        previousShopperId: localId,
        merged: false,
        switched: true,
        shopper: canonical
      };
    }

    await collapseCustomerShoppersInto(customerId, canonical.id);
    await upsertShopperCartFields(canonical.id, {
      shopifyCustomerId: customerId,
      customerLoggedIn: true,
      ...namePatch
    });
    canonical = await prisma.shopperCart.findUnique({ where: { id: canonical.id } });
    return {
      ok: true,
      shopperId: canonical.id,
      previousShopperId: localId,
      merged: false,
      switched: true,
      shopper: canonical
    };
  }

  if (!local) {
    const existingCanonical = await pickCanonicalCustomerShopper(customerId);
    if (existingCanonical) {
      await upsertShopperCartFields(existingCanonical.id, {
        shopifyCustomerId: customerId,
        customerLoggedIn: true,
        ...namePatch
      });
      await collapseCustomerShoppersInto(customerId, existingCanonical.id);
      const shopper = await prisma.shopperCart.findUnique({
        where: { id: existingCanonical.id }
      });
      return {
        ok: true,
        shopperId: existingCanonical.id,
        previousShopperId: localId,
        merged: true,
        switched: true,
        shopper
      };
    }

    local = await prisma.shopperCart.create({
      data: {
        id: localId,
        shopifyCustomerId: customerId,
        customerLoggedIn: true,
        ...namePatch,
        createdAt: nowSec,
        updatedAt: nowSec
      }
    });
    return {
      ok: true,
      shopperId: localId,
      previousShopperId: null,
      merged: false,
      switched: false,
      shopper: local
    };
  }

  // Ensure local is stamped as this customer before ranking (guests become eligible).
  if (localOwner !== customerId) {
    local = await prisma.shopperCart.update({
      where: { id: localId },
      data: {
        shopifyCustomerId: customerId,
        customerLoggedIn: true,
        ...namePatch,
        updatedAt: nowSec
      }
    });
  } else if (Object.keys(namePatch).length) {
    local = await prisma.shopperCart.update({
      where: { id: localId },
      data: {
        customerLoggedIn: true,
        ...namePatch,
        updatedAt: nowSec
      }
    });
  }

  // Pick the best cart among ALL rows for this customer (including local).
  const canonical = await pickCanonicalCustomerShopper(customerId);
  const winnerId = canonical?.id || localId;

  if (winnerId === localId) {
    const peersBefore = await prisma.shopperCart.findMany({
      where: { shopifyCustomerId: customerId, NOT: { id: localId } },
      select: { id: true }
    });
    await collapseCustomerShoppersInto(customerId, localId);
    const shopper = await prisma.shopperCart.findUnique({ where: { id: localId } });
    return {
      ok: true,
      shopperId: localId,
      previousShopperId: null,
      merged: peersBefore.length > 0,
      switched: false,
      shopper
    };
  }

  // Another cart is a better canonical (usually has conversations) — merge local into it.
  const convCount = await countShopperConversations(localId);
  await mergeShopperCartIds(localId, winnerId);
  await upsertShopperCartFields(winnerId, {
    shopifyCustomerId: customerId,
    customerLoggedIn: true,
    ...namePatch
  });
  await collapseCustomerShoppersInto(customerId, winnerId);

  const shopper = await prisma.shopperCart.findUnique({ where: { id: winnerId } });

  return {
    ok: true,
    shopperId: winnerId,
    previousShopperId: localId,
    merged: true,
    switched: true,
    emptyGuestDeleted: convCount === 0,
    shopper
  };
}

/**
 * Link a conversation to a shopper id (ShopperCart.id).
 * Never reassigns a conversation owned by customer A onto customer B's cart.
 */
export async function bindConversationShopper(
  conversationId,
  {
    shopifyCustomerId = null,
    anonymousShopperId = null,
    firstName = null,
    lastName = null,
    loggedIn = null
  } = {}
) {
  if (!conversationId) return null;

  try {
    await createOrUpdateConversation(conversationId);
    const existing = await getConversationShopperMeta(conversationId);
    const previousId = existing?.shopperId || null;
    let previousProfile = null;
    if (previousId) {
      previousProfile = await prisma.shopperCart.findUnique({
        where: { id: previousId }
      });
    }

    const previousOwner = normalizeShopifyCustomerId(
      previousProfile?.shopifyCustomerId
    );
    const incomingCustomer = normalizeShopifyCustomerId(shopifyCustomerId);

    // Conversation already belongs to a different Shopify customer — do not steal it.
    if (previousOwner && incomingCustomer && previousOwner !== incomingCustomer) {
      console.warn("[shopper-cart] bind blocked: owned by other customer", {
        conversationId,
        previousOwner,
        incomingCustomer
      });
      return null;
    }

    // Prefer localStorage shopper_id. Never keep shopperId === conversationId.
    let targetId = resolveShopperId({ anonymousShopperId });
    if (!targetId && previousId && previousId !== conversationId) {
      targetId = previousId;
    }

    if (incomingCustomer && targetId) {
      const reconciled = await reconcileShopperForCustomer({
        anonymousShopperId: targetId,
        shopifyCustomerId: incomingCustomer,
        firstName,
        lastName
      });
      if (reconciled?.ok && reconciled.shopperId) {
        targetId = reconciled.shopperId;
      }
    }

    if (!targetId || targetId === conversationId) {
      console.warn("[shopper-cart] bind skipped: missing shopper_id", {
        conversationId,
        previousId
      });
      return null;
    }

    if (previousId && previousId !== targetId) {
      const targetProfile = await prisma.shopperCart.findUnique({
        where: { id: targetId }
      });
      const targetOwner = normalizeShopifyCustomerId(
        targetProfile?.shopifyCustomerId
      );
      // Only merge previous → target when ownership is compatible.
      if (
        !previousOwner ||
        !targetOwner ||
        previousOwner === targetOwner
      ) {
        await mergeShopperCartIds(previousId, targetId);
      } else {
        // Remount only this conversation; leave the previous customer's cart intact.
        await prisma.conversation.update({
          where: { id: conversationId },
          data: { shopperId: targetId }
        });
      }
    }

    const profilePatch = {
      activeConversationId: conversationId
    };
    // Never stamp a new customer over a different owner (already blocked above).
    // For guests, prefer incoming; otherwise keep previous.
    const customerId =
      incomingCustomer ||
      previousOwner ||
      null;
    if (customerId) profilePatch.shopifyCustomerId = customerId;
    if (firstName != null && String(firstName).trim()) {
      profilePatch.customerFirstName = String(firstName).trim();
    }
    if (lastName != null && String(lastName).trim()) {
      profilePatch.customerLastName = String(lastName).trim();
    }
    if (loggedIn === true || customerId) {
      profilePatch.customerLoggedIn = true;
    }

    await upsertShopperCartFields(targetId, profilePatch);
    await prisma.conversation.update({
      where: { id: conversationId },
      data: { shopperId: targetId }
    });

    return targetId;
  } catch (error) {
    console.error("[shopper-cart] bind failed:", error?.message || error);
    return null;
  }
}

/**
 * Resolve or create the active conversation for a shopper (localStorage shopper id).
 */
export async function resolveShopperSession({
  anonymousShopperId = null,
  shopifyCustomerId = null,
  firstName = null,
  lastName = null,
  action = "get",
  conversationId = null
} = {}) {
  const requestedShopperId = resolveShopperId({ anonymousShopperId });
  if (!requestedShopperId) {
    return { ok: false, error: "shopper_id_required" };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const customerId = normalizeShopifyCustomerId(shopifyCustomerId);

  let shopperId = requestedShopperId;
  let shopper = null;
  let merged = false;
  let switched = false;
  let previousShopperId = null;

  if (customerId) {
    const reconciled = await reconcileShopperForCustomer({
      anonymousShopperId: requestedShopperId,
      shopifyCustomerId: customerId,
      firstName,
      lastName
    });
    if (!reconciled?.ok) {
      return { ok: false, error: reconciled?.error || "reconcile_failed" };
    }
    shopperId = reconciled.shopperId;
    shopper = reconciled.shopper;
    merged = Boolean(reconciled.merged);
    switched = Boolean(reconciled.switched);
    previousShopperId = reconciled.previousShopperId || null;
  } else {
    shopper = await prisma.shopperCart.findUnique({
      where: { id: shopperId }
    });
    if (!shopper) {
      shopper = await prisma.shopperCart.create({
        data: {
          id: shopperId,
          shopifyCustomerId: null,
          customerFirstName: firstName ? String(firstName).trim() : null,
          customerLastName: lastName ? String(lastName).trim() : null,
          customerLoggedIn: false,
          createdAt: nowSec,
          updatedAt: nowSec
        }
      });
    }
  }

  const normalizedAction = String(action || "get").toLowerCase();

  if (normalizedAction === "new") {
    const newId = String(Date.now());
    await createOrUpdateConversation(newId);
    await prisma.conversation.update({
      where: { id: newId },
      data: { shopperId }
    });
    shopper = await prisma.shopperCart.update({
      where: { id: shopperId },
      data: {
        activeConversationId: newId,
        updatedAt: nowSec
      }
    });
  } else if (normalizedAction === "activate" && conversationId) {
    const targetId = String(conversationId).trim();
    const owned = await prisma.conversation.findFirst({
      where: { id: targetId, shopperId },
      select: { id: true }
    });
    if (!owned) {
      return { ok: false, error: "conversation_not_found" };
    }
    shopper = await prisma.shopperCart.update({
      where: { id: shopperId },
      data: { activeConversationId: targetId, updatedAt: nowSec }
    });
  } else {
    let activeId = shopper?.activeConversationId
      ? String(shopper.activeConversationId)
      : null;

    if (activeId) {
      const exists = await prisma.conversation.findFirst({
        where: { id: activeId, shopperId },
        select: { id: true }
      });
      const msgCount = exists
        ? await prisma.message.count({ where: { conversationId: activeId } })
        : 0;
      if (!exists || msgCount === 0) activeId = null;
    }

    // Do not invent empty conversations on get — only reuse chats that have messages.
    if (!activeId) {
      const linked = await prisma.conversation.findMany({
        where: { shopperId },
        orderBy: { updatedAt: "desc" },
        select: { id: true }
      });
      for (const row of linked) {
        const count = await prisma.message.count({
          where: { conversationId: row.id }
        });
        if (count > 0) {
          activeId = row.id;
          break;
        }
      }
    }

    shopper = await prisma.shopperCart.update({
      where: { id: shopperId },
      data: {
        activeConversationId: activeId || null,
        updatedAt: nowSec
      }
    });
  }

  const sessions = await listConversationsForShopperId(shopperId);

  return {
    ok: true,
    shopper_id: shopperId,
    conversation_id: shopper.activeConversationId || null,
    sessions,
    merged,
    switched,
    previous_shopper_id: previousShopperId
  };
}

/**
 * List chat sessions linked to a shopper id.
 */
export async function listConversationsForShopperId(shopperId, { limit = null } = {}) {
  const id = String(shopperId || "").trim();
  if (!id) return [];

  const parsedLimit = limit == null || limit === "" ? null : Number(limit);
  const take =
    parsedLimit == null || !Number.isFinite(parsedLimit) || parsedLimit <= 0
      ? null
      : Math.floor(parsedLimit);

  try {
    const conversations = await prisma.conversation.findMany({
      where: { shopperId: id },
      orderBy: { updatedAt: "desc" },
      ...(take ? { take } : {}),
      select: { id: true, updatedAt: true, createdAt: true }
    });

    if (!conversations.length) return [];

    const ids = conversations.map((row) => row.id);
    const messages = await prisma.message.findMany({
      where: { conversationId: { in: ids } },
      orderBy: { createdAt: "asc" },
      select: {
        conversationId: true,
        role: true,
        content: true,
        createdAt: true
      }
    });

    const byConversation = new Map();
    for (const message of messages) {
      const bucket = byConversation.get(message.conversationId) || {
        firstUser: null,
        lastUser: null,
        lastActivityAt: null
      };

      const activityMs = message.createdAt?.getTime?.() || 0;
      if (!bucket.lastActivityAt || activityMs > bucket.lastActivityAt) {
        bucket.lastActivityAt = activityMs;
      }

      if (message.role === "user") {
        const text = extractPlainUserText(message.content);
        if (text) {
          if (!bucket.firstUser) bucket.firstUser = text;
          bucket.lastUser = text;
        }
      }

      byConversation.set(message.conversationId, bucket);
    }

    const sessions = conversations
      .map((row) => {
        const meta = byConversation.get(row.id);
        // Hide empty threads (created on open / abandoned new chat).
        if (!meta?.lastActivityAt && !meta?.firstUser && !meta?.lastUser) {
          return null;
        }
        const titleSource = meta?.firstUser || "Chat";
        const previewSource = meta?.lastUser || meta?.firstUser || "";
        const updatedAt =
          meta?.lastActivityAt ||
          row.updatedAt?.getTime?.() ||
          row.createdAt?.getTime?.() ||
          Date.now();

        return {
          id: row.id,
          title: truncateSessionText(titleSource, 48) || "Chat",
          preview: truncateSessionText(previewSource, 80),
          updatedAt
        };
      })
      .filter(Boolean);

    return sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch (error) {
    console.error("Error listing conversations for shopper:", error);
    return [];
  }
}

/** @deprecated alias */
export async function listConversationsForShopperKey(shopperKey, opts) {
  return listConversationsForShopperId(shopperKey, opts);
}

/**
 * Get the active Shopify cart id for a conversation, if any.
 */
export async function getConversationCartId(conversationId) {
  if (!conversationId) {
    return null;
  }

  try {
    const state = await resolveCartStateForConversation(conversationId);
    return state.activeCartId || null;
  } catch (error) {
    console.error("Error retrieving conversation cart id:", error);
    return null;
  }
}

/**
 * Persist the active Shopify cart id for a conversation.
 */
export async function setConversationCartId(conversationId, cartId) {
  if (!conversationId || !cartId) {
    return null;
  }

  try {
    await writeCartStateForConversation(conversationId, {
      activeCartId: String(cartId)
    });
    return { id: conversationId, activeCartId: String(cartId) };
  } catch (error) {
    console.error("Error storing conversation cart id:", error);
    return null;
  }
}

/**
 * Clear the active cart id when a cart is cancelled or expired.
 */
export async function clearConversationCartId(conversationId) {
  if (!conversationId) {
    return null;
  }

  try {
    await writeCartStateForConversation(conversationId, { activeCartId: null });
    return { id: conversationId, activeCartId: null };
  } catch (error) {
    console.error("Error clearing conversation cart id:", error);
    return null;
  }
}

/**
 * Get last saved shipping destination for this conversation (JSON object or null).
 */
export async function getConversationShippingAddress(conversationId) {
  if (!conversationId) {
    return null;
  }

  try {
    const state = await resolveCartStateForConversation(conversationId);
    if (!state.shippingAddress) {
      return null;
    }

    return typeof state.shippingAddress === "string"
      ? JSON.parse(state.shippingAddress)
      : state.shippingAddress;
  } catch (error) {
    console.error("Error retrieving conversation shipping address:", error);
    return null;
  }
}

/**
 * Persist shipping destination so cart changes can re-apply it on a new checkout.
 */
export async function setConversationShippingAddress(conversationId, address) {
  if (!conversationId || !address) {
    return null;
  }

  try {
    const shippingAddress = JSON.stringify(address);
    await writeCartStateForConversation(conversationId, { shippingAddress });

    const firstName = String(address.first_name || "").trim();
    const lastName = String(address.last_name || "").trim();
    if (firstName || lastName) {
      const ensured = await ensureConversationShopperKey(conversationId);
      if (ensured?.shopperId) {
        await upsertShopperCartFields(ensured.shopperId, {
          ...(firstName ? { customerFirstName: firstName } : {}),
          ...(lastName ? { customerLastName: lastName } : {})
        });
      }
    }

    return { id: conversationId, shippingAddress };
  } catch (error) {
    console.error("Error storing conversation shipping address:", error);
    return null;
  }
}

/**
 * Clear saved shipping when cart is cleared.
 */
export async function clearConversationShippingAddress(conversationId) {
  if (!conversationId) {
    return null;
  }

  try {
    await writeCartStateForConversation(conversationId, {
      shippingAddress: null
    });
    return { id: conversationId, shippingAddress: null };
  } catch (error) {
    console.error("Error clearing conversation shipping address:", error);
    return null;
  }
}

/**
 * Get stored shopper profile for LLM context (shared across conversations).
 */
export async function getConversationCustomerProfile(conversationId) {
  if (!conversationId) {
    return null;
  }

  try {
    const meta = await getConversationShopperMeta(conversationId);
    if (!meta?.shopperId) {
      return {
        firstName: null,
        lastName: null,
        loggedIn: false,
        shopifyCustomerId: null,
        shopDomain: null
      };
    }

    const shopper = await prisma.shopperCart.findUnique({
      where: { id: meta.shopperId }
    });

    if (!shopper) {
      return {
        firstName: null,
        lastName: null,
        loggedIn: false,
        shopifyCustomerId: null,
        shopDomain: null
      };
    }

    return {
      firstName: shopper.customerFirstName || null,
      lastName: shopper.customerLastName || null,
      loggedIn: Boolean(shopper.customerLoggedIn),
      shopifyCustomerId: shopper.shopifyCustomerId || null,
      shopDomain: null
    };
  } catch (error) {
    console.error("Error retrieving conversation customer profile:", error);
    return null;
  }
}

/**
 * Persist shopper profile fields (shared across conversations via ShopperCart).
 */
export async function setConversationCustomerProfile(
  conversationId,
  {
    firstName = null,
    lastName = null,
    loggedIn = false,
    shopifyCustomerId = null,
    shopDomain = null,
    anonymousShopperId = null
  } = {}
) {
  if (!conversationId) {
    return null;
  }

  try {
    const normalizedFirst = String(firstName || "").trim();
    const normalizedLast = String(lastName || "").trim();
    const normalizedCustomerId = String(shopifyCustomerId || "").trim();
    const anonId = String(anonymousShopperId || "").trim();

    void shopDomain; // single-shop; kept for caller compatibility

    // Refuse to stamp a different Shopify customer onto an already-owned cart.
    const existingProfile = await getConversationCustomerProfile(conversationId);
    const existingCustomer = normalizeShopifyCustomerId(
      existingProfile?.shopifyCustomerId
    );
    if (
      existingCustomer &&
      normalizedCustomerId &&
      existingCustomer !== normalizedCustomerId
    ) {
      console.warn(
        "[shopper-cart] profile update blocked: owned by other customer",
        { conversationId, existingCustomer, normalizedCustomerId }
      );
      return null;
    }

    // Only re-key when we have a real shopper identity (customer or anon).
    // Never force a conversation-only re-key here when identity is missing —
    // that would break shared carts. Pass anonymousShopperId/customer id to re-key.
    if (normalizedCustomerId || anonId) {
      await bindConversationShopper(conversationId, {
        shopifyCustomerId: normalizedCustomerId || null,
        anonymousShopperId: anonId || null,
        firstName: normalizedFirst || null,
        lastName: normalizedLast || null,
        loggedIn: loggedIn || Boolean(normalizedCustomerId)
      });
    }

    const ensured = await ensureConversationShopperKey(conversationId);
    if (!ensured?.shopperId) return null;

    const data = {};
    if (normalizedFirst) data.customerFirstName = normalizedFirst;
    if (normalizedLast) data.customerLastName = normalizedLast;
    if (loggedIn || normalizedCustomerId) data.customerLoggedIn = true;
    if (normalizedCustomerId) data.shopifyCustomerId = normalizedCustomerId;

    if (Object.keys(data).length === 0) {
      return null;
    }

    return await upsertShopperCartFields(ensured.shopperId, data);
  } catch (error) {
    console.error("Error storing conversation customer profile:", error);
    return null;
  }
}

function truncateSessionText(text, maxLen) {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  if (!value) return "";
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen - 1)}…`;
}

function extractPlainUserText(content) {
  if (content == null) return "";
  if (typeof content === "string") {
    const trimmed = content.trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed
            .filter((block) => block?.type === "text" && block.text)
            .map((block) => block.text)
            .join(" ")
            .trim();
        }
        if (parsed?.type === "text" && parsed.text) {
          return String(parsed.text).trim();
        }
      } catch {
        // use raw string
      }
    }
    return trimmed;
  }
  return "";
}

/**
 * Attach a guest (or same-customer) conversation to a logged-in Shopify customer.
 * Refuses to steal a conversation already owned by a different customer.
 * Profile is stored on ShopperCart (shared), not on Conversation.
 */
export async function claimConversationForCustomer(
  conversationId,
  {
    shopifyCustomerId,
    shopDomain = null,
    firstName = null,
    lastName = null,
    anonymousShopperId = null
  } = {}
) {
  const id = String(conversationId || "").trim();
  const customerId = String(shopifyCustomerId || "").trim();
  if (!id || !customerId) {
    return { ok: false, reason: "missing_ids" };
  }

  try {
    void shopDomain; // single-shop; kept for caller compatibility
    await createOrUpdateConversation(id);

    const profile = await getConversationCustomerProfile(id);
    const ownedBy = profile?.shopifyCustomerId
      ? String(profile.shopifyCustomerId).trim()
      : "";

    if (ownedBy && ownedBy !== customerId) {
      return { ok: false, reason: "owned_by_other" };
    }

    const normalizedFirst = String(firstName || "").trim() || null;
    const normalizedLast = String(lastName || "").trim() || null;

    const alreadyLinked =
      ownedBy === customerId &&
      profile?.loggedIn === true &&
      (!normalizedFirst || profile.firstName === normalizedFirst) &&
      (!normalizedLast || profile.lastName === normalizedLast);

    const meta = await getConversationShopperMeta(id);
    const localShopperId =
      String(anonymousShopperId || "").trim() || meta?.shopperId || null;

    let targetShopperId = localShopperId;
    let merged = false;
    let switched = false;

    if (localShopperId) {
      const reconciled = await reconcileShopperForCustomer({
        anonymousShopperId: localShopperId,
        shopifyCustomerId: customerId,
        firstName: normalizedFirst,
        lastName: normalizedLast
      });
      if (reconciled?.ok && reconciled.shopperId) {
        targetShopperId = reconciled.shopperId;
        merged = Boolean(reconciled.merged);
        switched = Boolean(reconciled.switched);
      }
    }

    const boundId = await bindConversationShopper(id, {
      shopifyCustomerId: customerId,
      anonymousShopperId: targetShopperId,
      firstName: normalizedFirst,
      lastName: normalizedLast,
      loggedIn: true
    });

    return {
      ok: true,
      conversationId: id,
      claimed: !alreadyLinked && !ownedBy,
      shopper_id: boundId || targetShopperId || null,
      merged,
      switched
    };
  } catch (error) {
    console.error("Error claiming conversation for customer:", error);
    return { ok: false, reason: "error" };
  }
}

/**
 * List chat sessions for a storefront customer (cross-device).
 * updatedAt is last message time (not claim/sync time) for correct sorting/display.
 * Pass limit to cap results; omit / null / 0 = all sessions for this customer.
 */
export async function listConversationsForCustomer(
  shopifyCustomerId,
  { shopDomain = null, limit = null } = {}
) {
  const customerId = String(shopifyCustomerId || "").trim();
  if (!customerId) return [];

  void shopDomain; // single-shop

  const parsedLimit = limit == null || limit === "" ? null : Number(limit);
  const take =
    parsedLimit == null || !Number.isFinite(parsedLimit) || parsedLimit <= 0
      ? null
      : Math.floor(parsedLimit);

  try {
    const shoppers = await prisma.shopperCart.findMany({
      where: { shopifyCustomerId: customerId },
      select: { id: true }
    });
    const shopperIds = shoppers.map((row) => row.id).filter(Boolean);

    if (!shopperIds.length) return [];

    const conversations = await prisma.conversation.findMany({
      where: { shopperId: { in: shopperIds } },
      orderBy: { updatedAt: "desc" },
      ...(take ? { take } : {}),
      select: { id: true, updatedAt: true, createdAt: true }
    });

    if (!conversations.length) return [];

    const ids = conversations.map((row) => row.id);
    const messages = await prisma.message.findMany({
      where: { conversationId: { in: ids } },
      orderBy: { createdAt: "asc" },
      select: {
        conversationId: true,
        role: true,
        content: true,
        createdAt: true
      }
    });

    const byConversation = new Map();
    for (const message of messages) {
      const bucket = byConversation.get(message.conversationId) || {
        firstUser: null,
        lastUser: null,
        lastActivityAt: null
      };

      const activityMs = message.createdAt?.getTime?.() || 0;
      if (!bucket.lastActivityAt || activityMs > bucket.lastActivityAt) {
        bucket.lastActivityAt = activityMs;
      }

      if (message.role === "user") {
        const text = extractPlainUserText(message.content);
        if (text) {
          if (!bucket.firstUser) bucket.firstUser = text;
          bucket.lastUser = text;
        }
      }

      byConversation.set(message.conversationId, bucket);
    }

    const sessions = conversations.map((row) => {
      const meta = byConversation.get(row.id);
      const titleSource = meta?.firstUser || "Chat";
      const previewSource = meta?.lastUser || meta?.firstUser || "";
      const updatedAt =
        meta?.lastActivityAt ||
        row.updatedAt?.getTime?.() ||
        row.createdAt?.getTime?.() ||
        Date.now();

      return {
        id: row.id,
        title: truncateSessionText(titleSource, 48) || "Chat",
        preview: truncateSessionText(previewSource, 80),
        updatedAt
      };
    });

    return sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch (error) {
    console.error("Error listing conversations for customer:", error);
    return [];
  }
}

/**
 * Get the active Shopify checkout id for a conversation, if any.
 */
export async function getConversationCheckoutId(conversationId) {
  if (!conversationId) {
    return null;
  }

  try {
    const state = await resolveCartStateForConversation(conversationId);
    return state.activeCheckoutId || null;
  } catch (error) {
    console.error("Error retrieving conversation checkout id:", error);
    return null;
  }
}

/**
 * Latest checkout continue_url stored for this conversation (may change if checkout is recreated).
 */
export async function getConversationCheckoutUrl(conversationId) {
  if (!conversationId) {
    return null;
  }

  try {
    const state = await resolveCartStateForConversation(conversationId);
    return state.checkoutUrl || null;
  } catch (error) {
    console.error("Error retrieving conversation checkout url:", error);
    return null;
  }
}

/**
 * Persist the active Shopify checkout id for a conversation.
 */
export async function setConversationCheckoutId(conversationId, checkoutId) {
  if (!conversationId || !checkoutId) {
    return null;
  }

  try {
    await writeCartStateForConversation(conversationId, {
      activeCheckoutId: String(checkoutId)
    });
    return { id: conversationId, activeCheckoutId: String(checkoutId) };
  } catch (error) {
    console.error("Error storing conversation checkout id:", error);
    return null;
  }
}

/**
 * Persist the latest checkout URL. Returns whether the URL changed vs what was stored.
 */
export async function setConversationCheckoutUrl(conversationId, checkoutUrl) {
  if (!conversationId) {
    return { ok: false, changed: false, checkoutUrl: null };
  }

  const nextUrl = checkoutUrl ? String(checkoutUrl).trim() : null;
  if (!nextUrl) {
    return { ok: false, changed: false, checkoutUrl: null };
  }

  try {
    const previousState = await resolveCartStateForConversation(conversationId);
    const previous = previousState.checkoutUrl || null;
    const changed = Boolean(previous && previous !== nextUrl);

    await writeCartStateForConversation(conversationId, {
      checkoutUrl: nextUrl
    });

    return { ok: true, changed, checkoutUrl: nextUrl, previousUrl: previous };
  } catch (error) {
    console.error("Error storing conversation checkout url:", error);
    return { ok: false, changed: false, checkoutUrl: null };
  }
}

/**
 * Clear the active checkout id (stale/expired recreate path).
 * Keeps checkoutUrl until a new URL is persisted so we can detect URL changes.
 */
export async function clearConversationCheckoutId(conversationId) {
  if (!conversationId) {
    return null;
  }

  try {
    await writeCartStateForConversation(conversationId, {
      activeCheckoutId: null
    });
    return { id: conversationId, activeCheckoutId: null };
  } catch (error) {
    console.error("Error clearing conversation checkout id:", error);
    return null;
  }
}

/**
 * Clear checkout id + stored checkout URL (cart cleared / checkout cancelled).
 */
export async function clearConversationCheckout(conversationId) {
  if (!conversationId) {
    return null;
  }

  try {
    await writeCartStateForConversation(conversationId, {
      activeCheckoutId: null,
      checkoutUrl: null
    });
    return { id: conversationId, activeCheckoutId: null, checkoutUrl: null };
  } catch (error) {
    console.error("Error clearing conversation checkout:", error);
    return null;
  }
}

/**
 * Store customer account URLs for a conversation
 * @param {string} conversationId - The conversation ID
 * @param {string} mcpApiUrl - The customer account MCP URL
 * @param {string} authorizationUrl - The customer account authorization URL
 * @param {string} tokenUrl - The customer account token URL
 * @returns {Promise<Object>} - The saved urls object
 */
export async function storeCustomerAccountUrls({conversationId, mcpApiUrl, authorizationUrl, tokenUrl}) {
  try {
    return await prisma.customerAccountUrls.upsert({
      where: { conversationId },
      create: {
        conversationId,
        mcpApiUrl,
        authorizationUrl,
        tokenUrl,
        updatedAt: new Date(),
      },
      update: {
        mcpApiUrl,
        authorizationUrl,
        tokenUrl,
        updatedAt: new Date(),
      },
    });
  } catch (error) {
    console.error('Error storing customer account URLs:', error);
    throw error;
  }
}

/**
 * Get customer account URLs for a conversation
 * @param {string} conversationId - The conversation ID
 * @returns {Promise<Object|null>} - The customer account URLs or null if not found
 */
export async function getCustomerAccountUrls(conversationId) {
  try {
    return await prisma.customerAccountUrls.findUnique({
      where: { conversationId }
    });
  } catch (error) {
    console.error('Error retrieving customer account URLs:', error);
    return null;
  }
}

/**
 * Persist the exact payload sent to an LLM and the exact payload returned.
 * Logging failures must not break the chat.
 */
export async function storeLlmRequestLog({
  request,
  response,
  statusCode,
  provider,
  conversationId = null
}) {
  try {
    return await prisma.llmRequestLog.create({
      data: {
        conversationId: conversationId ? String(conversationId) : null,
        request: stringifyLlmPayload(request),
        response: stringifyLlmPayload(response),
        statusCode: Number.isInteger(statusCode) ? statusCode : 0,
        provider: String(provider || "unknown")
      }
    });
  } catch (error) {
    console.error("Error storing LLM request log:", error);
    return null;
  }
}

/**
 * Persist Shopify MCP JSON-RPC and Admin GraphQL calls.
 * server: storefront | ucp | customer | admin
 * Sensitive fields (tokens, auth headers) are redacted before storage.
 */
export async function storeMcpCallLog({
  conversationId,
  server,
  method,
  toolName,
  endpoint,
  request,
  response,
  statusCode,
  durationMs
}) {
  try {
    return await prisma.mcpCallLog.create({
      data: {
        conversationId: conversationId || null,
        server: String(server || "unknown"),
        method: String(method || "unknown"),
        toolName: toolName ? String(toolName) : null,
        endpoint: String(endpoint || ""),
        request: stringifyMcpPayload(sanitizeMcpPayload(request)),
        response: stringifyMcpPayload(sanitizeMcpPayload(response)),
        statusCode: Number.isInteger(statusCode) ? statusCode : 0,
        durationMs: Number.isInteger(durationMs) ? durationMs : null
      }
    });
  } catch (error) {
    console.error("Error storing MCP call log:", error);
    return null;
  }
}

const MCP_REDACTED_KEYS = new Set([
  "authorization",
  "accesstoken",
  "access_token",
  "refreshtoken",
  "refresh_token",
  "token",
  "password",
  "secret",
  "api_key",
  "apikey"
]);

function sanitizeMcpPayload(value, key = "") {
  if (value == null) {
    return value;
  }

  if (typeof key === "string" && MCP_REDACTED_KEYS.has(key.toLowerCase())) {
    return "[REDACTED]";
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMcpPayload(item));
  }

  if (typeof value === "object") {
    const sanitized = {};

    for (const [entryKey, entryValue] of Object.entries(value)) {
      sanitized[entryKey] = sanitizeMcpPayload(entryValue, entryKey);
    }

    return sanitized;
  }

  return value;
}

function stringifyMcpPayload(value) {
  if (typeof value === "string") {
    return value;
  }

  try {
    return JSON.stringify(value, llmJsonReplacer);
  } catch (error) {
    return JSON.stringify({
      unserializable: true,
      error: error.message,
      fallback: String(value)
    });
  }
}

function stringifyLlmPayload(value) {
  if (typeof value === "string") {
    return value;
  }

  try {
    return JSON.stringify(value, llmJsonReplacer);
  } catch (error) {
    return JSON.stringify({
      unserializable: true,
      error: error.message,
      fallback: String(value)
    });
  }
}

function llmJsonReplacer(_key, value) {
  if (typeof value === "bigint") {
    return value.toString();
  }

  if (typeof value === "function") {
    return undefined;
  }

  return value;
}

/** Default Perfumania digest used if DB row is missing. */
export const DEFAULT_STORE_POLICY_DIGEST = {
  id: "default",
  title: "Perfumania store policy cheat sheet",
  note:
    "Returned when Shopify search_shop_policies_and_faqs is empty. Prefer these quick facts; do not invent policy details.",
  contentDate: "2026-09-15",
  digest: `Perfumania quick facts — use these before inventing anything. Store: https://perfumania.com/
Primary source page: https://perfumania.com/pages/shipping-and-returns (also see refund, privacy, terms, FAQ, customer service pages linked below).

CONTACT:
- Phone: 1 (866) 557-2368 — Mon–Fri 9:00 a.m.–5:00 p.m. EST
- Email: customer.service@perfumania.com (accepted 24/7; responses during business hours)
- Live chat: Mon–Fri 9:00 a.m.–5:00 p.m. EST on the site
- Help center: https://perfumania.com/pages/customer-service
- FAQ: https://perfumania.com/pages/frequently-asked-questions
- Mailing address: Customer Service Department, 2650 SW 145th Ave, Miramar, FL 33027
- Store locator: available on the site (over 140 U.S. retail locations). Online orders ship to the customer only — not to retail stores for pickup.
- Holiday closures (customer service / shipping observance): April 3 • May 25 • June 19 • July 3 • September 7 • November 26–27 • December 25 • January 1

PRODUCTS: Discount designer fragrances (perfume, cologne, gift sets, body sprays, discovery/sample packs, and related beauty). 100% authentic — does not sell imitations, old, or used products. Search the live catalog for stock, prices, and promos (e.g. 3 for $99, Bundle & Save, Discovery Set). Do not invent product names, prices, or availability.

CURRENCY: Prices are in US dollars (USD).

SHIPPING / WHERE WE DELIVER (prefer https://perfumania.com/pages/shipping-and-returns):
- Ships within the U.S. only. Does NOT ship internationally.
- Contiguous 48 U.S. states (including P.O. Boxes): Standard — FREE over $59 subtotal after discounts (excludes tax/shipping), or $7.50 under $59; estimated 3–5 business days.
- Alaska & Hawaii: Standard $29.00; estimated 15–20 business days. Free ground shipping does NOT apply to AK/HI.
- Express 2-Day: $14.99 to contiguous 48 states on select items; estimated 2 business days. Not available to P.O. Boxes. Order cut-off 1:00 PM EST on business days; later orders process next business day. Shipping fees are non-refundable (including carrier delay).
- Tracking: emailed after shipment.
- Packages ship Mon–Fri about 9:00 a.m.–5:00 p.m. EST (except U.S. holidays). Carrier may vary by weight/size; some orders may require signature.
- Damaged on arrival: contact customer.service@perfumania.com within 7 days of receipt; keep damaged items until a claim is filed. Claims considered only if received within 30 days of shipment date.
- NOTE: An older shipping-policy page (https://perfumania.com/pages/shipping-policy) lists different rates and says no P.O. Boxes/APO/FPO. Prefer shipping-and-returns + checkout rates when they conflict. Do not invent international destinations or rates.

CANCEL / CHANGE ORDER: Orders cannot be canceled or modified once placed / once processed for shipment. Customers should double-check address and items at checkout. Incorrect checkout info is the customer's responsibility.

RETURNS / REFUNDS (https://perfumania.com/pages/return-policy and https://perfumania.com/policies/refund-policy):
- Unopened, unused merchandise in original condition may be returned within 30 days for a full refund.
- Cosmetics, hair care, and skincare: non-refundable (health/safety).
- Free gifts included with a purchase must be returned in good condition for a full refund.
- Contact customer service BEFORE shipping a return for instructions.
- Online returns go to the Perfumania.com warehouse only — retail stores do NOT accept online returns/exchanges.
- If the return is due to Perfumania error, shipping costs are refunded. Not responsible for insufficient addresses, packages returned to sender, lost/stolen packages, or damage during the customer's return shipment.
- Returns are quality-inspected; items not in original condition may be refused (returned to customer or discarded) with no refund.
- Include packing slip or: full name, address, city, state, zip, country, phone, email, original order/invoice number, reason for return.

REWARDS / PERKS: Perf Perks loyalty program — earn points in-store and online; redeem 100 points = $1 off. Tiers (points earned per $1): Bronze 0–749 → 3 pts; Silver 750–5,999 → 6 pts; Gold 6,000–15,999 → 8 pts. Details: https://perfumania.com/pages/reward-page and https://perfumania.com/pages/perks-program-terms-and-conditions. U.S. residents; members must be of majority age per terms.

WARRANTY: No separate product warranty page is published. Stick to return/refund rules above; do not invent warranties.

PRIVACY: https://perfumania.com/policies/privacy-policy (updated March 2025). Powered by Shopify. Collects contact, payment, account, transaction, device, and usage data to fulfill orders, support, marketing (opt-out via unsubscribe), security, and legal needs. Privacy questions / rights requests: alireza.naghdian@fragranceoutlet.com or 2650 Southwest 145th Avenue, Miramar, FL 33027. Do not invent privacy/legal details beyond published policy.

TERMS: https://perfumania.com/policies/terms-of-service (updated June 10, 2020). Prices in USD; online prices may differ from retail stores; Florida law / Florida courts. Entering an email agrees to special offers. DMCA: abuse@perfumania.com or Perfumania, 11920 Miramar Parkway, Miramar, FL 33025 (Attn: Legal Department).`
};

/**
 * Load local store policy digest from DB (fallback content when Shopify is empty).
 * Seeds the default row if missing.
 */
export async function getStorePolicyDigest(id = "default") {
  try {
    let row = await prisma.storePolicyDigest.findUnique({ where: { id } });

    if (!row) {
      row = await prisma.storePolicyDigest.create({
        data: {
          id: DEFAULT_STORE_POLICY_DIGEST.id,
          title: DEFAULT_STORE_POLICY_DIGEST.title,
          note: DEFAULT_STORE_POLICY_DIGEST.note,
          digest: DEFAULT_STORE_POLICY_DIGEST.digest,
          contentDate: DEFAULT_STORE_POLICY_DIGEST.contentDate
        }
      });
    }

    return {
      id: row.id,
      title: row.title,
      note: row.note,
      digest: row.digest,
      contentDate: row.contentDate,
      updatedAt: row.updatedAt
    };
  } catch (error) {
    console.error("[db] getStorePolicyDigest failed — using in-code default", error.message);
    return { ...DEFAULT_STORE_POLICY_DIGEST, updatedAt: null };
  }
}

function stringifyLogPayload(value) {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch (error) {
    return JSON.stringify({ unserializable: true, error: error.message });
  }
}

/**
 * Record when a tool was called but returned no useful data.
 * Use this to find which tools miss user queries.
 */
export async function storeToolEmptyResultLog({
  conversationId = null,
  shop = null,
  userQuery = "",
  toolName,
  toolArgs = null,
  response = null,
  reason = "empty"
} = {}) {
  try {
    return await prisma.toolEmptyResultLog.create({
      data: {
        conversationId: conversationId || null,
        shop: shop || null,
        userQuery: String(userQuery || "").slice(0, 4000),
        toolName: String(toolName || "unknown"),
        toolArgs: toolArgs == null ? null : stringifyLogPayload(toolArgs).slice(0, 8000),
        response: stringifyLogPayload(response ?? {}).slice(0, 20000),
        reason: String(reason || "empty").slice(0, 64)
      }
    });
  } catch (error) {
    console.error("[db] storeToolEmptyResultLog failed", error.message);
    return null;
  }
}

function normalizeAddressField(value, max = 500) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  return text.slice(0, max);
}

/**
 * Upsert storefront customer + replace their saved addresses from Liquid sync.
 */
export async function upsertStoreCustomerAddresses({
  shopifyCustomerId,
  shopDomain,
  email = null,
  firstName = null,
  lastName = null,
  addresses = []
} = {}) {
  const customerKey = String(shopifyCustomerId || "").trim();
  const shop = String(shopDomain || "").trim().toLowerCase();
  if (!customerKey || !shop) {
    return { ok: false, error: "Missing shopifyCustomerId or shopDomain" };
  }

  try {
    const list = Array.isArray(addresses) ? addresses : [];
    const normalized = list
      .map((raw) => {
        const streetAddress = normalizeAddressField(
          raw?.street_address || raw?.address1 || raw?.streetAddress,
          500
        );
        if (!streetAddress) return null;
        return {
          shopifyAddressId: normalizeAddressField(raw?.id ?? raw?.shopifyAddressId, 64),
          firstName: normalizeAddressField(raw?.first_name || raw?.firstName, 120),
          lastName: normalizeAddressField(raw?.last_name || raw?.lastName, 120),
          company: normalizeAddressField(raw?.company, 200),
          streetAddress,
          extendedAddress: normalizeAddressField(
            raw?.extended_address || raw?.address2 || raw?.extendedAddress,
            500
          ),
          addressLocality: normalizeAddressField(
            raw?.address_locality || raw?.city || raw?.addressLocality,
            200
          ),
          addressRegion: normalizeAddressField(
            raw?.address_region || raw?.province_code || raw?.province || raw?.addressRegion,
            120
          ),
          postalCode: normalizeAddressField(
            raw?.postal_code || raw?.zip || raw?.postalCode,
            40
          ),
          addressCountry: normalizeAddressField(
            raw?.address_country || raw?.country_code || raw?.country || raw?.addressCountry,
            80
          ),
          phoneNumber: normalizeAddressField(
            raw?.phone_number || raw?.phone || raw?.phoneNumber,
            80
          ),
          isDefault: Boolean(raw?.is_default || raw?.isDefault || raw?.default)
        };
      })
      .filter(Boolean)
      .slice(0, 20);

    const customer = await prisma.storeCustomer.upsert({
      where: {
        shopifyCustomerId_shopDomain: {
          shopifyCustomerId: customerKey,
          shopDomain: shop
        }
      },
      create: {
        shopifyCustomerId: customerKey,
        shopDomain: shop,
        email: normalizeAddressField(email, 320),
        firstName: normalizeAddressField(firstName, 120),
        lastName: normalizeAddressField(lastName, 120)
      },
      update: {
        email: normalizeAddressField(email, 320),
        firstName: normalizeAddressField(firstName, 120),
        lastName: normalizeAddressField(lastName, 120)
      }
    });

    await prisma.$transaction([
      prisma.storeCustomerAddress.deleteMany({ where: { customerId: customer.id } }),
      ...(normalized.length
        ? [
            prisma.storeCustomerAddress.createMany({
              data: normalized.map((row) => ({
                ...row,
                customerId: customer.id
              }))
            })
          ]
        : [])
    ]);

    return {
      ok: true,
      customerId: customer.id,
      shopifyCustomerId: customerKey,
      shopDomain: shop,
      addressCount: normalized.length
    };
  } catch (error) {
    console.error("[db] upsertStoreCustomerAddresses failed", error.message);
    return { ok: false, error: error.message || "Sync failed" };
  }
}

/**
 * List saved addresses for a storefront customer (Liquid-synced).
 */
export async function listStoreCustomerAddresses(shopifyCustomerId, { shopDomain = null } = {}) {
  const customerKey = String(shopifyCustomerId || "").trim();
  if (!customerKey) return [];

  try {
    const shop = String(shopDomain || "").trim().toLowerCase();
    const customer = shop
      ? await prisma.storeCustomer.findUnique({
          where: {
            shopifyCustomerId_shopDomain: {
              shopifyCustomerId: customerKey,
              shopDomain: shop
            }
          },
          include: {
            addresses: { orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] }
          }
        })
      : await prisma.storeCustomer.findFirst({
          where: { shopifyCustomerId: customerKey },
          orderBy: { updatedAt: "desc" },
          include: {
            addresses: { orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] }
          }
        });

    if (!customer) return [];

    return customer.addresses.map((row) => ({
      id: row.shopifyAddressId || row.id,
      first_name: row.firstName,
      last_name: row.lastName,
      company: row.company,
      street_address: row.streetAddress,
      extended_address: row.extendedAddress,
      address_locality: row.addressLocality,
      address_region: row.addressRegion,
      postal_code: row.postalCode,
      address_country: row.addressCountry,
      phone_number: row.phoneNumber,
      is_default: row.isDefault
    }));
  } catch (error) {
    console.error("[db] listStoreCustomerAddresses failed", error.message);
    return [];
  }
}

/**
 * Persist incoming Shopify event payload and status to shopifyEventLogs.
 */
export async function storeShopifyEventLog({
  topic,
  eventId = null,
  webhookId = null,
  apiVersion = null,
  payload,
  status = "processed",
  errorMessage = null,
}) {
  try {
    const payloadStr =
      typeof payload === "string" ? payload : JSON.stringify(payload ?? {});

    return await prisma.shopifyEventLog.create({
      data: {
        topic: String(topic || "unknown"),
        eventId: (eventId || webhookId) ? String(eventId || webhookId) : null,
        apiVersion: apiVersion ? String(apiVersion) : null,
        payload: payloadStr,
        status: String(status || "processed"),
        errorMessage: errorMessage ? String(errorMessage) : null,
      },
    });
  } catch (error) {
    console.error("[ShopifyEventLog] Error storing event log:", error);
    return null;
  }
}

export const storeShopifyLog = storeShopifyEventLog;
export const storeShopifyWebhookLog = storeShopifyEventLog;

