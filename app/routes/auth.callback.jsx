import {
  getCodeVerifier,
  consumeCodeVerifier,
  storeCustomerToken,
  getCustomerToken,
  getCustomerAccountUrls
} from "../db.server";
import { getRedirectUrl } from "../services/app-url.server";

/**
 * Handle OAuth callback from Shopify Customer Account API.
 * Admin/store install OAuth uses /shopify/callback — keep these separate.
 */
export async function loader({ request }) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state") || "";
  const { conversationId, shopId } = parseOAuthState(state);

  if (!code) {
    return authHtmlResponse(
      "Authorization Failed",
      "Authorization code is missing. Close this window and try signing in again from chat.",
      { ok: false, status: 400 }
    );
  }

  if (!conversationId || !shopId) {
    return authHtmlResponse(
      "Authorization Failed",
      "Login state was invalid. Close this window and try signing in again from chat.",
      { ok: false, status: 400 }
    );
  }

  try {
    // Always exchange a fresh authorization code so a stale/invalid CustomerToken
    // cannot block re-login (previous "already authorized" short-circuit caused
    // success UI while order MCP still returned Unauthorized).
    const tokenResponse = await exchangeCodeForToken(code, state);

    try {
      const expiresAt = new Date();
      expiresAt.setSeconds(
        expiresAt.getSeconds() + (Number(tokenResponse.expires_in) || 3600)
      );

      await storeCustomerToken(
        conversationId,
        tokenResponse.access_token,
        expiresAt
      );

      console.log(
        "Stored customer token in database for conversation:",
        conversationId
      );
    } catch (error) {
      console.error("Failed to store token in database:", error);
      return authHtmlResponse(
        "Authorization Failed",
        "Signed in with Shopify, but saving the session failed. Close this window and try again.",
        { ok: false, status: 500 }
      );
    }

    return authHtmlResponse(
      "Authentication Successful",
      "You've been authenticated successfully. This window will close automatically.",
      { ok: true }
    );
  } catch (error) {
    console.error("Error exchanging code for token:", error);
    console.log("shopId", shopId);

    // Replay / double-open of callback after a successful exchange: verifier is
    // already consumed, but a valid token may already be stored.
    const existingToken = await getCustomerToken(conversationId);
    if (existingToken) {
      console.log(
        "[auth/callback] Token exchange failed but customer already has a valid token:",
        conversationId
      );
      return authHtmlResponse(
        "Authentication Successful",
        "You're signed in. This window will close automatically.",
        { ok: true }
      );
    }

    return authHtmlResponse(
      "Authorization Failed",
      error?.message ||
        "Failed to complete sign-in. Close this window and click the authorize link again.",
      { ok: false, status: 400 }
    );
  }
}

/**
 * state format: `${conversationId}-${shopId}` (shopId is numeric, last segment)
 */
function parseOAuthState(state) {
  const lastDash = String(state).lastIndexOf("-");
  if (lastDash <= 0) {
    return { conversationId: "", shopId: "" };
  }

  return {
    conversationId: state.slice(0, lastDash),
    shopId: state.slice(lastDash + 1)
  };
}

function authHtmlResponse(title, message, { ok, status } = {}) {
  const responseStatus = status || (ok ? 200 : 400);
  const color = ok ? "green" : "crimson";

  return new Response(
    `<!DOCTYPE html>
<html>
<head>
  <title>${title}</title>
  <script>
    window.onload = function() {
      document.getElementById('message').style.display = 'block';
      ${
        ok
          ? `setTimeout(function() {
        window.close();
        document.getElementById('fallback').style.display = 'block';
      }, 1500);`
          : `document.getElementById('fallback').style.display = 'block';`
      }
    }
  </script>
  <style>
    body { font-family: system-ui, sans-serif; text-align: center; padding-top: 100px; }
    #message { display: none; }
    #fallback { display: none; margin-top: 20px; }
    .status { color: ${color}; font-size: 18px; }
  </style>
</head>
<body>
  <div id="message">
    <h2>${title}</h2>
    <p class="status">${message}</p>
  </div>
  <div id="fallback">
    <p>You can close this window and return to your conversation.</p>
  </div>
</body>
</html>`,
    {
      status: responseStatus,
      headers: {
        "Content-Type": "text/html"
      }
    }
  );
}

/**
 * Exchange authorization code for access token
 * @param {string} code - The authorization code
 * @param {string} state - OAuth state
 * @returns {Promise<Object>} - The token response
 */
async function exchangeCodeForToken(code, state) {
  const clientId = process.env.SHOPIFY_API_KEY;
  const { conversationId, shopId } = parseOAuthState(state);
  if (!clientId || !shopId) {
    throw new Error(
      "SHOPIFY_API_KEY and shop id are required for customer login"
    );
  }

  const redirectUri = getRedirectUrl();
  const tokenUrl = await getTokenUrl(conversationId);

  if (!tokenUrl) {
    throw new Error("Token URL not found");
  }

  const verifierRecord = await getCodeVerifier(state);
  const codeVerifier = verifierRecord?.verifier || "";

  if (!codeVerifier) {
    console.warn("Code verifier not found for state:", state);
    throw new Error(
      "PKCE code_verifier missing for this login. Please click the authorize link again and complete login in one try."
    );
  }

  const requestBody = {
    grant_type: "authorization_code",
    client_id: clientId,
    code: code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier
  };

  const formData = new URLSearchParams();
  for (const [key, value] of Object.entries(requestBody)) {
    formData.append(key, value);
  }

  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: formData
  });

  if (!response.ok) {
    console.log("Request id", response.headers.get("x-request-id"));
    console.log("conversation_id", conversationId);
    const errorText = await response.text();
    throw new Error(`Token exchange failed: ${response.status} ${errorText}`);
  }

  // Only consume after Shopify accepts the code (allows safe retry on network errors).
  await consumeCodeVerifier(state);

  return response.json();
}

/**
 * Get the token URL from the customer account URL
 * @param {string} conversationId - The conversation ID
 * @returns {Promise<string|null>} - The token URL or null if not found
 */
async function getTokenUrl(conversationId) {
  const { tokenUrl } = await getCustomerAccountUrls(conversationId);
  return tokenUrl;
}
