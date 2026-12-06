/**
 * Verifies fuzzy search results with a small LLM call. The model only returns which numbered
 * candidates match what the shopper named; the caller keeps exactly those products. Returns
 * null when the call fails, so the caller can fall back to showing nothing.
 */
import OpenAI from "openai";
import { storeLlmRequestLog } from "../../db.server.js";
import { getLlmProviderConfig } from "../config.server.js";

const JUDGE_TIMEOUT_MS = 8000;
const JUDGE_MAX_TOKENS = 300;
const DESCRIPTION_CHARS = 160;

const JUDGE_SYSTEM = [
  "You check fragrance search results for Perfumania.",
  "You get the shopper's message, the search words that were used, and numbered candidate products.",
  "Keep a candidate only if it clearly matches what the shopper named: brand, product line, scent or product type.",
  "Use each candidate's notes, family, scent type and description to judge scent, mood, season and occasion requests.",
  "Drop candidates that only share generic words such as 'fresh', 'men', or 'cologne'.",
  'Reply with JSON only: {"keep":[<candidate numbers>],"reason":"<short reason>"}. Use an empty list when none match.',
].join("\n");

function describeCandidate(product, number) {
  const prices = (product.variants || [])
    .map((variant) => Number(variant.price?.amount) / 100)
    .filter((amount) => Number.isFinite(amount) && amount > 0);
  const from = prices.length ? `$${Math.min(...prices).toFixed(2)}` : "n/a";
  const type = product.productType || product.product_type || "unknown";
  const notes = [product.key_notes, product.top_notes, product.middle_notes, product.base_notes]
    .filter(Boolean)
    .join(", ");
  const description = String(product.description || "").replace(/\s+/g, " ").trim().slice(0, DESCRIPTION_CHARS);
  const parts = [
    `${number}. ${product.title}`,
    `brand: ${product.brand || "unknown"}`,
    `gender: ${product.gender || "unknown"}`,
    `type: ${type}`,
    product.fragrance_family && `family: ${product.fragrance_family}`,
    product.scent_type && `scent type: ${product.scent_type}`,
    notes && `notes: ${notes}`,
    description && `description: ${description}`,
    `from ${from}`,
  ];
  return parts.filter(Boolean).join(" | ");
}

function parseJudgeReply(raw) {
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const match = String(raw || "").match(/\{[\s\S]*\}/);
    if (match) {
      try {
        parsed = JSON.parse(match[0]);
      } catch {
        parsed = null;
      }
    }
  }
  return parsed && Array.isArray(parsed.keep) ? parsed : null;
}

/**
 * @param {{ shopperMessage?: string, query?: string, applied?: object, candidates: object[], conversationId?: string|null }} input
 * @returns {Promise<{ keep: Set<number>, reason: string } | null>} keep holds 0-based candidate indexes
 */
export async function judgeSearchCandidates({ shopperMessage, query, applied, candidates, conversationId = null }) {
  if (!candidates?.length) return null;
  const providerConfig = getLlmProviderConfig("openai");
  const apiKey = process.env[providerConfig.apiKeyEnv] || process.env.OPENAI_API_KEY;
  if (!apiKey) return null;

  const request = {
    model: providerConfig.model,
    temperature: 0,
    max_tokens: JUDGE_MAX_TOKENS,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: JUDGE_SYSTEM },
      {
        role: "user",
        content:
          `SHOPPER MESSAGE:\n${shopperMessage || "(none)"}\n\n` +
          `SEARCH WORDS: ${query || "(none)"}\n` +
          `FILTERS: ${JSON.stringify(applied || {})}\n\n` +
          `CANDIDATES:\n${candidates.map((product, i) => describeCandidate(product, i + 1)).join("\n")}`,
      },
    ],
  };

  try {
    const openai = new OpenAI({ apiKey });
    const response = await openai.chat.completions.create(request, { timeout: JUDGE_TIMEOUT_MS });
    storeLlmRequestLog({
      provider: "openai-search-judge",
      statusCode: 200,
      conversationId,
      request,
      response,
    }).catch(() => {});

    const parsed = parseJudgeReply(response.choices?.[0]?.message?.content || "");
    if (!parsed) return null;

    const keep = new Set(
      parsed.keep
        .map(Number)
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= candidates.length)
        .map((n) => n - 1)
    );
    return { keep, reason: String(parsed.reason || "").slice(0, 200) };
  } catch (error) {
    storeLlmRequestLog({
      provider: "openai-search-judge",
      statusCode: error?.status || 500,
      conversationId,
      request,
      response: { error: error?.message || String(error) },
    }).catch(() => {});
    console.error("[search-judge] failed", error?.message || error);
    return null;
  }
}
