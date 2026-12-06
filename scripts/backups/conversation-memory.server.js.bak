/**
 * Running shopper memory for a conversation.
 * Updated by a small separate LLM call after each turn, so the chat reply never has to carry it.
 *
 * Each update sends: previous memory + only messages not yet folded into that memory.
 */
import OpenAI from "openai";
import { storeLlmRequestLog } from "../db.server";
import { getLlmProviderConfig } from "./config.server";

const MEMORY_MAX_TOKENS = 250;
const ENTRY_MAX_CHARS = 400;
const MAX_NEW_ENTRIES = 20;

const MEMORY_INSTRUCTION =
  "You keep the full running memory of a perfume-store shopper for the assistant's next turns. " +
  "This is the only record of earlier searches and preferences once old chat messages are trimmed, so include them. " +
  "You receive the current memory plus only NEW messages that are not in that memory yet. " +
  "Merge them into an updated memory in 2-5 sentences: who it is for (gender / recipient), brands, budget, " +
  "liked and disliked scents or notes, searches made (query / filters / sort when useful), products shown or added to cart, " +
  "and any open question. Keep earlier facts that still apply; replace ones the shopper changed. Return only the memory text.";

let client = null;

function openaiClient() {
  if (!process.env.OPENAI_API_KEY) return null;
  client = client || new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return client;
}

/** Older memories were stored with <memory> tags from the chat reply. */
function withoutMemoryTags(text) {
  return String(text || "")
    .replace(/<\/?memory[^>]*>/gi, "")
    .trim();
}

function clip(text, max) {
  const value = String(text || "").trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** Text of an assistant message (string or content blocks). */
export function assistantText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join(" ")
    .trim();
}

function parseContent(content) {
  if (content == null) return content;
  if (typeof content !== "string") return content;
  try {
    return JSON.parse(content);
  } catch {
    return content;
  }
}

function toolCallEntries(content) {
  const entries = [];
  if (Array.isArray(content?.tool_calls)) {
    for (const call of content.tool_calls) {
      const name = call?.function?.name || call?.name || "";
      let input = call?.function?.arguments ?? call?.input ?? {};
      if (typeof input === "string") {
        try {
          input = JSON.parse(input);
        } catch {
          input = { raw: clip(input, 120) };
        }
      }
      if (name) entries.push({ role: "tool_call", name, input });
    }
  }
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === "tool_use" && block.name) {
        entries.push({ role: "tool_call", name: block.name, input: block.input || {} });
      }
    }
  }
  return entries;
}

/**
 * Compact DB / in-memory messages into short entries for the memory LLM.
 * @param {Array<{ id?: string, role: string, content: any }>} messages
 */
export function compactMessagesForMemory(messages = []) {
  const entries = [];
  for (const message of messages) {
    if (!message?.role) continue;
    const content = parseContent(message.content);
    if (message.role === "user") {
      const text = typeof content === "string" ? content : assistantText(content);
      const clipped = clip(text, ENTRY_MAX_CHARS);
      if (clipped) entries.push({ role: "user", text: clipped });
      continue;
    }
    if (message.role === "assistant") {
      for (const call of toolCallEntries(content)) entries.push(call);
      const text = assistantText(content);
      const clipped = clip(text, ENTRY_MAX_CHARS);
      if (clipped) entries.push({ role: "assistant", text: clipped });
      continue;
    }
    if (message.role === "tool") {
      // Tool payloads are huge product JSON; skip body, the tool_call args already capture intent.
      continue;
    }
  }
  return entries.slice(-MAX_NEW_ENTRIES);
}

/**
 * Messages after the last one already included in shopper memory.
 * @param {Array<{ id: string }>} messages ordered oldest → newest
 * @param {string|null} throughMessageId
 */
export function messagesNotInMemory(messages = [], throughMessageId = null) {
  if (!throughMessageId) return messages;
  const index = messages.findIndex((message) => message.id === throughMessageId);
  if (index < 0) return messages;
  return messages.slice(index + 1);
}

/**
 * @param {{ conversationId?: string, previous?: string|null,
 *   newMessages?: Array<{ id?: string, role: string, content: any }> }} args
 * @returns {Promise<{ memory: string|null, throughMessageId: string|null }>}
 */
export async function updateShopperMemory({ conversationId = null, previous = null, newMessages = [] }) {
  const openai = openaiClient();
  const compact = compactMessagesForMemory(newMessages);
  const throughMessageId = [...newMessages].reverse().find((message) => message?.id)?.id || null;

  if (!openai) return { memory: previous, throughMessageId };
  if (!compact.length) return { memory: previous, throughMessageId };

  const request = {
    model: getLlmProviderConfig("openai").model,
    max_tokens: MEMORY_MAX_TOKENS,
    temperature: 0,
    messages: [
      { role: "system", content: MEMORY_INSTRUCTION },
      {
        role: "user",
        content: JSON.stringify({
          current_memory: withoutMemoryTags(previous),
          new_messages: compact
        })
      }
    ]
  };

  try {
    const response = await openai.chat.completions.create(request);
    storeLlmRequestLog({ request, response, statusCode: 200, provider: "openai-memory", conversationId }).catch(() => {});
    const memory = withoutMemoryTags(response.choices?.[0]?.message?.content);
    return { memory: memory || previous, throughMessageId };
  } catch (error) {
    storeLlmRequestLog({
      request,
      response: { error: error?.message || String(error) },
      statusCode: error?.status || 500,
      provider: "openai-memory",
      conversationId
    }).catch(() => {});
    throw error;
  }
}
