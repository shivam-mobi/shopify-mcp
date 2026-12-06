/**
 * Local store policy digest and Vector Knowledge Base search tool.
 * Searches knowledgeChunks (articles, blog posts, pages, policies, FAQs)
 * using OpenAI vector embeddings and cosine similarity.
 * Falls back to StorePolicyDigest DB table if no strong vector match.
 *
 * Paint N Pour approach: raw docs stay out of the main chat prompt. A small
 * summarizer LLM turns retrieved chunks into a short grounded answer first.
 */
import OpenAI from "openai";
import prisma, {
  getStorePolicyDigest,
  DEFAULT_STORE_POLICY_DIGEST,
  storeLlmRequestLog,
} from "../db.server.js";
import { getLlmProviderConfig } from "./config.server.js";
import { generateEmbedding, dotProduct } from "./embeddings.server.js";

export const STORE_POLICY_TOOL_NAME = "search_articles_faqs_about_contact_and_policies";
export const STORE_POLICY_TOOL_NAME_ALT = "search_articles_faqs_about_contact_and_policie";
export const SHOPIFY_POLICY_TOOL_NAME = "search_shop_policies_and_faqs";
export const LEGACY_STORE_POLICY_TOOL_NAME = "search_store_policies";

const KNOWLEDGE_TOOL_NAMES = new Set([
  STORE_POLICY_TOOL_NAME,
  STORE_POLICY_TOOL_NAME_ALT,
  LEGACY_STORE_POLICY_TOOL_NAME,
  SHOPIFY_POLICY_TOOL_NAME,
]);

const SHOPIFY_POLICY_TOOL_NAMES = new Set([SHOPIFY_POLICY_TOOL_NAME]);

/** Drop knowledge heading/body below this score. */
const MIN_KB_SIMILARITY_FOR_LLM = 0.5;
/** Max chars of each retrieved chunk sent to the summarizer (not to the main chat). */
const SUMMARIZER_DOC_MAX_CHARS = 1800;
const SUMMARIZER_MAX_TOKENS = 400;
const FALLBACK_SNIPPET_CHARS = 450;

const CONTACT = {
  store_url: "https://perfumania.com/",
  email: "customer.service@perfumania.com",
  phone: "1 (866) 557-2368",
};

function clampSimilarityUnit(score) {
  const n = Number(score);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(1, n);
}

function clipText(text, max) {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  if (!value) return "";
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

const VECTOR_KB_INSTRUCTION =
  "Answer ONLY from the answer field. Do NOT invent policy details. " +
  "Keep the reply short. " +
  "Perfumania products are 100% authentic designer fragrances. " +
  "For additional support, share our Perfumania Customer Care team " +
  `([${CONTACT.email}](mailto:${CONTACT.email}) or [${CONTACT.phone}](tel:18665572368)).`;

const NO_MATCH_INSTRUCTION =
  "No grounded store-policy answer was found. Say you do not have that detail in one short sentence, " +
  `then share Customer Care ([${CONTACT.email}](mailto:${CONTACT.email}) or [${CONTACT.phone}](tel:18665572368)). ` +
  "Do NOT invent shipping, return, or policy facts.";

/** Main chat needs a string answer — never "[object Object]". */
function normalizeKnowledgeAnswer(raw) {
  if (raw == null) return "";
  if (typeof raw === "string") return raw.trim();
  try {
    return typeof raw === "object" ? JSON.stringify(raw) : String(raw).trim();
  } catch {
    return "";
  }
}

/**
 * Paint N Pour-style knowledge compress: question + retrieved docs → short answer for the main LLM.
 * @param {string} query
 * @param {Array<{ heading?: string, body: string, similarity?: number }>} docs
 * @param {string|null} conversationId
 */
async function summarizeKnowledgeForAgent(query, docs, conversationId = null) {
  const providerConfig = getLlmProviderConfig("openai");
  const apiKey = process.env[providerConfig.apiKeyEnv] || process.env.OPENAI_API_KEY;
  if (!apiKey || !docs.length) return null;

  const docBlocks = docs.map((doc, index) => {
    const score =
      doc.similarity != null && Number.isFinite(Number(doc.similarity))
        ? ` similarity=${Number(doc.similarity).toFixed(4)}`
        : "";
    return (
      `DOC ${index + 1}${score}\n` +
      `heading: ${doc.heading || "Knowledge"}\n` +
      `body:\n${clipText(doc.body, SUMMARIZER_DOC_MAX_CHARS)}`
    );
  });

  const system = [
    "You answer Perfumania store questions using ONLY the provided knowledge docs.",
    "Never invent shipping countries, return windows, prices, phone numbers, or any fact not explicitly in the docs.",
    "If the docs do not contain the exact fact needed, escalate.",
    "Return ONLY valid JSON with keys: answer, escalate, escalate_reason.",
    "answer: a single short plain-text string of chat-ready facts (no greeting, no markdown dump, no nested JSON object). null when escalate is true.",
    "escalate: true when you cannot ground the exact answer; false when answer is grounded.",
    "escalate_reason: short reason when escalate is true; null otherwise.",
    "Prefer exact concrete facts (windows, fees, US-only shipping, contacts) when present.",
  ].join("\n");

  const request = {
    model: providerConfig.model,
    temperature: 0.1,
    max_tokens: SUMMARIZER_MAX_TOKENS,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: system },
      {
        role: "user",
        content: `CUSTOMER QUESTION:\n${query}\n\nKNOWLEDGE DOCS:\n${docBlocks.join("\n\n---\n\n")}`,
      },
    ],
  };

  try {
    const openai = new OpenAI({ apiKey });
    const response = await openai.chat.completions.create(request);
    storeLlmRequestLog({
      provider: "openai-knowledge-summary",
      statusCode: 200,
      conversationId,
      request,
      response,
    }).catch(() => {});

    const raw = response.choices?.[0]?.message?.content || "";
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const match = raw.match(/\{[\s\S]*\}/);
      if (match) {
        try {
          parsed = JSON.parse(match[0]);
        } catch {
          parsed = null;
        }
      }
    }
    if (!parsed || typeof parsed !== "object") return null;

    const escalate = Boolean(parsed.escalate);
    const answer = normalizeKnowledgeAnswer(parsed.answer);
    const reason = String(parsed.escalate_reason || "").trim();
    if (!answer || escalate) {
      return {
        escalate: true,
        answer: null,
        escalate_reason: reason || "Docs do not contain the exact answer",
      };
    }
    return { escalate: false, answer, escalate_reason: null };
  } catch (error) {
    storeLlmRequestLog({
      provider: "openai-knowledge-summary",
      statusCode: error?.status || 500,
      conversationId,
      request,
      response: { error: error?.message || String(error) },
    }).catch(() => {});
    console.error("[store-policies] knowledge summarizer failed", error?.message || error);
    return null;
  }
}

function compactPolicyPayload({ query, topic, source, docs, summary, conversationId }) {
  if (summary?.answer && !summary.escalate) {
    return {
      success: true,
      found: true,
      source,
      query: String(query || "").trim(),
      topic: topic || null,
      answer: summary.answer,
      docs_used: docs.length,
      contact: CONTACT,
      instruction: VECTOR_KB_INSTRUCTION,
    };
  }

  if (summary?.escalate) {
    return {
      success: true,
      found: false,
      source,
      query: String(query || "").trim(),
      topic: topic || null,
      answer: null,
      reason: summary.escalate_reason,
      contact: CONTACT,
      instruction: NO_MATCH_INSTRUCTION,
    };
  }

  // Summarizer unavailable: tiny snippets only (never full chunk bodies).
  return {
    success: true,
    found: true,
    source,
    query: String(query || "").trim(),
    topic: topic || null,
    answer: null,
    snippets: docs.slice(0, 2).map((doc) => ({
      heading: doc.heading || "Knowledge",
      body: clipText(doc.body, FALLBACK_SNIPPET_CHARS),
      similarity: doc.similarity ?? null,
    })),
    contact: CONTACT,
    instruction:
      "Answer ONLY from snippets. Keep the reply short. Do NOT invent details. " +
      `If unclear, share Customer Care ([${CONTACT.email}](mailto:${CONTACT.email}) or [${CONTACT.phone}](tel:18665572368)).`,
  };
}

function toolResult(data) {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data),
      },
    ],
    structuredContent: typeof data === "object" ? data : undefined,
  };
}

function toolError(message) {
  return toolResult({
    success: false,
    error: true,
    message: String(message || "Store policy search failed."),
  });
}

/**
 * Search the vector knowledge base first, then fallback to local policy digest.
 */
export async function searchStorePolicies(
  { query = "", topic = null } = {},
  conversationIdOrOptions = null,
  optionalMessageId = null
) {
  let conversationId = null;
  let messageId = null;
  let userMessage = null;
  if (typeof conversationIdOrOptions === "object" && conversationIdOrOptions !== null) {
    conversationId = conversationIdOrOptions.conversationId || null;
    messageId = conversationIdOrOptions.messageId || null;
    userMessage = conversationIdOrOptions.userMessage || null;
  } else {
    conversationId = conversationIdOrOptions;
    messageId = optionalMessageId;
  }

  let matchedChunks = [];

  const effectiveQuery = String(
    userMessage && query && !userMessage.toLowerCase().includes(query.toLowerCase())
      ? `${query} ${userMessage}`
      : query || userMessage || ""
  ).trim();

  if (effectiveQuery) {
    try {
      const queryEmbedding = await generateEmbedding(effectiveQuery);

      if (queryEmbedding) {
        const chunks = await prisma.$queryRawUnsafe(`
          SELECT c.id, c.content, VECTOR_TO_STRING(c.embedding) AS embeddingStr, d.title
          FROM knowledgeChunks c
          LEFT JOIN knowledgeDocuments d ON c.document_id = d.id
          WHERE c.embedding IS NOT NULL
        `);

        const scoredChunks = [];
        for (const chunk of chunks) {
          try {
            if (chunk.embeddingStr) {
              const chunkVector = JSON.parse(chunk.embeddingStr);
              if (Array.isArray(chunkVector)) {
                const score = dotProduct(queryEmbedding, chunkVector);
                scoredChunks.push({ id: chunk.id, content: chunk.content, score });
              }
            }
          } catch {
            // Ignore parse errors on malformed embeddings
          }
        }

        scoredChunks.sort((a, b) => b.score - a.score);

        if (scoredChunks.length > 0) {
          const topScore = scoredChunks[0].score;
          const seen = new Set();
          matchedChunks = [];

          // Collect top 2 to 3 chunks:
          // Always take the top chunk if it meets minimum threshold. Include 2nd and 3rd if close.
          for (const c of scoredChunks) {
            if (matchedChunks.length >= 3) break;
            const text = (c.content || "").trim();
            if (seen.has(text)) continue;
            seen.add(text);

            if (matchedChunks.length === 0) {
              matchedChunks.push(c);
            } else if (c.score >= MIN_KB_SIMILARITY_FOR_LLM && c.score >= topScore - 0.15) {
              matchedChunks.push(c);
            } else {
              break;
            }
          }

          if (conversationId && matchedChunks.length > 0) {
            await Promise.all(
              matchedChunks.map((chunk) =>
                prisma.knowledgeSearchResult
                  .create({
                    data: {
                      conversationId,
                      messageId: messageId || null,
                      chunkId: chunk.id,
                      similarity: clampSimilarityUnit(chunk.score),
                      queryText: effectiveQuery,
                    },
                  })
                  .catch((err) => console.error("Error logging knowledgeSearchResult:", err))
              )
            );
          }
        }
      }
    } catch (err) {
      console.error("Vector search failed in policy fallback:", err);
    }
  }

  if (matchedChunks.length > 0) {
    const strongChunks = matchedChunks.filter(
      (chunk) => Number(chunk.score) >= MIN_KB_SIMILARITY_FOR_LLM
    );

    if (strongChunks.length > 0) {
      const docs = strongChunks.map((chunk, index) => ({
        heading:
          index === 0
            ? "Most Relevant Knowledge Base Info"
            : `Related Knowledge Base Info (Part ${index + 1})`,
        body: chunk.content,
        similarity: clampSimilarityUnit(chunk.score),
      }));
      const summary = await summarizeKnowledgeForAgent(
        effectiveQuery || query,
        docs,
        conversationId
      );
      return compactPolicyPayload({
        query,
        topic,
        source: "vector_knowledge_base",
        docs,
        summary,
        conversationId,
      });
    }
  }

  // Fallback: Local policy digest from DB / in-code default
  const row = await getStorePolicyDigest("default");
  const digest = row?.digest || DEFAULT_STORE_POLICY_DIGEST.digest;
  const docs = [
    {
      heading: row?.title || DEFAULT_STORE_POLICY_DIGEST.title || "Perfumania store policy digest",
      body: digest,
      similarity: null,
    },
  ];
  const summary = await summarizeKnowledgeForAgent(
    effectiveQuery || query,
    docs,
    conversationId
  );
  return {
    ...compactPolicyPayload({
      query,
      topic,
      source: "store_policy_digest_db",
      docs,
      summary,
      conversationId,
    }),
    content_date: row?.contentDate || DEFAULT_STORE_POLICY_DIGEST.contentDate,
    title: row?.title || DEFAULT_STORE_POLICY_DIGEST.title,
  };
}

export function getStorePolicyTools() {
  return [
    {
      name: STORE_POLICY_TOOL_NAME,
      description:
        "Searches store knowledge base, articles, blog posts, fragrance guides, authenticity guarantees, FAQs, About Us / company info, Contact info, and store policies (shipping, returns, warranty, terms). " +
        "Call this for ANY informational / policy question, perfume guide, fragrance care advice, or store information. " +
        "Pass the customer's own wording in query. Returns a short grounded answer field — reply from that, never invent policy facts.",
      input_schema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Customer question, keywords, or search topic using their full phrasing (e.g., 'are your fragrances authentic', 'how to choose perfume', 'shipping policy', 'return policy', 'contact'). Do NOT shorten to a single word.",
          },
          topic: {
            type: "string",
            description: "Optional topic hint",
          },
        },
        required: ["query"],
      },
    },
  ];
}

export function isStorePolicyTool(toolName) {
  return KNOWLEDGE_TOOL_NAMES.has(toolName);
}

export function isShopifyPolicyTool(toolName) {
  return SHOPIFY_POLICY_TOOL_NAMES.has(toolName);
}

function extractPolicyResponseText(response) {
  if (!response) return "";
  if (response.error) return "";

  if (response.structuredContent != null) {
    try {
      return typeof response.structuredContent === "string"
        ? response.structuredContent
        : JSON.stringify(response.structuredContent);
    } catch {
      return "";
    }
  }

  const parts = Array.isArray(response.content) ? response.content : [];
  return parts
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .join("\n")
    .trim();
}

/** True when Shopify policy MCP returned nothing useful. */
export function isEmptyShopifyPolicyResult(response) {
  if (!response || response.error) return true;

  const text = extractPolicyResponseText(response);
  if (!text) return true;

  try {
    const data = JSON.parse(text);
    if (Array.isArray(data) && data.length === 0) return true;
    if (data && typeof data === "object") {
      if (data.found === false) return true;
      for (const key of ["faqs", "results", "policies", "items", "answers", "documents"]) {
        if (Array.isArray(data[key]) && data[key].length === 0) return true;
      }
      const values = Object.values(data);
      if (
        values.length > 0 &&
        values.every((v) => v == null || v === "" || (Array.isArray(v) && v.length === 0))
      ) {
        return true;
      }
    }
  } catch {
    // plain text
  }

  const lower = text.toLowerCase();
  if (
    /no (relevant |matching )?(results?|faqs?|policies|information|matches)|not found|couldn'?t find|unable to find|i (don'?t|do not) have/.test(
      lower
    )
  ) {
    return true;
  }

  if (text.replace(/\s+/g, " ").trim().length < 40) return true;

  return false;
}

function policyQueryFromArgs(toolArgs = {}, fallbackQuery = "") {
  return String(
    toolArgs.query ||
      toolArgs.search ||
      toolArgs.question ||
      toolArgs.q ||
      fallbackQuery ||
      "store policies"
  ).trim();
}

/**
 * If Shopify policy search is empty/failed, return local DB digest / vector knowledge search.
 */
export async function withLocalPolicyFallback(
  shopifyResponse,
  toolArgs = {},
  fallbackQuery = "",
  conversationIdOrOptions = null,
  optionalMessageId = null
) {
  const query = policyQueryFromArgs(toolArgs, fallbackQuery);
  console.log("[store-policies] Shopify empty/error — DB digest/vector fallback", { query });

  const local = await callStorePolicyTool(
    STORE_POLICY_TOOL_NAME,
    {
      query,
      topic: toolArgs.topic || null,
    },
    conversationIdOrOptions,
    optionalMessageId
  );

  try {
    const data = JSON.parse(local.content?.[0]?.text || "{}");
    data.source = "local_fallback";
    data.shopify_empty = true;
    data.instruction =
      (data.instruction ? `${data.instruction} ` : "") +
      "Answer from this local policy digest/knowledge search. If the answer is not in the text, provide the support contact info instead of failing.";
    local.content = [{ type: "text", text: JSON.stringify(data) }];
    local.structuredContent = data;
  } catch {
    // keep raw local response
  }

  return local;
}

const HIDDEN_SHOPIFY_POLICY_TOOL_NAMES = new Set([
  SHOPIFY_POLICY_TOOL_NAME,
  "ask_business",
  "get_store_credit_balances",
  "request_return"
]);

/** Hide selected Shopify MCP tools so the LLM uses local wrappers instead. */
export function filterShopifyPolicyToolsForLlm(tools = []) {
  return tools.filter(
    (tool) => !HIDDEN_SHOPIFY_POLICY_TOOL_NAMES.has(tool?.name)
  );
}

export async function callStorePolicyTool(
  toolName,
  toolArgs = {},
  conversationIdOrOptions = null,
  optionalMessageId = null
) {
  if (!isStorePolicyTool(toolName)) {
    return toolError(`Unknown store policy tool: ${toolName}`);
  }

  let conversationId = null;
  let messageId = null;
  let userMessage = null;
  if (typeof conversationIdOrOptions === "object" && conversationIdOrOptions !== null) {
    conversationId = conversationIdOrOptions.conversationId || null;
    messageId = conversationIdOrOptions.messageId || null;
    userMessage = conversationIdOrOptions.userMessage || null;
  } else {
    conversationId = conversationIdOrOptions;
    messageId = optionalMessageId;
  }

  try {
    return toolResult(
      await searchStorePolicies(toolArgs, { conversationId, messageId, userMessage })
    );
  } catch (error) {
    console.error("[store-policies] digest load failed", error);
    // Last resort: in-code default digest JSON
    const docs = [
      {
        heading: DEFAULT_STORE_POLICY_DIGEST.title || "Perfumania store policy digest",
        body: DEFAULT_STORE_POLICY_DIGEST.digest,
      },
    ];
    const query = String(toolArgs.query || "").trim();
    const summary = await summarizeKnowledgeForAgent(query || "store policies", docs, conversationId);
    return toolResult({
      ...compactPolicyPayload({
        query,
        topic: toolArgs.topic || null,
        source: "in_code_default",
        docs,
        summary,
        conversationId,
      }),
      content_date: DEFAULT_STORE_POLICY_DIGEST.contentDate,
      title: DEFAULT_STORE_POLICY_DIGEST.title,
    });
  }
}

export default {
  getStorePolicyTools,
  isStorePolicyTool,
  isShopifyPolicyTool,
  isEmptyShopifyPolicyResult,
  withLocalPolicyFallback,
  callStorePolicyTool,
  filterShopifyPolicyToolsForLlm,
  searchStorePolicies,
};
