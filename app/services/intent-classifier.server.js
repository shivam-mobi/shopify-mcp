/**
 * LLM intent classifier for the supervisor / router.
 * Small non-streaming call → one of: greeting|browse|cart|shipping|policy|orders|general
 * Falls back to null so the regex router can decide.
 * Request/response are stored in LlmRequestLog (provider: *-intent-router).
 */

import OpenAI from "openai";
import { Anthropic } from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";
import AppConfig, { getLlmProviderConfig } from "./config.server.js";
import { storeLlmRequestLog } from "../db.server.js";

const VALID_INTENTS = new Set([
  "greeting",
  "browse",
  "cart",
  "shipping",
  "policy",
  "orders",
  "general"
]);

const CLASSIFIER_SYSTEM = `You are the intent router for Perfumania's shopping chatbot AIRA.
Classify ONLY the shopper's current message into exactly one primary intent. Do not use earlier turns.

Intents:
- greeting: hi/hello only, no product/cart ask
- browse: find products, deals, scents, brands, recommendations, compare, show more
- cart: add/remove/update cart, show cart, checkout, discount codes
- shipping: set/clear shipping address, saved addresses, address details
- policy: store policies, FAQs, authenticity, shipping countries, contact, rewards, fragrance guides
- orders: order status, tracking
- general: this one message needs more than one capability (e.g. find a product AND add to cart)

Rules:
- "best deals", "products", perfume/scent asks → browse
- "do you ship to X" / return policy / shipping policy → policy (not shipping)
- Shipping address entry → shipping
- Reply with JSON only: {"intent":"<one>","secondary":[]}
- secondary stays [] unless this same message clearly needs another intent`;

/**
 * @returns {boolean}
 */
export function isLlmIntentClassifierEnabled() {
  return AppConfig.chat?.intentRouterEnabled !== false;
}

function classifierModel(providerName) {
  const override = String(process.env.INTENT_ROUTER_MODEL || "").trim();
  if (override) return override;
  return getLlmProviderConfig(providerName).model;
}

function extractJsonObject(text = "") {
  const raw = String(text || "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

function normalizeClassification(parsed) {
  if (!parsed || typeof parsed !== "object") return null;
  const intent = String(parsed.intent || "")
    .trim()
    .toLowerCase();
  if (!VALID_INTENTS.has(intent)) return null;

  const secondary = Array.isArray(parsed.secondary)
    ? parsed.secondary
        .map((value) => String(value || "").trim().toLowerCase())
        .filter((value) => VALID_INTENTS.has(value) && value !== intent)
    : [];

  return { intent, secondary };
}

function getLlmStatusCode(error) {
  const code = error?.status || error?.statusCode || error?.response?.status;
  return Number.isInteger(code) ? code : 0;
}

async function classifyWithOpenAI(userMessage, recentContext = "", conversationId = null) {
  const providerConfig = getLlmProviderConfig("openai");
  const apiKey = process.env[providerConfig.apiKeyEnv];
  if (!apiKey) return null;

  const openai = new OpenAI({ apiKey });
  // Intent is decided from this message alone; recentContext is ignored on purpose.
  const userContent = userMessage;

  const request = {
    model: classifierModel("openai"),
    temperature: 0,
    max_tokens: 60,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: CLASSIFIER_SYSTEM },
      { role: "user", content: userContent }
    ]
  };

  try {
    const response = await openai.chat.completions.create(request);
    await storeLlmRequestLog({
      provider: "openai-intent-router",
      statusCode: 200,
      conversationId,
      request,
      response
    });

    return normalizeClassification(
      extractJsonObject(response.choices?.[0]?.message?.content || "")
    );
  } catch (error) {
    await storeLlmRequestLog({
      provider: "openai-intent-router",
      statusCode: getLlmStatusCode(error),
      conversationId,
      request,
      response: { error: error?.message || String(error) }
    });
    throw error;
  }
}

async function classifyWithGemini(userMessage, recentContext = "", conversationId = null) {
  const providerConfig = getLlmProviderConfig("gemini");
  const apiKey = process.env[providerConfig.apiKeyEnv];
  if (!apiKey) return null;

  const ai = new GoogleGenAI({ apiKey });
  const userContent = userMessage;

  const request = {
    model: classifierModel("gemini"),
    contents: [{ role: "user", parts: [{ text: userContent }] }],
    config: {
      systemInstruction: CLASSIFIER_SYSTEM,
      maxOutputTokens: 60,
      temperature: 0,
      responseMimeType: "application/json"
    }
  };

  try {
    const response = await ai.models.generateContent(request);
    await storeLlmRequestLog({
      provider: "gemini-intent-router",
      statusCode: 200,
      conversationId,
      request,
      response
    });

    const text =
      typeof response?.text === "string"
        ? response.text
        : response?.candidates?.[0]?.content?.parts
            ?.map((part) => part?.text || "")
            .join("") || "";

    return normalizeClassification(extractJsonObject(text));
  } catch (error) {
    await storeLlmRequestLog({
      provider: "gemini-intent-router",
      statusCode: getLlmStatusCode(error),
      conversationId,
      request,
      response: { error: error?.message || String(error) }
    });
    throw error;
  }
}

async function classifyWithClaude(userMessage, recentContext = "", conversationId = null) {
  const providerConfig = getLlmProviderConfig("claude");
  const apiKey = process.env[providerConfig.apiKeyEnv];
  if (!apiKey) return null;

  const anthropic = new Anthropic({ apiKey });
  const userContent = userMessage;

  const request = {
    model: classifierModel("claude"),
    max_tokens: 60,
    temperature: 0,
    system: CLASSIFIER_SYSTEM,
    messages: [{ role: "user", content: userContent }]
  };

  try {
    const response = await anthropic.messages.create(request);
    await storeLlmRequestLog({
      provider: "claude-intent-router",
      statusCode: 200,
      conversationId,
      request,
      response
    });

    const text = (response.content || [])
      .filter((block) => block?.type === "text")
      .map((block) => block.text)
      .join("");

    return normalizeClassification(extractJsonObject(text));
  } catch (error) {
    await storeLlmRequestLog({
      provider: "claude-intent-router",
      statusCode: getLlmStatusCode(error),
      conversationId,
      request,
      response: { error: error?.message || String(error) }
    });
    throw error;
  }
}

/**
 * @param {string} userMessage
 * @param {{ recentContext?: string, timeoutMs?: number, conversationId?: string|null }} [options]
 * @returns {Promise<{ intent: string, secondary: string[], source: "llm" }|null>}
 */
export async function classifyIntentWithLlm(userMessage = "", options = {}) {
  if (!isLlmIntentClassifierEnabled()) return null;

  const message = String(userMessage || "").trim();
  if (!message) return null;

  const timeoutMs = Number(
    options.timeoutMs || AppConfig.chat?.intentRouterLlmTimeoutMs || 4000
  );
  const recentContext = String(options.recentContext || "").trim();
  const conversationId = options.conversationId || null;
  const provider = AppConfig.api.provider;

  const run = async () => {
    if (provider === "openai") {
      return classifyWithOpenAI(message, recentContext, conversationId);
    }
    if (provider === "claude") {
      return classifyWithClaude(message, recentContext, conversationId);
    }
    return classifyWithGemini(message, recentContext, conversationId);
  };

  try {
    const result = await Promise.race([
      run(),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("intent classifier timeout")), timeoutMs);
      })
    ]);

    if (!result?.intent) return null;
    return { ...result, source: "llm" };
  } catch (error) {
    console.warn(
      "[intent-classifier] LLM classify failed, using regex fallback:",
      error?.message || error
    );
    return null;
  }
}

export default {
  isLlmIntentClassifierEnabled,
  classifyIntentWithLlm
};
