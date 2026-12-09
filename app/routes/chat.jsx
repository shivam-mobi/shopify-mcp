/**
 * Chat API Route
 * Handles chat interactions with the configured LLM provider and tools
 */
import MCPClient, { ensureMcpToolsWarmed } from "../mcp-client";
import {
  saveMessage,
  getConversationHistory,
  storeCustomerAccountUrls,
  getCustomerAccountUrls as getCustomerAccountUrlsFromDb,
  getConversationCartId,
  getConversationCustomerProfile,
  getConversationCatalogPaginationCursor,
  getConversationSummary,
  getConversationMemoryState,
  setConversationSummary
} from "../db.server";
import AppConfig from "../services/config.server";
import { createSseStream } from "../services/streaming.server";
import { createLlmService } from "../services/llm.server";
import {
  assistantText,
  messagesNotInMemory,
  updateShopperMemory
} from "../services/conversation-memory.server";
import { createToolService, normalizeCatalogSearchArgs } from "../services/tool.server";
import {
  applyStoredCatalogPaginationCursor,
  isCatalogSearchToolName,
  llmRequestedCatalogPaginationCursor
} from "../services/catalog-pagination.server.js";
import { handleCartToolCall, isCartTool, buildActiveCartContextMessage } from "../services/cart.server";
import {
  getCartWrapperTools,
  isCartWrapperTool,
  isCartMutationTool,
  callCartWrapperTool,
  appendFinalCartSnapshot,
  mergeThemeCartIntoConversation,
  filterCartToolsForLlm,
  buildShippingAddressHintMessage,
  buildShippingEmailHintMessage
} from "../services/cart-tools.server";
import { enrichProductsWithComparison } from "../services/product-compare.server.js";
import {
  getStorePolicyTools,
  isStorePolicyTool,
  isShopifyPolicyTool,
  isEmptyShopifyPolicyResult,
  callStorePolicyTool,
  withLocalPolicyFallback,
  filterShopifyPolicyToolsForLlm
} from "../services/store-policies.server.js";
import {
  getCustomerAddressTools,
  isCustomerAddressesTool,
  callCustomerAddressesTool,
  extractCustomerAddressesUi
} from "../services/customer-addresses.server.js";
import {
  getStorefrontCatalogTools,
  isStorefrontCatalogTool,
  callStorefrontCatalogTool,
  filterLookupCatalogForLlm
} from "../services/storefront-catalog-tools.server.js";
import {
  filterCatalogSearchToolsForLlm,
  isCatalogSearchWrapperTool
} from "../services/catalog-search-tools.server.js";
import {
  getSearchProductTools,
  isSearchProductTool,
  callSearchProductTool
} from "../services/product-search/search-product-tool.server.js";
import {
  getOrderTools,
  isOrderTool,
  callOrderTool,
  filterOrderToolsForLlm
} from "../services/order-tools.server.js";
import { logEmptyToolResultIfNeeded } from "../services/tool-empty-log.server.js";
import { storeToolEmptyResultLog } from "../db.server.js";
import {
  syncCustomerContextFromRequest,
  buildCustomerContextHintMessage,
  buildWelcomePromptMessages,
  getFallbackWelcomeMessage,
  buildGreetingHintMessage,
  extractAssistantText,
  filterCustomerAccountToolsForLlm
} from "../services/customer-context.server.js";

function recentShopperSearchText(conversationHistory = [], currentMessage = "") {
  const texts = [];
  for (const msg of conversationHistory) {
    if (msg?.role !== "user") continue;
    let text = "";
    if (typeof msg.content === "string") {
      text = msg.content;
    } else if (Array.isArray(msg.content)) {
      text = msg.content
        .map((part) => {
          if (typeof part === "string") return part;
          if (part?.type === "text") return part.text || "";
          return "";
        })
        .join(" ");
    }
    text = String(text || "").trim();
    if (text && text.length <= 500) texts.push(text);
  }
  const current = String(currentMessage || "").trim();
  if (current && texts[texts.length - 1] !== current) texts.push(current);
  return texts.slice(-4).join("\n");
}

/**
 * Rract Router loader function for handling GET requests
 */
export async function loader({ request }) {
  // Handle OPTIONS requests (CORS preflight)
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: getCorsHeaders(request)
    });
  }

  const url = new URL(request.url);

  // Public storefront config (conversation persistence, etc.)
  if (url.searchParams.get("config") === "true") {
    return new Response(
      JSON.stringify({
        conversationStorage: AppConfig.chat.conversationStorage,
        showToolCallsInChat: AppConfig.tools.showToolCallsInChat,
        speak: {
          mode: AppConfig.speak.mode,
          enabled: AppConfig.speak.enabled,
          edgeEnabled: AppConfig.speak.edgeEnabled,
          browserEnabled: AppConfig.speak.browserEnabled
        }
      }),
      { headers: getCorsHeaders(request) }
    );
  }

  // Handle history fetch requests - matches /chat?history=true&conversation_id=XYZ
  if (url.searchParams.has('history') && url.searchParams.has('conversation_id')) {
    return handleHistoryRequest(request, url.searchParams.get('conversation_id'));
  }

  // Handle SSE requests
  if (!url.searchParams.has('history') && request.headers.get("Accept") === "text/event-stream") {
    return handleChatRequest(request);
  }

  // API-only: reject all other requests
  return new Response(JSON.stringify({ error: AppConfig.errorMessages.apiUnsupported }), { status: 400, headers: getCorsHeaders(request) });
}

/**
 * React Router action function for handling POST requests
 */
export async function action({ request }) {
  return handleChatRequest(request);
}

/**
 * Handle history fetch requests
 * @param {Request} request - The request object
 * @param {string} conversationId - The conversation ID
 * @returns {Response} JSON response with chat history
 */
async function handleHistoryRequest(request, conversationId) {
  const url = new URL(request.url);
  const customerId = String(url.searchParams.get("customer_id") || "").trim();
  const messages = await getConversationHistory(conversationId);

  if (customerId) {
    const profile = await getConversationCustomerProfile(conversationId);
    const ownedBy = profile?.shopifyCustomerId
      ? String(profile.shopifyCustomerId).trim()
      : "";
    if (ownedBy && ownedBy !== customerId) {
      return new Response(JSON.stringify({ error: "Forbidden", messages: [] }), {
        status: 403,
        headers: getCorsHeaders(request)
      });
    }
  }

  const toolService = createToolService();
  const enrichedMessages = enrichHistoryWithProductResults(messages, toolService);

  return new Response(JSON.stringify({ messages: enrichedMessages }), { headers: getCorsHeaders(request) });
}

/**
 * Handle chat requests (both GET and POST)
 * @param {Request} request - The request object
 * @returns {Response} Server-sent events stream
 */
async function handleChatRequest(request) {
  try {
    // Get message data from request body
    const body = await request.json();
    const userMessage = body.message;
    const isWelcomeInit = body.init === true;

    // Validate required message (welcome init uses init flag instead)
    if (!userMessage && !isWelcomeInit) {
      return new Response(
        JSON.stringify({ error: AppConfig.errorMessages.missingMessage }),
        { status: 400, headers: getSseHeaders(request) }
      );
    }

    // Generate or use existing conversation ID
    const conversationId = body.conversation_id || Date.now().toString();
    const promptType = body.prompt_type || AppConfig.api.defaultPromptType;

    // Create a stream for the response
    const responseStream = createSseStream(async (stream) => {
      if (isWelcomeInit) {
        await handleWelcomeSession({
          body,
          conversationId,
          promptType,
          stream
        });
        return;
      }

      await handleChatSession({
        request,
        userMessage,
        body,
        conversationId,
        promptType,
        stream
      });
    });

    return new Response(responseStream, {
      headers: getSseHeaders(request)
    });
  } catch (error) {
    console.error('Error in chat request handler:', error);
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: getCorsHeaders(request)
    });
  }
}

/**
 * Generate and persist LLM welcome message for a new chat session.
 */
async function handleWelcomeSession({
  body,
  conversationId,
  promptType,
  stream
}) {
  const llmService = createLlmService();

  try {
    stream.sendMessage({ type: "id", conversation_id: conversationId });

    const existingMessages = await getConversationHistory(conversationId);
    if (existingMessages.length > 0) {
      stream.sendMessage({ type: "welcome_skipped", reason: "history_exists" });
      stream.sendMessage({ type: "end_turn" });
      return;
    }

    const customerProfile = await syncCustomerContextFromRequest(conversationId, body);

    if (customerProfile?.blocked && customerProfile?.reason === "owned_by_other") {
      stream.sendMessage({
        type: "shopper_switched",
        reason: "owned_by_other",
        shopper_id: customerProfile.shopper_id || null,
        merged: Boolean(customerProfile.merged),
        switched: Boolean(customerProfile.switched)
      });
      stream.sendMessage({ type: "end_turn" });
      return;
    }

    const welcomeMessages = buildWelcomePromptMessages(customerProfile, {
      welcomeTemplate: body.welcome_template
    });

    let welcomeText = "";
    try {
      const finalMessage = await llmService.streamConversation(
        {
          messages: welcomeMessages,
          promptType,
          tools: [],
          conversationId
        },
        {
          onText: (textDelta) => {
            welcomeText += textDelta;
            stream.sendMessage({
              type: "chunk",
              chunk: textDelta
            });
          }
        }
      );

      welcomeText = extractAssistantText(finalMessage) || welcomeText.trim();
    } catch (error) {
      console.error("[chat] welcome LLM failed, using fallback:", error.message);
    }

    if (!welcomeText) {
      welcomeText = getFallbackWelcomeMessage(customerProfile);
      stream.sendMessage({
        type: "chunk",
        chunk: welcomeText
      });
    }

    await saveMessage(conversationId, "assistant", welcomeText);
    stream.sendMessage({ type: "message_complete" });
    stream.sendMessage({ type: "end_turn" });
  } catch (error) {
    console.error("[chat] welcome session failed:", error);
    throw error;
  }
}

/**
 * Handle a complete chat session
 * @param {Object} params - Session parameters
 * @param {Request} params.request - The request object
 * @param {string} params.userMessage - The user's message
 * @param {Object} params.body - The full request body
 * @param {string} params.conversationId - The conversation ID
 * @param {string} params.promptType - The prompt type
 * @param {Object} params.stream - Stream manager for sending responses
 */
async function handleChatSession({
  request,
  userMessage,
  body = {},
  conversationId,
  promptType,
  stream
}) {
  // Initialize services
  const llmService = createLlmService();
  const toolService = createToolService();

  // Initialize MCP client
  await ensureMcpToolsWarmed();

  const shopId = request.headers.get("X-Shopify-Shop-Id");
  const shopDomainHeader = request.headers.get("X-Shopify-Shop-Domain");
  const shopDomain = request.headers.get("Origin");
  // Admin API requires *.myshopify.com — never pass a custom storefront domain.
  const shop = resolveAdminShopDomain({
    shopDomainHeader,
    origin: shopDomain
  });
  console.log("[chat] shop resolve:", {
    shopDomainHeader,
    origin: shopDomain,
    adminShop: shop
  });
  const customerAccountUrls = await getCustomerAccountUrls(shopDomain, conversationId);
  const mcpApiUrl = customerAccountUrls?.mcpApiUrl ?? null;
  const buyerIp = getBuyerIpFromRequest(request);

  const mcpClient = new MCPClient(
    shopDomain,
    conversationId,
    shopId,
    mcpApiUrl,
    { buyerIp }
  );

  try {
    // Send conversation ID to client
    stream.sendMessage({ type: 'id', conversation_id: conversationId });

    // Connect to MCP servers and get available tools
    let storefrontMcpTools = [], ucpMcpTools = [], customerMcpTools = [];

    try {
      ucpMcpTools = await mcpClient.connectToUcpServer();
      console.log(`Connected to UCP MCP with ${ucpMcpTools.length} tools`);
    } catch (error) {
      console.warn('Failed to connect to UCP MCP server:', error.message);
    }

    // Theme cart is source of truth here (empty theme → clear chatbot cart).
    if (Array.isArray(body?.theme_cart_items)) {
      try {
        const importResult = await mergeThemeCartIntoConversation(
          mcpClient,
          conversationId,
          body.theme_cart_items
        );
        console.log("[chat] theme_cart_import", {
          conversationId,
          merged: importResult?.merged,
          cleared: importResult?.cleared || false,
          itemCount: importResult?.items?.length || 0
        });
      } catch (error) {
        console.warn("[chat] theme_cart_import failed:", error?.message || error);
      }
    }

    try {
      storefrontMcpTools = await mcpClient.connectToStorefrontServer();
      console.log(`Connected to storefront MCP with ${storefrontMcpTools.length} tools`);
    } catch (error) {
      console.warn('Failed to connect to storefront MCP server:', error.message);
    }

    try {
      customerMcpTools = await mcpClient.connectToCustomerServer();
      console.log(`Connected to customer MCP with ${customerMcpTools.length} tools`);
    } catch (error) {
      console.warn('Failed to connect to customer MCP server:', error.message);
    }

    const cartWrapperTools = getCartWrapperTools();
    const localCatalogSearchTools = getSearchProductTools();
    const storePolicyTools = getStorePolicyTools();
    const storefrontCatalogTools = getStorefrontCatalogTools();
    const loggedInCustomerId = String(
      body.customer_id || body.shopify_customer_id || ""
    ).trim();
    const customerLoggedIn =
      body.customer_logged_in === true || Boolean(loggedInCustomerId);
    // Saved-address tool only for storefront-logged-in customers
    const customerAddressTools =
      customerLoggedIn && loggedInCustomerId ? getCustomerAddressTools() : [];
    const orderTools = getOrderTools(mcpClient);
    const mcpToolsForLlm = filterOrderToolsForLlm(
      filterShopifyPolicyToolsForLlm(
        filterLookupCatalogForLlm(
          filterCatalogSearchToolsForLlm(
            filterCartToolsForLlm(filterCustomerAccountToolsForLlm(mcpClient.tools))
          )
        )
      )
    );
    const allTools = [
      ...mcpToolsForLlm,
      ...localCatalogSearchTools,
      ...cartWrapperTools,
      ...storePolicyTools,
      ...storefrontCatalogTools,
      ...customerAddressTools,
      ...orderTools
    ];

    console.log(`Total MCP tools available to LLM: ${mcpClient.tools.length} (${mcpToolsForLlm.length} after cart/catalog/lookup filter)`);
    console.log(`Local catalog search tools: ${localCatalogSearchTools.length}`);
    console.log(`Cart wrapper tools: ${cartWrapperTools.length}`);
    console.log(`Store policy tools: ${storePolicyTools.length} (local fallback if Shopify policy empty)`);
    console.log(`Storefront catalog tools: ${storefrontCatalogTools.length} (get_product_details only)`);
    console.log(`Customer address tools: ${customerAddressTools.length} (logged-in only)`);
    console.log(`Combined tools available to LLM: ${allTools.length}`);

    if (allTools.length === 0) {
      console.warn('No tools available for this chat session');
    }

    // Prepare conversation state
    let conversationHistory = [];
    let productsToDisplay = [];
    let customerAddressesToDisplay = null;

    const customerProfile = await syncCustomerContextFromRequest(conversationId, body);

    // Different Shopify customer opened a chat owned by someone else — do not write to it.
    if (customerProfile?.blocked && customerProfile?.reason === "owned_by_other") {
      stream.sendMessage({ type: "id", conversation_id: conversationId });
      stream.sendMessage({
        type: "shopper_switched",
        reason: "owned_by_other",
        shopper_id: customerProfile.shopper_id || null,
        merged: Boolean(customerProfile.merged),
        switched: Boolean(customerProfile.switched)
      });
      stream.sendMessage({ type: "end_turn" });
      return;
    }

    // After the authorize popup, the browser replays the original question.
    // Store the status lines the shopper saw (so reopened history matches)
    // instead of a duplicate user message.
    const resumeAfterAuth = body.resume_after_auth === true;
    let currentMessageId = null;
    if (resumeAfterAuth) {
      for (const text of AUTH_RESUME_STATUS_LINES) {
        await saveMessage(
          conversationId,
          "assistant",
          JSON.stringify([{ type: "text", text }])
        );
      }
    } else {
      const userDbMessage = await saveMessage(conversationId, 'user', userMessage);
      currentMessageId = userDbMessage?.id || null;
    }

    // Fetch all messages from the database for this conversation
    const dbMessages = await getConversationHistory(conversationId);

    // Format messages for the LLM provider (skip UI-only product carousels)
    conversationHistory = dbMessages
      .map((dbMessage) => ({
        role: dbMessage.role,
        content: parseStoredMessageContent(dbMessage.content)
      }))
      .filter((msg) => !isProductResultsOnlyMessage(msg.content))
      .map((msg) => ({
        ...msg,
        content: redactAuthLinks(stripProductResultsBlocks(msg.content))
      }))
      .filter((msg) => {
        if (Array.isArray(msg.content) && msg.content.length === 0) return false;
        return true;
      });

    const activeCartId = await getConversationCartId(conversationId);
    const activeCartContext = buildActiveCartContextMessage(activeCartId);
    const shippingAddressHint = buildShippingAddressHintMessage(userMessage);
    const shippingEmailHint = buildShippingEmailHintMessage(userMessage);
    const customerContextHint = buildCustomerContextHintMessage(customerProfile);
    const greetingHint = buildGreetingHintMessage(userMessage, customerProfile);

    // Retain only the most recent messages (default: last 5 messages)
    // and extract a concise summary of older turns so context memory is preserved without token bloat.
    const totalLoadedMessages = conversationHistory.length;
    const maxMessages = AppConfig.chat?.maxHistoryMessages || 10;
    const { recent, older } = trimToRecentMessages(conversationHistory, maxMessages);
    conversationHistory = recent;

    if (resumeAfterAuth) {
      conversationHistory.push({
        role: "user",
        content:
          "I have now authorized my account. Please continue with my earlier request: " +
          userMessage
      });
    }

    // Merge customer, cart, LLM shopper memory, and turn-specific hints
    // into a unified system context instead of polluting the message history with pseudo-user turns.
    const systemContextSections = [];
    if (customerContextHint?.content) {
      systemContextSections.push(`### Customer Context:\n${customerContextHint.content}`);
    }
    if (activeCartContext?.content) {
      systemContextSections.push(`### Cart Context:\n${activeCartContext.content}`);
    }

    // Running shopper memory from the separate LLM call after each turn (searches, preferences, cart).
    const savedMemory = await getConversationSummary(conversationId);
    if (savedMemory) {
      systemContextSections.push(`### Shopper Memory (earlier in this conversation):\n${savedMemory}`);
    }

    if (shippingAddressHint?.content) {
      systemContextSections.push(`### Shipping Address Hint:\n${shippingAddressHint.content}`);
    }
    if (shippingEmailHint?.content) {
      systemContextSections.push(`### Shipping Email Hint:\n${shippingEmailHint.content}`);
    }
    if (greetingHint?.content) {
      systemContextSections.push(`### Greeting Hint:\n${greetingHint.content}`);
    }
    const systemContext = systemContextSections.join("\n\n");

    if (totalLoadedMessages > conversationHistory.length) {
      console.log(
        `[chat] context window optimized: trimmed from ${totalLoadedMessages} to ${conversationHistory.length} messages (last ~${maxMessages}; ${older.length} older turns covered by shopper memory)`
      );
    }

    // Execute the conversation stream
    let finalMessage = { role: 'user', content: userMessage };
    // When a tool already showed the apology via tool_error SSE, stop the turn
    // so the LLM does not repeat the same message as a second assistant bubble.
    let stopAfterToolError = false;
    const turnToolCalls = [];
    let finalReplyText = "";

    while (finalMessage.stop_reason !== "end_turn") {
      let cartMutatedThisTurn = false;
      let lastCartMutationResponse = null;

      finalMessage = await llmService.streamConversation(
        {
          messages: conversationHistory,
          promptType,
          tools: allTools,
          conversationId,
          systemContext
        },
        {
          // Handle text chunks
          onText: (textDelta) => {
            stream.sendMessage({
              type: "chunk",
              chunk: textDelta
            });
          },

          // Handle complete messages
          onMessage: (message) => {
            const replyText = assistantText(message.content);
            if (replyText) finalReplyText = replyText;

            conversationHistory.push({
              role: message.role,
              content: message.content
            });

            saveMessage(conversationId, message.role, JSON.stringify(message.content))
              .catch((error) => {
                console.error("Error saving message to database:", error);
              });

            // Send a completion message
            stream.sendMessage({ type: "message_complete" });
          },

          // Handle tool use requests
          onToolUse: async (content) => {
            let toolName = content.name;
            let toolArgs = content.input;
            const toolUseId = content.id;

            if (toolName === "search_catalog" || toolName === "search_shop_catalog") {
              console.log("[chat] aliasing Shopify catalog tool to search_product", { from: toolName });
              toolName = "search_product";
            }

            if (AppConfig.tools.productSearchNames.includes(toolName)) {
              toolArgs = normalizeCatalogSearchArgs(toolArgs);
              content.input = toolArgs;
            }
            turnToolCalls.push({ name: toolName, input: toolArgs });

            if (isCatalogSearchToolName(toolName)) {
              if (llmRequestedCatalogPaginationCursor(toolArgs)) {
                const storedCursor = await getConversationCatalogPaginationCursor(
                  conversationId
                );
                const beforeCursor =
                  toolArgs?.catalog?.pagination?.cursor ??
                  toolArgs?.pagination?.cursor;
                toolArgs = applyStoredCatalogPaginationCursor(toolArgs, storedCursor);
                const afterCursor =
                  toolArgs?.catalog?.pagination?.cursor ??
                  toolArgs?.pagination?.cursor;
                if (
                  storedCursor &&
                  beforeCursor &&
                  afterCursor &&
                  beforeCursor !== afterCursor
                ) {
                  console.log("[chat] replaced LLM catalog pagination.cursor with stored cursor", {
                    conversationId,
                    llmCursorLength: String(beforeCursor).length,
                    storedCursorLength: storedCursor.length
                  });
                }
              }
            }

            const toolUseMessage = `Calling tool: ${toolName} with arguments: ${JSON.stringify(toolArgs)}`;

            if (AppConfig.tools.showToolCallsInChat) {
              stream.sendMessage({
                type: 'tool_use',
                tool_use_message: toolUseMessage,
                tool_name: toolName
              });
            }

            // Route custom wrappers locally; keep Shopify MCP tools unchanged
            let toolUseResponse;
            try {
              if (isStorePolicyTool(toolName)) {
                console.log("[chat] knowledge/policy tool invoke", { toolName, toolArgs });
                toolUseResponse = await callStorePolicyTool(toolName, toolArgs, {
                  conversationId,
                  messageId: currentMessageId,
                  userMessage
                });
                console.log("[chat] knowledge/policy tool success", { toolName });
              } else if (isCustomerAddressesTool(toolName)) {
                console.log("[chat] customer addresses tool invoke", { toolName });
                toolUseResponse = await callCustomerAddressesTool(toolName, toolArgs, {
                  shopifyCustomerId: loggedInCustomerId,
                  shopDomain: shop || body.shop || null
                });
                console.log("[chat] customer addresses tool done", { toolName });
              } else if (isShopifyPolicyTool(toolName)) {
                console.log("[chat] Shopify policy tool invoke", { toolName, toolArgs });
                let shopifyRaw;
                try {
                  shopifyRaw = await mcpClient.callTool(toolName, toolArgs);
                } catch (shopifyError) {
                  console.warn("[chat] Shopify policy failed — local fallback", {
                    message: shopifyError.message
                  });
                  shopifyRaw = { error: true, message: shopifyError.message };
                }

                // Log empty Shopify policy responses before local fallback fills them.
                if (isEmptyShopifyPolicyResult(shopifyRaw)) {
                  storeToolEmptyResultLog({
                    conversationId,
                    shop,
                    userQuery: userMessage,
                    toolName,
                    toolArgs,
                    response: shopifyRaw,
                    reason: shopifyRaw?.error ? "error" : "empty"
                  }).catch((err) => {
                    console.error("[chat] tool empty log failed", err.message);
                  });
                }

                toolUseResponse = await withLocalPolicyFallback(
                  shopifyRaw,
                  toolArgs,
                  userMessage,
                  conversationId,
                  currentMessageId
                );
                console.log("[chat] Shopify policy tool done", {
                  toolName,
                  usedLocalFallback: toolUseResponse?.structuredContent?.source === "local_fallback"
                    || String(toolUseResponse?.content?.[0]?.text || "").includes('"source":"local_fallback"')
                });
              } else if (isOrderTool(toolName)) {
                console.log("[chat] order tool invoke", { toolName, toolArgs });
                toolUseResponse = await callOrderTool(mcpClient, conversationId, toolArgs);
              } else if (isStorefrontCatalogTool(toolName)) {
                console.log("[chat] storefront catalog tool invoke", { toolName, toolArgs });
                toolUseResponse = await callStorefrontCatalogTool(toolName, toolArgs);
                console.log("[chat] storefront catalog tool done", { toolName });
              } else if (
                isSearchProductTool(toolName) ||
                isCatalogSearchWrapperTool(toolName) ||
                toolName === "search_shop_catalog"
              ) {
                toolUseResponse = await callSearchProductTool(toolArgs, {
                  conversationId,
                  shopperMessage: userMessage,
                  shopperText: recentShopperSearchText(conversationHistory, userMessage)
                });
              } else if (isCartWrapperTool(toolName)) {
                console.log("[chat] cart wrapper invoke", { toolName, toolArgs });
                toolUseResponse = await callCartWrapperTool(
                  mcpClient,
                  conversationId,
                  toolName,
                  toolArgs,
                  { userMessage }
                );
              } else if (isCartTool(toolName)) {
                toolUseResponse = await handleCartToolCall(
                  mcpClient,
                  conversationId,
                  toolName,
                  toolArgs,
                  { userMessage }
                );
              } else {
                toolUseResponse = await mcpClient.callTool(toolName, toolArgs);
              }
            } catch (error) {
              console.error("[chat] tool catch", {
                toolName,
                toolArgs,
                shop,
                message: error.message,
                code: error.code,
                errno: error.errno,
                address: error.address,
                port: error.port,
                syscall: error.syscall,
                stack: error.stack
              });
              toolUseResponse = {
                error: {
                  type: "internal_error",
                  data: `Tool failed: ${error.message}`
                }
              };
            }

            // Log empty / no-data tool results (skip Shopify — already logged above before fallback)
            if (!isShopifyPolicyTool(toolName)) {
              logEmptyToolResultIfNeeded({
                conversationId,
                shop,
                userQuery: userMessage,
                toolName,
                toolArgs,
                response: toolUseResponse
              }).catch((err) => {
                console.error("[chat] tool empty log failed", err.message);
              });
            }

            // Always record a tool result so OpenAI history stays valid
            try {
              if (toolUseResponse?.error) {
                await toolService.handleToolError(
                  toolUseResponse,
                  toolName,
                  toolUseId,
                  conversationHistory,
                  stream.sendMessage,
                  conversationId
                );
                // Stop the LLM loop for auth too — the UI shows the authorize
                // link from the auth_required SSE. Letting the model continue
                // often produced "follow the link" with no actual URL.
                stopAfterToolError = true;
              } else {
                await toolService.handleToolSuccess(
                  toolUseResponse,
                  toolName,
                  toolUseId,
                  conversationHistory,
                  productsToDisplay,
                  conversationId,
                  toolArgs
                );

                if (isCartMutationTool(toolName, toolArgs) && !toolUseResponse?.error) {
                  cartMutatedThisTurn = true;
                  lastCartMutationResponse = toolUseResponse;
                }

                if (isCustomerAddressesTool(toolName)) {
                  const addressUi = extractCustomerAddressesUi(toolUseResponse);
                  if (addressUi?.addresses?.length) {
                    customerAddressesToDisplay = addressUi;
                  }
                }
              }
            } catch (historyError) {
              console.error("[chat] failed to record tool result", historyError);
              await toolService.handleToolError(
                {
                  error: {
                    type: "internal_error",
                    data: historyError.message
                  }
                },
                toolName,
                toolUseId,
                conversationHistory,
                stream.sendMessage,
                conversationId
              );
              stopAfterToolError = true;
            }

            // Signal new message to client
            stream.sendMessage({ type: 'new_message' });
          },

          // Handle content block completion
          onContentBlock: (contentBlock) => {
            if (contentBlock.type === 'text') {
              stream.sendMessage({
                type: 'content_block_complete',
                content_block: contentBlock
              });
            }
          }
        }
      );

      if (cartMutatedThisTurn) {
        const snapshot = await appendFinalCartSnapshot(
          mcpClient,
          conversationId,
          conversationHistory,
          lastCartMutationResponse
        );

        // Tell the storefront to mirror chat cart → theme Ajax cart (/cart.js).
        // Aggregate duplicate variant lines so theme gets total qty (not max of 1+1).
        const themeSyncItems = [];
        const themeSyncByVariant = new Map();
        if (Array.isArray(snapshot?.items)) {
          for (const item of snapshot.items) {
            const variantId = String(item.variant_id || "").trim();
            const quantity = Math.max(0, Number(item.quantity) || 0);
            if (!variantId || quantity <= 0) continue;
            const prev = themeSyncByVariant.get(variantId);
            if (prev) {
              prev.quantity += quantity;
            } else {
              themeSyncByVariant.set(variantId, {
                title: item.title || null,
                quantity,
                variant_id: variantId
              });
            }
          }
          themeSyncItems.push(...themeSyncByVariant.values());
        }

        stream.sendMessage({
          type: "theme_cart_sync",
          empty: Boolean(snapshot?.empty) || themeSyncItems.length === 0,
          items: themeSyncItems
        });
      }

      if (stopAfterToolError) {
        break;
      }
    }

    // Not awaited: the shopper already has the reply; memory is ready for the next turn.
    // Pass previous memory + only messages not yet folded into it (watermarked by message id).
    (async () => {
      try {
        const state = await getConversationMemoryState(conversationId);
        const latestHistory = await getConversationHistory(conversationId);
        let pending = messagesNotInMemory(latestHistory, state.throughMessageId);

        // Assistant saves are fire-and-forget; include this turn's reply if it is not in DB yet.
        const last = pending[pending.length - 1];
        const lastText = last ? assistantText(parseStoredMessageContent(last.content)) : "";
        if (finalReplyText && lastText !== finalReplyText) {
          pending = [
            ...pending,
            {
              id: null,
              role: "assistant",
              content: JSON.stringify([
                ...turnToolCalls.map((call, index) => ({
                  type: "tool_use",
                  id: `memory_tool_${index}`,
                  name: call.name,
                  input: call.input
                })),
                { type: "text", text: finalReplyText }
              ])
            }
          ];
        }

        if (!pending.length) return;

        const { memory, throughMessageId } = await updateShopperMemory({
          conversationId,
          previous: state.summary,
          newMessages: pending
        });
        const lastIncludedId =
          throughMessageId ||
          [...latestHistory].reverse().find((message) => message?.id)?.id ||
          null;
        if (memory) {
          await setConversationSummary(conversationId, memory, lastIncludedId);
        }
      } catch (error) {
        console.error("[memory] update failed:", error?.message || error);
      }
    })();

    // Signal end of turn
    stream.sendMessage({ type: 'end_turn' });

    // Compact saved-address select (logged-in customers)
    if (customerAddressesToDisplay?.addresses?.length) {
      stream.sendMessage({
        type: 'customer_addresses',
        title: customerAddressesToDisplay.title,
        addresses: customerAddressesToDisplay.addresses
      });
    }

    // Send product results if available
    if (productsToDisplay.length > 0) {
      productsToDisplay = enrichProductsWithComparison(productsToDisplay);
      stream.sendMessage({
        type: 'product_results',
        products: productsToDisplay
      });

      // Persist so product cards restore after page refresh
      try {
        await saveMessage(
          conversationId,
          "assistant",
          JSON.stringify([{ type: "product_results", products: productsToDisplay }])
        );
      } catch (persistError) {
        console.error("[chat] failed to persist product_results", persistError);
      }
    }
  } catch (error) {
    // The streaming handler takes care of error handling
    throw error;
  }
}

/**
 * Get the customer MCP API URL for a shop
 * @param {string} shopDomain - The shop domain
 * @param {string} conversationId - The conversation ID
 * @returns {string} The customer MCP API URL
 */
async function getCustomerAccountUrls(shopDomain, conversationId) {
  try {
    // Check if the customer account URL exists in the DB
    const existingUrls = await getCustomerAccountUrlsFromDb(conversationId);

    // If URL exists, return early with the MCP API URL
    if (existingUrls) return existingUrls;

    // If not, query for it from the Shopify API
    const { hostname } = new URL(shopDomain);

    const urls = await Promise.all([
      fetch(`https://${hostname}/.well-known/customer-account-api`).then(res => res.json()),
      fetch(`https://${hostname}/.well-known/openid-configuration`).then(res => res.json()),
    ]).then(async ([mcpResponse, openidResponse]) => {
      const response = {
        mcpApiUrl: mcpResponse.mcp_api,
        authorizationUrl: openidResponse.authorization_endpoint,
        tokenUrl: openidResponse.token_endpoint,
      };

      await storeCustomerAccountUrls({
        conversationId,
        mcpApiUrl: mcpResponse.mcp_api,
        authorizationUrl: openidResponse.authorization_endpoint,
        tokenUrl: openidResponse.token_endpoint,
      });

      return response;
    });

    return urls;
  } catch (error) {
    console.warn("Error getting customer MCP API URL (customer accounts may be disabled):", error.message);
    return null;
  }
}

/**
 * Extract hostname from Origin URL or bare shop domain header.
 */
function getShopHostname(origin) {
  if (!origin) return null;

  const value = String(origin).trim();
  if (!value) return null;

  // Already a bare hostname (e.g. store.myshopify.com from theme)
  if (!value.includes("://") && /^[a-z0-9.-]+$/i.test(value)) {
    return value.toLowerCase();
  }

  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isMyshopifyDomain(hostname) {
  return Boolean(hostname && /\.myshopify\.com$/i.test(hostname));
}

/**
 * Admin API / offline sessions only accept *.myshopify.com shop args.
 * Prefer theme permanent_domain header, then env, never a custom domain.
 */
function resolveAdminShopDomain({ shopDomainHeader, origin } = {}) {
  const fromHeader = getShopHostname(shopDomainHeader);
  if (isMyshopifyDomain(fromHeader)) {
    return fromHeader;
  }

  const fromOrigin = getShopHostname(origin);
  if (isMyshopifyDomain(fromOrigin)) {
    return fromOrigin;
  }

  const fromEnv = getShopHostname(
    process.env.STOREFRONT_URL ||
      process.env.SHOPIFY_STOREFRONT_URL ||
      process.env.SHOPIFY_SHOP ||
      ""
  );
  if (isMyshopifyDomain(fromEnv)) {
    return fromEnv;
  }

  console.warn("[chat] No valid *.myshopify.com shop for Admin API", {
    shopDomainHeader,
    origin,
    envShop:
      process.env.STOREFRONT_URL ||
      process.env.SHOPIFY_STOREFRONT_URL ||
      process.env.SHOPIFY_SHOP ||
      null
  });
  return null;
}

const AUTH_RESUME_STATUS_LINES = [
  "Authentication in progress. Please complete the process in the popup window.",
  "Authorization successful! I'm now continuing with your request."
];

const AUTH_LINK_MARKDOWN_RE =
  /\[[^\]]*\]\(https:\/\/shopify\.com\/authentication\/[^)\s]+\)/g;
const AUTH_LINK_URL_RE = /https:\/\/shopify\.com\/authentication\/\S+/g;
const AUTH_LINK_NOTE =
  "(authorize link was shown earlier — it may be used or expired; call the tool again to check access, never repeat this link)";

/**
 * Hide old Shopify authorize links from the LLM so it calls the order tool
 * again instead of replying with a stale link from history.
 */
function redactAuthLinks(content) {
  const redact = (text) =>
    typeof text === "string"
      ? text.replace(AUTH_LINK_MARKDOWN_RE, AUTH_LINK_NOTE).replace(AUTH_LINK_URL_RE, AUTH_LINK_NOTE)
      : text;

  if (typeof content === "string") return redact(content);
  if (!Array.isArray(content)) return content;

  return content.map((block) => {
    if (!block || typeof block !== "object") return block;
    const next = { ...block };
    if (typeof next.text === "string") next.text = redact(next.text);
    if (typeof next.content === "string") next.content = redact(next.content);
    return next;
  });
}

function parseStoredMessageContent(raw) {
  if (raw == null) return "";
  if (typeof raw !== "string") return raw;

  const trimmed = raw.trim();
  if (!trimmed) return raw;

  // Years like "2005" are valid JSON numbers. Keep them as plain text
  // so Gemini still sees a user turn.
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return raw;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

function isProductResultsOnlyMessage(content) {
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every((block) => block?.type === "product_results");
}

function stripProductResultsBlocks(content) {
  if (!Array.isArray(content)) return content;
  return content.filter((block) => block?.type !== "product_results");
}

/**
 * Retains approximately the last N messages (default: 5) while ensuring
 * tool-call pairs and message boundaries remain valid for the LLM.
 * Older turns are covered by the LLM shopper memory, not a JS action list.
 */
function trimToRecentMessages(messages = [], maxMessages = 10) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { recent: [], older: [] };
  }
  if (maxMessages <= 0 || messages.length <= maxMessages) {
    return { recent: messages, older: [] };
  }

  let startIndex = messages.length - maxMessages;

  // If the window starts on a 'tool' message, include the preceding 'assistant' tool caller
  while (startIndex > 0 && messages[startIndex]?.role === "tool") {
    startIndex -= 1;
  }

  // If the window starts on an 'assistant' message, include the preceding 'user' prompt for context
  if (
    startIndex > 0 &&
    messages[startIndex]?.role === "assistant" &&
    messages[startIndex - 1]?.role === "user"
  ) {
    startIndex -= 1;
  }

  return {
    recent: messages.slice(startIndex),
    older: messages.slice(0, startIndex)
  };
}

/**
 * Restore product carousels in history.
 * Prefers saved product_results messages; for older chats, rebuilds from tool_result payloads.
 */
function enrichHistoryWithProductResults(messages, toolService) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;

  const hasSavedProductResults = messages.some((message) => {
    const content = parseStoredMessageContent(message.content);
    return Array.isArray(content) && content.some((block) => block?.type === "product_results");
  });

  if (hasSavedProductResults) {
    return messages;
  }

  const out = [];
  let pendingProducts = [];

  const flushPendingProducts = (afterMessage) => {
    if (pendingProducts.length === 0) return;

    const seen = new Set();
    const unique = pendingProducts.filter((product) => {
      const key = String(product.id || product.title || "");
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    unique.sort((a, b) => Number(b.inStock === true) - Number(a.inStock === true));
    pendingProducts = [];

    if (unique.length === 0) return;

    out.push({
      id: `ui-products-${afterMessage?.id || out.length}`,
      conversationId: afterMessage?.conversationId,
      role: "assistant",
      content: JSON.stringify([{ type: "product_results", products: unique }]),
      createdAt: afterMessage?.createdAt || new Date().toISOString()
    });
  };

  for (const message of messages) {
    const content = parseStoredMessageContent(message.content);

    if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type !== "tool_result") continue;

        const toolContent = block.content;
        const normalizedContent = Array.isArray(toolContent)
          ? toolContent
          : typeof toolContent === "string"
            ? [{ type: "text", text: toolContent }]
            : toolContent;

        const products = toolService.processProductSearchResult({
          content: normalizedContent
        });
        if (products.length > 0) {
          pendingProducts.push(...products);
        }
      }
    }

    out.push(message);

    const hasAssistantText = message.role === "assistant" && (
      (Array.isArray(content) && content.some((block) => block?.type === "text" && block.text)) ||
      (typeof content === "string" && content.trim().length > 0)
    );

    if (hasAssistantText) {
      flushPendingProducts(message);
    }
  }

  flushPendingProducts(messages[messages.length - 1]);
  return out;
}

/**
 * Buyer IP for Shopify Token-tier UCP (Shopify-Buyer-IP header).
 * @param {Request} request
 * @returns {string|null}
 */
function getBuyerIpFromRequest(request) {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }

  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;

  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;

  const ngrokIp = request.headers.get("x-forwarded-for") ||
    request.headers.get("fly-client-ip") ||
    request.headers.get("true-client-ip");
  if (ngrokIp) {
    return String(ngrokIp).split(",")[0].trim();
  }

  return null;
}

/**
 * Gets CORS headers for the response
 * @param {Request} request - The request object
 * @returns {Object} CORS headers object
 */
function getCorsHeaders(request) {
  const origin = request.headers.get("Origin") || "*";
  const requestHeaders = request.headers.get("Access-Control-Request-Headers") || "Content-Type, Accept";

  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": requestHeaders,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Max-Age": "86400" // 24 hours
  };
}

/**
 * Get SSE headers for the response
 * @param {Request} request - The request object
 * @returns {Object} SSE headers object
 */
function getSseHeaders(request) {
  const origin = request.headers.get("Origin") || "*";

  return {
    "Content-Type": "text/event-stream",
    // no-transform: tell Express compression (and proxies) not to buffer/gzip SSE
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,OPTIONS,POST",
    "Access-Control-Allow-Headers": "X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version"
  };
}
