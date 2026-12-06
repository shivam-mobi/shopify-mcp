/**
 * Configuration Service
 * Centralizes all configuration values for the chat service
 */

const providerName = (process.env.LLM_PROVIDER || "gemini").toLowerCase();

/**
 * SPEAK_MODE values:
 * - off       → disable speak button / TTS
 * - edge      → Edge TTS only (/chat/speak)
 * - browser   → browser SpeechSynthesis only
 * - auto      → Edge first, fall back to browser on failure (default)
 */
function resolveSpeakMode(raw = process.env.SPEAK_MODE) {
  const value = String(raw || "auto").trim().toLowerCase();
  if (["off", "false", "0", "disabled", "none"].includes(value)) return "off";
  if (["edge", "edge_only"].includes(value)) return "edge";
  if (["browser", "browser_only", "speech"].includes(value)) return "browser";
  // auto | edge_fallback | true | on | …
  return "auto";
}

function buildSpeakConfig(mode = resolveSpeakMode()) {
  return {
    mode,
    enabled: mode !== "off",
    edgeEnabled: mode === "edge" || mode === "auto",
    browserEnabled: mode === "browser" || mode === "auto",
    edgeVoice: process.env.EDGE_TTS_VOICE || "en-US-AriaNeural"
  };
}

export const AppConfig = {
  api: {
    provider: providerName,
    defaultPromptType: "standardAssistant",
    maxTokens: Number(process.env.LLM_MAX_TOKENS || 2000),
    providers: {
      gemini: {
        name: "gemini",
        displayName: "Gemini",
        model: process.env.GEMINI_MODEL || "gemini-3.6-flash",
        apiKeyEnv: "GEMINI_API_KEY"
      },
      claude: {
        name: "claude",
        displayName: "Claude",
        model: process.env.CLAUDE_MODEL || "claude-sonnet-4-20250514",
        apiKeyEnv: "CLAUDE_API_KEY"
      },
      openai: {
        name: "openai",
        displayName: "OpenAI",
        model: process.env.OPENAI_MODEL || "gpt-4o",
        apiKeyEnv: "OPENAI_API_KEY"
      }
    }
  },

  errorMessages: {
    missingMessage: "Message is required",
    apiUnsupported: "This endpoint only supports server-sent events (SSE) requests or history requests.",
    authFailed: "Authentication failed with the LLM provider",
    apiKeyError: "Please check your LLM API key in environment variables",
    rateLimitExceeded: "Rate limit exceeded",
    rateLimitDetails: "Please try again later",
    genericError: "Failed to get a response from the LLM provider",
    toolFailure:
      "Sorry, I couldn't complete that right now. Please try again in a moment."
  },

  mcp: {
    ucpAgentProfile: process.env.UCP_AGENT_PROFILE ||
      "https://shopify.dev/ucp/agent-profiles/examples/2026-04-08/valid-with-capabilities.json",
    /**
     * Dev Dashboard → Catalogs API key (Token tier for UCP/Cart/Checkout MCP).
     * Not the same as SHOPIFY_API_KEY / SHOPIFY_ADMIN_ACCESS_TOKEN.
     */
    catalog: {
      clientId: process.env.CATALOG_CLIENT_ID || "",
      clientSecret: process.env.CATALOG_CLIENT_SECRET || "",
      /** Used only when request has no client IP (e.g. warmup). */
      buyerIpFallback: process.env.CATALOG_BUYER_IP_FALLBACK || "127.0.0.1"
    },
    /** Persist Shopify MCP tool calls to SQLite (set MCP_LOG_ENABLED=false to disable). */
    logCalls: process.env.MCP_LOG_ENABLED !== "false",
    /** Cache tools/list until process restart (set MCP_TOOLS_LIST_CACHE=false to disable). */
    toolsListCacheEnabled: process.env.MCP_TOOLS_LIST_CACHE !== "false",
    /** Warm tools/list at process start from STOREFRONT_URL (set MCP_WARMUP_ON_START=false to skip). */
    warmupOnStart: process.env.MCP_WARMUP_ON_START !== "false",
    /** Exit process if storefront/UCP tools fail to load at warmup. */
    warmupFailHard: process.env.MCP_WARMUP_FAIL_HARD !== "false",
    /**
     * Also require customer tools/list at startup (after well-known discovery).
     * Set MCP_WARMUP_REQUIRE_CUSTOMER=false if Customer Accounts are disabled on the shop.
     */
    warmupRequireCustomer: process.env.MCP_WARMUP_REQUIRE_CUSTOMER !== "false"
  },

  chat: {
    /** localStorage = shared across tabs; sessionStorage = per tab only */
    conversationStorage:
      process.env.CHAT_CONVERSATION_STORAGE === "sessionStorage"
        ? "sessionStorage"
        : "localStorage",
    /** Number of recent messages to send to the LLM (keeps context window small and focused) */
    maxHistoryMessages: Number(process.env.CHAT_MAX_HISTORY_MESSAGES || 5),
    /**
     * Intent router: LLM classifies intent, then scopes tools + mode hint.
     * Set INTENT_ROUTER_ENABLED=false to always expose the full tool list.
     * Classification is LLM-only (no regex). On LLM failure, defaults to browse.
     */
    intentRouterEnabled: process.env.INTENT_ROUTER_ENABLED !== "false",
    /** Timeout for the classifier LLM call (ms). */
    intentRouterLlmTimeoutMs: Number(process.env.INTENT_ROUTER_LLM_TIMEOUT_MS || 4000)
  },

  /**
   * Assistant read-aloud (TTS) — one env: SPEAK_MODE=auto|edge|browser|off
   */
  speak: buildSpeakConfig(),

  tools: {
    productSearchNames: [
      "search_catalog",
      "search_shop_catalog",
      "search_product",
      "get_product_details"
    ],
    /** Show "Calling tool: …" in the storefront chat UI (set CHAT_SHOW_TOOL_CALLS=true in dev). */
    showToolCallsInChat: process.env.CHAT_SHOW_TOOL_CALLS === "true"
  }
};

export function getLlmProviderConfig(name = AppConfig.api.provider) {
  const provider = AppConfig.api.providers[name];
  if (!provider) {
    throw new Error(
      `Unknown LLM provider "${name}". Available providers: ${Object.keys(AppConfig.api.providers).join(", ")}`
    );
  }
  return provider;
}

export default AppConfig;
