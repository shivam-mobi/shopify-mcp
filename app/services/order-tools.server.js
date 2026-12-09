/**
 * check_my_order — single order tool for the LLM.
 *
 * Routes to the right Shopify call:
 *   order_number set  → customer MCP get_order_status
 *   recent: true      → customer MCP get_most_recent_order_status
 *   neither (default) → Customer Account GraphQL (list of recent orders)
 */

import { getCustomerToken, deleteCustomerToken } from "../db.server";
import { generateAuthUrl } from "../auth.server";

const CHECK_MY_ORDER = "check_my_order";

/** Raw order tools hidden from the LLM — check_my_order picks among them. */
const HIDDEN_ORDER_TOOL_NAMES = new Set([
  "get_order",
  "get_order_status",
  "get_most_recent_order_status"
]);

const CUSTOMER_ACCOUNT_API_VERSION =
  process.env.CUSTOMER_ACCOUNT_API_VERSION || "2026-10";

const LIST_ORDERS_LIMIT = 5;

const FRESH_TOKEN_MS = 5 * 60 * 1000;

const LIST_ORDERS_QUERY = `
  query RecentOrders($first: Int!) {
    customer {
      orders(first: $first, sortKey: PROCESSED_AT, reverse: true) {
        nodes {
          name
          processedAt
          financialStatus
          totalPrice { amount currencyCode }
          statusPageUrl
        }
      }
    }
  }
`;

function toolResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload
  };
}

function toolError(message) {
  return { error: { type: "internal_error", data: String(message) } };
}

export function getOrderTools(mcpClient) {
  const customerToolNames = new Set(
    (mcpClient?.customerTools || []).map((tool) => tool.name)
  );
  if (
    !customerToolNames.has("get_order_status") &&
    !customerToolNames.has("get_most_recent_order_status")
  ) {
    return [];
  }

  return [
    {
      name: CHECK_MY_ORDER,
      description:
        "Use for ANY order question: orders, order status, tracking, where is my order, order history. " +
        "Default (no arguments): lists the customer's orders. " +
        "Pass order_number when the customer gives one. " +
        "Pass recent:true ONLY when they ask about their latest / last / most recent order. " +
        "Never invent an order number.",
      input_schema: {
        type: "object",
        properties: {
          order_number: {
            type: "string",
            description: "Order number the customer gave."
          },
          recent: {
            type: "boolean",
            description:
              "true only for the latest / last / most recent order. Omit to list orders."
          }
        }
      }
    }
  ];
}

export function isOrderTool(toolName) {
  return toolName === CHECK_MY_ORDER;
}

export function filterOrderToolsForLlm(tools = []) {
  return tools.filter((tool) => !HIDDEN_ORDER_TOOL_NAMES.has(tool?.name));
}

function normalizeOrderNumber(value) {
  return String(value || "").replace(/[#\s]/g, "").trim();
}

export async function callOrderTool(mcpClient, conversationId, toolArgs = {}) {
  const orderNumber = normalizeOrderNumber(toolArgs.order_number);
  if (orderNumber) {
    return mcpClient.callCustomerTool("get_order_status", {
      order_number: orderNumber
    });
  }

  if (toolArgs.recent === true) {
    return mcpClient.callCustomerTool("get_most_recent_order_status", {});
  }

  return listRecentOrders(mcpClient, conversationId);
}

async function authRequired(mcpClient, conversationId) {
  const { url } = await generateAuthUrl(conversationId, mcpClient.shopId);
  return {
    error: {
      type: "auth_required",
      data: `You need to authorize the app to access your customer data. [Click here to authorize](${url})`
    }
  };
}

function customerGraphqlUrl(mcpClient) {
  const mcpUrl = String(mcpClient?.customerMcpEndpoint || "");
  if (!/\/customer\/api\/mcp\/?$/.test(mcpUrl)) return null;
  return mcpUrl.replace(
    /\/mcp\/?$/,
    `/${CUSTOMER_ACCOUNT_API_VERSION}/graphql`
  );
}

async function listRecentOrders(mcpClient, conversationId) {
  const graphqlUrl = customerGraphqlUrl(mcpClient);
  if (!graphqlUrl) {
    return toolError("Customer account API endpoint is not available");
  }

  const token = await getCustomerToken(conversationId);
  if (!token?.accessToken) {
    return authRequired(mcpClient, conversationId);
  }

  const response = await fetch(graphqlUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: token.accessToken
    },
    body: JSON.stringify({
      query: LIST_ORDERS_QUERY,
      variables: { first: LIST_ORDERS_LIMIT }
    })
  });

  if (response.status === 401) {
    await deleteCustomerToken(conversationId);
    mcpClient.customerAccessToken = "";
    return authRequired(mcpClient, conversationId);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    console.warn("[orders] list failed", response.status, text.slice(0, 300));

    // Token from an older login that lacked customer-account-api:full —
    // re-authorize so the new token includes it.
    // Skip if the token was just issued: re-authorizing would loop forever
    // when the store doesn't grant the GraphQL scope at all.
    const tokenAgeMs = Date.now() - new Date(token.updatedAt || 0).getTime();
    if (
      response.status === 403 &&
      /invalid scope/i.test(text) &&
      tokenAgeMs > FRESH_TOKEN_MS
    ) {
      await deleteCustomerToken(conversationId);
      mcpClient.customerAccessToken = "";
      return authRequired(mcpClient, conversationId);
    }

    return toolError(`Could not load orders (HTTP ${response.status})`);
  }

  const body = await response.json();
  if (body.errors?.length) {
    console.warn("[orders] list GraphQL errors", body.errors);
    return toolError(body.errors[0]?.message || "Could not load orders");
  }

  const orders = (body.data?.customer?.orders?.nodes || []).map((order) => ({
    order_number: order.name,
    placed_at: order.processedAt,
    payment_status: order.financialStatus,
    total: order.totalPrice
      ? `${order.totalPrice.amount} ${order.totalPrice.currencyCode}`
      : null,
    status_url: order.statusPageUrl
  }));

  return toolResult({
    orders,
    count: orders.length,
    note: orders.length
      ? "Most recent first. For details on one order, call check_my_order with its order_number."
      : "No orders found for this customer."
  });
}
