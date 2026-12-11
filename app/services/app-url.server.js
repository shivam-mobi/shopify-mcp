/**
 * Shared app URL helpers for server-side code.
 */
export function getAppUrl() {
  const url = process.env.SHOPIFY_APP_URL || "";
  return url.replace(/\/+$/, "");
}

export function getRedirectUrl() {
  return `${getAppUrl()}/auth/callback`;
}

export function getAppHostname() {
  if (!getAppUrl()) return "localhost";
  return new URL(getAppUrl()).hostname;
}
