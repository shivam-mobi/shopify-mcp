/**
 * Sync SHOPIFY_APP_URL from .env into theme extension and Shopify config files.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const envPath = path.join(root, ".env");

function loadEnv() {
  if (!fs.existsSync(envPath)) {
    throw new Error(".env file not found. Add SHOPIFY_APP_URL to .env first.");
  }

  const env = {};
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index === -1) continue;
    env[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
  }
  return env;
}

function normalizeUrl(url) {
  return url.replace(/\/+$/, "");
}

function updateFile(filePath, updater) {
  if (!fs.existsSync(filePath)) return false;
  const original = fs.readFileSync(filePath, "utf8");
  const updated = updater(original);
  if (updated !== original) {
    fs.writeFileSync(filePath, updated);
    console.log(`Updated ${path.relative(root, filePath)}`);
  }
  return true;
}

const env = loadEnv();
const appUrl = normalizeUrl(env.SHOPIFY_APP_URL || "");

if (!appUrl) {
  throw new Error("SHOPIFY_APP_URL is missing in .env");
}

let url;
try {
  url = new URL(appUrl);
} catch {
  throw new Error(`SHOPIFY_APP_URL is not a valid URL: ${appUrl}`);
}

const appHost = url.hostname;

updateFile(path.join(root, "extensions/chat-bubble/blocks/chat-interface.liquid"), (content) =>
  content.replace(
    /apiUrl:\s*"[^"]*"/,
    `apiUrl: ${JSON.stringify(appUrl)}`
  )
);

// Swap the previous app origin for the new one everywhere in the toml so every
// redirect, event URI and allowed source keeps its path and list shape.
for (const file of fs.readdirSync(root)) {
  if (!file.startsWith("shopify.app") || !file.endsWith(".toml")) continue;

  updateFile(path.join(root, file), (content) => {
    const current = content.match(/application_url\s*=\s*"([^"]*)"/)?.[1];
    if (!current) return content;
    const previousOrigin = normalizeUrl(current);
    if (previousOrigin === appUrl) return content;
    return content.split(previousOrigin).join(appUrl);
  });
}

console.log(`SHOPIFY_APP_URL synced: ${appUrl}`);
console.log(`Allowed host: ${appHost}`);
