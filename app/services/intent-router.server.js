/**
 * Intent router / supervisor (LLM-only).
 *
 * Every turn is classified by the LLM classifier — no regex intent matching.
 * On classifier failure, default to browse tools (shopping-bot safe default).
 */

import AppConfig from "./config.server.js";
import { classifyIntentWithLlm } from "./intent-classifier.server.js";

export const INTENTS = Object.freeze({
  GREETING: "greeting",
  BROWSE: "browse",
  CART: "cart",
  SHIPPING: "shipping",
  POLICY: "policy",
  ORDERS: "orders",
  GENERAL: "general"
});

/** Tool names allowed per intent. */
const INTENT_TOOL_ALLOWLIST = Object.freeze({
  [INTENTS.GREETING]: [],
  [INTENTS.BROWSE]: [
    "search_product",
    "get_product_details"
  ],
  [INTENTS.CART]: [
    "add_to_cart",
    "remove_from_cart",
    "update_cart_items",
    "get_my_cart",
    "clear_my_cart",
    "apply_discount_code",
    "search_product",
    "get_product_details"
  ],
  [INTENTS.SHIPPING]: [
    "set_cart_shipping",
    "remove_cart_shipping",
    "get_my_cart",
    "get_customer_addresses",
    "apply_discount_code"
  ],
  [INTENTS.POLICY]: [
    "search_articles_faqs_about_contact_and_policies",
    "search_articles_faqs_about_contact_and_policie",
    "search_store_policies"
  ],
  [INTENTS.ORDERS]: [
    "get_order",
    "get_order_status",
    "get_most_recent_order_status"
  ]
});

const MODE_HINTS = Object.freeze({
  [INTENTS.GREETING]:
    "Mode: greeting. No tools. Say hi back warmly, then offer brief help.",
  [INTENTS.BROWSE]:
    "Mode: browse. Use search_product / get_product_details. Follow those tool schemas for filters, notes, and details.",
  [INTENTS.CART]:
    "Mode: cart. Use cart tools. Add only on a clear add/buy request. Use search_product only if they want another product first.",
  [INTENTS.SHIPPING]:
    "Mode: shipping. Use shipping/address tools. Ask only for missing fields from tool issues[] — never invent name or phone.",
  [INTENTS.POLICY]:
    "Mode: policy. Call search_articles_faqs_about_contact_and_policies ONCE with their full wording (e.g. shipping and return together). Do not invent store facts.",
  [INTENTS.ORDERS]:
    "Mode: orders. Use order status tools. Do not browse the catalog unless they ask for products.",
  [INTENTS.GENERAL]:
    "Mode: multi-step. Only the tools for this ask are available — use the smallest set that completes it."
});

const BROWSE_DEFAULT = Object.freeze({
  intent: INTENTS.BROWSE,
  matched: [INTENTS.BROWSE],
  toolIntents: [INTENTS.BROWSE],
  reason: "llm_fallback_browse",
  source: "fallback"
});

/**
 * Union allowlists for one or more intents.
 * @param {string[]} intents
 * @returns {Set<string>}
 */
export function allowlistForIntents(intents = []) {
  const names = (intents || []).filter((name) => name && name !== INTENTS.GENERAL);
  if (names.length === 0) {
    return new Set(INTENT_TOOL_ALLOWLIST[INTENTS.BROWSE]);
  }

  const allowed = new Set();
  for (const intent of names) {
    const list = INTENT_TOOL_ALLOWLIST[intent];
    if (!list) continue;
    for (const toolName of list) allowed.add(toolName);
  }
  return allowed;
}

/**
 * @param {Array<{ name?: string }>} tools
 * @param {string} intent
 * @param {string[]} [toolIntents]
 */
export function filterToolsForIntent(
  tools = [],
  intent = INTENTS.BROWSE,
  toolIntents = null
) {
  const intents =
    Array.isArray(toolIntents) && toolIntents.length > 0
      ? toolIntents
      : [intent];

  if (intents.length === 1 && intents[0] === INTENTS.GREETING) {
    return [];
  }

  const allowed = allowlistForIntents(intents);
  return (tools || []).filter((tool) => allowed.has(tool?.name));
}

export function buildIntentModeHint(intent = INTENTS.BROWSE, matched = []) {
  let content = MODE_HINTS[intent] || MODE_HINTS[INTENTS.GENERAL];
  if (intent === INTENTS.GENERAL && matched.length > 0) {
    content = `Mode: multi-step (${matched.join(" + ")}). Only those tools are available — complete the ask with the smallest set.`;
  }
  return content ? `### Intent Router:\n${content}` : "";
}

export function isIntentRouterEnabled() {
  return AppConfig.chat?.intentRouterEnabled !== false;
}

/**
 * LLM-only classification. No regex.
 * @param {string} userMessage
 * @param {{ recentContext?: string, conversationId?: string|null }} [options]
 */
export async function classifyIntentWithSupervisor(userMessage = "", options = {}) {
  const llm = await classifyIntentWithLlm(userMessage, {
    recentContext: options.recentContext,
    conversationId: options.conversationId
  });

  if (!llm?.intent) {
    return { ...BROWSE_DEFAULT };
  }

  if (llm.intent === INTENTS.GENERAL) {
    const secondary = Array.isArray(llm.secondary)
      ? llm.secondary.filter((name) => name && name !== INTENTS.GENERAL)
      : [];
    const toolIntents =
      secondary.length > 0 ? secondary : [INTENTS.BROWSE, INTENTS.CART];
    return {
      intent: INTENTS.GENERAL,
      matched: toolIntents,
      toolIntents,
      reason: "llm_general",
      source: "llm"
    };
  }

  const toolIntents = [llm.intent];
  if (Array.isArray(llm.secondary)) {
    for (const extra of llm.secondary) {
      if (
        extra &&
        extra !== INTENTS.GENERAL &&
        !toolIntents.includes(extra)
      ) {
        toolIntents.push(extra);
      }
    }
  }

  return {
    intent: toolIntents.length > 1 ? INTENTS.GENERAL : llm.intent,
    matched: toolIntents,
    toolIntents,
    reason: "llm",
    source: "llm"
  };
}

/**
 * Full router step for a chat turn (LLM classifier only).
 */
export async function routeChatTurn({
  userMessage = "",
  tools = [],
  recentContext = "",
  conversationId = null
} = {}) {
  if (!isIntentRouterEnabled()) {
    return {
      intent: INTENTS.GENERAL,
      matched: [INTENTS.GENERAL],
      toolIntents: [INTENTS.GENERAL],
      reason: "disabled",
      source: "disabled",
      tools,
      modeHint: "",
      enabled: false
    };
  }

  const classification = await classifyIntentWithSupervisor(userMessage, {
    recentContext,
    conversationId
  });
  const scopedTools = filterToolsForIntent(
    tools,
    classification.intent,
    classification.toolIntents
  );

  return {
    ...classification,
    tools: scopedTools,
    modeHint: buildIntentModeHint(classification.intent, classification.matched),
    enabled: true
  };
}

export default {
  INTENTS,
  classifyIntentWithSupervisor,
  allowlistForIntents,
  filterToolsForIntent,
  buildIntentModeHint,
  isIntentRouterEnabled,
  routeChatTurn
};
