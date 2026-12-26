/**
 * Garmin Personal API MCP Server on Cloudflare Workers
 * Zero-server, zero-Python, 100% free-tier compatible remote MCP & REST endpoint.
 */

const GARMIN_BASE_URL = "https://personal.connectapi.garmin.com";
const TOKEN_TTL_MS = 5.5 * 60 * 60 * 1000; // Refresh slightly before 6h expiry

// Only the selected account is passed into Garmin requests. Never fall back from a
// requested second account to the primary, even when a key is missing or invalid.
const DEFAULT_ACCOUNT = "ultranenb";
const SECONDARY_ACCOUNT = "secondary";
const ACCOUNT_SECRET = Object.freeze({ ultranenb: "GARMIN_PERSONAL_API_KEY", secondary: "GARMIN_PERSONAL_API_KEY_SECONDARY" });
const ACCOUNT_ARGUMENT = { type:"string", enum:[DEFAULT_ACCOUNT, SECONDARY_ACCOUNT], default:DEFAULT_ACCOUNT,
  description:"Garmin account alias. Omit for ultranenb (original account); specify secondary explicitly for the second account." };
const tokenCache = new Map(); // one independent entry per account; key fingerprint invalidates on secret rotation
function selectAccount(account = DEFAULT_ACCOUNT) {
  if (typeof account !== "string" || !Object.hasOwn(ACCOUNT_SECRET, account)) throw new Error("account must be ultranenb or secondary");
  return account;
}
function normalizeKey(input) {
  return typeof input === "string" ? input.trim().replace(/^apikey\s+/i, "").trim() : "";
}
function accountContext(env, input) {
  const account = selectAccount(input);
  const apiKey = normalizeKey(env[ACCOUNT_SECRET[account]]);
  if (!apiKey) throw new Error(`Garmin account ${account}: API Key secret is not configured.`);
  if (/[\s<>]/.test(apiKey)) throw new Error(`Garmin account ${account}: API Key format is invalid.`);
  if (account === SECONDARY_ACCOUNT && apiKey === normalizeKey(env.GARMIN_PERSONAL_API_KEY)) {
    throw new Error("The secondary Garmin API Key must be distinct from the original account key.");
  }
  return Object.freeze({ account, apiKey, TIMEZONE: env.TIMEZONE || "Asia/Taipei" });
}
function listAccounts(env) {
  const primary = normalizeKey(env.GARMIN_PERSONAL_API_KEY);
  const secondary = normalizeKey(env.GARMIN_PERSONAL_API_KEY_SECONDARY);
  return { default_account:DEFAULT_ACCOUNT, accounts:[
    { account:DEFAULT_ACCOUNT, configured: Boolean(primary) },
    { account:SECONDARY_ACCOUNT, configured: Boolean(secondary && secondary !== primary) }
  ], note:"Configuration only; a successful data query is required to verify each account. Always explicitly select secondary for the second account." };
}

const MCP_TOOLS = [
  {
    name: "get_garmin_health",
    description:
      "Read-only query of daily Garmin health metrics: steps, calories, Body Battery, sleep duration/score, overnight HRV, and recent workout.",
    inputSchema: {
      type: "object",
      properties: {
        date: {
          type: "string",
          description:
            "Target date in YYYY-MM-DD, or 'today' / 'yesterday' (defaults to 'today').",
        },
      },
    },
  },
  {
    name: "get_garmin_activities",
    description: "Read-only list of recent Garmin activities/workouts.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: "Number of recent activities to fetch (1-20, default 5).",
        },
      },
    },
  },
  {
    name: "get_garmin_activities_by_date",
    description: "Read-only historical Garmin activities within an inclusive local date range. Use get_garmin_activity_types for valid sport keys. Follow next_start until it is null; a short page does not prove the end.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: "object", additionalProperties: false,
      required: ["start_date", "end_date"],
      properties: {
        start_date: { type: "string", description: "First local date, YYYY-MM-DD" },
        end_date: { type: "string", description: "Last local date, YYYY-MM-DD (inclusive)" },
        activity_type: { type: "string", description: "Parent type key, e.g. running; omit for all" },
        activity_sub_type: { type: "string", description: "Optional child type key; requires activity_type" },
        start: { type: "integer", minimum: 0, default: 0, description: "Offset (use next_start from the previous page)" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        include_raw: { type: "boolean", default: false, description: "Include unmodified Garmin activity records (may contain personal data). Only request when needed." },
      },
    },
  },
  {
    name: "get_garmin_activity_types",
    description: "Read-only Garmin activity type keys and subtype hierarchy for historical search filters.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_garmin_activity_fit",
    description: "Read the original Garmin activity archive by a verified activity_id from historical search. Returns a private embedded ZIP resource; parse its FIT file(s) if present. Never assumes FIT is present. No public URL or token is generated.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: { type: "object", additionalProperties: false, required: ["activity_id"], properties: {
      activity_id: { type: "string", pattern: "^[1-9][0-9]*$", description: "Exact Garmin Activity ID from the activity list (string)" },
    } },
  },
  {
    name: "get_garmin_readonly_catalog",
    description: "List documented Garmin Personal API datasets, required arguments, and ranges; no biometric data is fetched. Availability depends on the user's Garmin entitlement and device.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_garmin_readonly_data",
    description: "Fetch one documented Garmin Personal API dataset without dropping original fields. Use the catalog to select the dataset and arguments. Health data is private; request only relevant datasets, at most 31 dates per request.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: { type: "object", additionalProperties: false, required: ["dataset"], properties: {
      dataset: { type: "string", description: "Exact dataset key from get_garmin_readonly_catalog" },
      date: { type: "string", description: "YYYY-MM-DD for single-day datasets" },
      start_date: { type: "string" }, end_date: { type: "string" },
      today_date: { type: "string", description: "YYYY-MM-DD; menstrual cycle day view only" },
      activity_id: { type: "string", description: "Exact positive Activity ID" },
      chunks: { type: "integer", minimum: 1, maximum: 100, description: "Optional Body Battery chunks" },
      sport: { type: "array", maxItems: 10, items: {type:"string"}, description: "Optional VO2max sport keys" },
    } },
  },
  {
    name:"get_garmin_accounts",
    description:"List the two supported account aliases, default selection and whether separate keys are configured. Does not expose keys or personal data.",
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true},
    inputSchema:{type:"object",properties:{},additionalProperties:false},
  },
];
for (const tool of MCP_TOOLS) {
  if (!["get_garmin_accounts", "get_garmin_readonly_catalog"].includes(tool.name)) {
    tool.inputSchema.properties.account = ACCOUNT_ARGUMENT;
    tool.description += " Specify account=secondary for the second account; default is ultranenb. Never combine account data implicitly.";
  }
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id",
  "Access-Control-Expose-Headers": "WWW-Authenticate",
};

/**
 * Create a JSON HTTP response with CORS headers.
 */
function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

/**
 * Create a JSON-RPC 2.0 response envelope.
 */
function jsonRpcResult(id, result) {
  return jsonResponse({ jsonrpc: "2.0", id: id ?? null, result });
}

/**
 * Create a JSON-RPC 2.0 error envelope.
 */
function jsonRpcError(id, code, message) {
  return jsonResponse({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  });
}

/**
 * Resolve date keywords ('today', 'yesterday', or YYYY-MM-DD) in the target timezone.
 */
function resolveDate(input = "today", timeZone = "Asia/Taipei") {
  const normalized = (input || "today").trim().toLowerCase();
  const now = new Date();

  if (normalized === "yesterday") {
    now.setDate(now.getDate() - 1);
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    return normalized;
  }

  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * Validate incoming request: legacy MCP_ACCESS_TOKEN (?token= or Bearer),
 * or a valid HMAC-signed OAuth access_token (Bearer).
 */
async function authorize(request, env) {
  const expected = env.MCP_ACCESS_TOKEN;
  if (!expected) {
    return {
      ok: false,
      status: 500,
      message: "Server misconfigured: MCP_ACCESS_TOKEN secret is not set.",
    };
  }

  const url = new URL(request.url);
  const queryToken = url.searchParams.get("token") || "";
  const authHeader = request.headers.get("Authorization") || "";
  const bearerToken = authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : "";

  const [q, b] = await Promise.all([
    queryToken ? safeEqual(queryToken, expected) : false,
    bearerToken ? safeEqual(bearerToken, expected) : false,
  ]);
  if (q || b) return { ok: true };

  if (bearerToken && (await verifyToken(bearerToken, expected, "access"))) {
    return { ok: true };
  }
  return { ok: false, status: 401, message: "Unauthorized" };
}

// ---------------------------------------------------------------------------
// Stateless single-user OAuth 2.1 + PKCE (HMAC-SHA256 signed tokens, no KV)
// ---------------------------------------------------------------------------

const CODE_TTL_S = 5 * 60;
const ACCESS_TTL_S = 24 * 60 * 60;
const REFRESH_TTL_S = 30 * 24 * 60 * 60;

const enc = new TextEncoder();

function b64urlEncode(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

/** Constant-time string comparison (compares fixed-length SHA-256 digests). */
async function safeEqual(a, b) {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(a ?? ""))),
    crypto.subtle.digest("SHA-256", enc.encode(String(b ?? ""))),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/** Sign a payload into `<b64url(json)>.<b64url(hmac)>`. */
async function signToken(payload, secret) {
  const body = b64urlEncode(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(body));
  return `${body}.${b64urlEncode(new Uint8Array(sig))}`;
}

/** Verify signature, expected type and expiry. Returns payload or null. */
async function verifyToken(token, secret, typ) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      b64urlDecode(parts[1]),
      enc.encode(parts[0])
    );
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    if (payload.typ !== typ) return null;
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

const nowS = () => Math.floor(Date.now() / 1000);

function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function escapeHtml(s) {
  return String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );
}

function oauthJson(payload, status = 200, extra = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extra,
    },
  });
}

function oauthError(error, description, status = 400) {
  return oauthJson({ error, error_description: description }, status);
}

function protectedResourceMetadata(origin) {
  return oauthJson({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
  });
}

function authorizationServerMetadata(origin) {
  return oauthJson({
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
  });
}

/** POST /register — stateless Dynamic Client Registration (client_id is signed). */
async function handleRegister(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return oauthError("invalid_client_metadata", "Body must be JSON");
  }
  const uris = body?.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === "string" && isHttpUrl(u))) {
    return oauthError("invalid_redirect_uri", "redirect_uris must be a non-empty array of http(s) URLs");
  }
  const clientName = typeof body.client_name === "string" ? body.client_name.slice(0, 100) : "MCP Client";
  const issuedAt = nowS();
  const clientId = await signToken(
    { typ: "client", redirect_uris: uris, client_name: clientName, iat: issuedAt },
    env.MCP_ACCESS_TOKEN
  );
  return oauthJson(
    {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      client_name: clientName,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    201
  );
}

function authorizePage(params, { error = "", clientName = "" } = {}) {
  const hidden = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope"]
    .map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(params[k] ?? "")}">`)
    .join("\n    ");
  const html = `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Garmin MCP 授權 / Authorize</title>
<style>
body{font-family:system-ui,sans-serif;max-width:420px;margin:12vh auto;padding:0 20px;color:#222}
h1{font-size:1.3rem}code{word-break:break-all;background:#f2f2f2;padding:1px 4px;border-radius:4px}
input[type=password]{width:100%;padding:10px;font-size:1rem;box-sizing:border-box;margin:8px 0}
button{width:100%;padding:12px;font-size:1rem;border:0;border-radius:8px;background:#0b6bcb;color:#fff;cursor:pointer}
.err{color:#b00020;margin:8px 0}
</style></head><body>
<h1>🔐 授權存取 Garmin 資料<br><small>Authorize access to your Garmin data</small></h1>
<p>應用程式 / Client：<strong>${escapeHtml(clientName || params.client_id?.slice(0, 20) || "unknown")}</strong></p>
<p>授權後將導回 / Redirect to：<br><code>${escapeHtml(params.redirect_uri)}</code></p>
${error ? `<div class="err">${escapeHtml(error)}</div>` : ""}
<form method="POST" action="/authorize">
    ${hidden}
<label>密碼 / Password (MCP_ACCESS_TOKEN)
<input type="password" name="password" autocomplete="current-password" autofocus required></label>
<button type="submit">允許授權 / Allow</button>
</form></body></html>`;
  return new Response(html, {
    status: error ? 401 : 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** Validate client_id (signed) and that redirect_uri is registered for it. */
async function validateAuthorizeParams(params, env) {
  const client = await verifyToken(params.client_id, env.MCP_ACCESS_TOKEN, "client");
  if (!client) return { error: "Invalid client_id (please re-register the client)." };
  if (!isHttpUrl(params.redirect_uri) || !client.redirect_uris.includes(params.redirect_uri)) {
    return { error: "redirect_uri is not registered for this client." };
  }
  if (!params.code_challenge) return { error: "code_challenge is required (PKCE)." };
  if ((params.code_challenge_method || "S256") !== "S256") {
    return { error: "Only code_challenge_method=S256 is supported." };
  }
  return { client };
}

async function handleAuthorize(request, env) {
  const url = new URL(request.url);

  if (request.method === "GET") {
    const params = Object.fromEntries(url.searchParams);
    const v = await validateAuthorizeParams(params, env);
    if (v.error) {
      return new Response(v.error, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    return authorizePage({ ...params, code_challenge_method: "S256" }, { clientName: v.client.client_name });
  }

  const form = new URLSearchParams(await request.text());
  const params = Object.fromEntries(form);
  const v = await validateAuthorizeParams(params, env);
  if (v.error) {
    return new Response(v.error, { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  if (!(await safeEqual(params.password, env.MCP_ACCESS_TOKEN))) {
    return authorizePage(params, { error: "密碼錯誤 / Wrong password", clientName: v.client.client_name });
  }

  const code = await signToken(
    {
      typ: "code",
      client_id: params.client_id,
      redirect_uri: params.redirect_uri,
      code_challenge: params.code_challenge,
      code_challenge_method: "S256",
      scope: params.scope || "",
      exp: nowS() + CODE_TTL_S,
    },
    env.MCP_ACCESS_TOKEN
  );
  const target = new URL(params.redirect_uri);
  target.searchParams.set("code", code);
  if (params.state) target.searchParams.set("state", params.state);
  return new Response(null, {
    status: 302,
    headers: { Location: target.toString(), "Cache-Control": "no-store" },
  });
}

async function issueTokens(env, clientId, scope) {
  const t = nowS();
  const [access, refresh] = await Promise.all([
    signToken({ typ: "access", client_id: clientId, scope, exp: t + ACCESS_TTL_S }, env.MCP_ACCESS_TOKEN),
    signToken({ typ: "refresh", client_id: clientId, scope, exp: t + REFRESH_TTL_S }, env.MCP_ACCESS_TOKEN),
  ]);
  return oauthJson({
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_S,
    refresh_token: refresh,
    scope,
  });
}

async function handleToken(request, env) {
  const form = new URLSearchParams(await request.text());
  const grant = form.get("grant_type");

  if (grant === "authorization_code") {
    const payload = await verifyToken(form.get("code"), env.MCP_ACCESS_TOKEN, "code");
    if (!payload) return oauthError("invalid_grant", "Invalid or expired authorization code");
    if (form.get("redirect_uri") !== payload.redirect_uri) {
      return oauthError("invalid_grant", "redirect_uri mismatch");
    }
    if (form.get("client_id") && form.get("client_id") !== payload.client_id) {
      return oauthError("invalid_grant", "client_id mismatch");
    }
    const verifier = form.get("code_verifier") || "";
    if (verifier.length < 43 || verifier.length > 128) {
      return oauthError("invalid_grant", "Invalid code_verifier");
    }
    const digest = await crypto.subtle.digest("SHA-256", enc.encode(verifier));
    if (!(await safeEqual(b64urlEncode(new Uint8Array(digest)), payload.code_challenge))) {
      return oauthError("invalid_grant", "PKCE verification failed");
    }
    return issueTokens(env, payload.client_id, payload.scope);
  }

  if (grant === "refresh_token") {
    const payload = await verifyToken(form.get("refresh_token"), env.MCP_ACCESS_TOKEN, "refresh");
    if (!payload) return oauthError("invalid_grant", "Invalid or expired refresh token");
    return issueTokens(env, payload.client_id, payload.scope);
  }

  return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token");
}

/** Returns a Response for OAuth/discovery routes, or null if not an OAuth route. */
async function handleOAuthRoutes(request, env, url) {
  const p = url.pathname;
  const origin = url.origin;
  if (request.method === "GET") {
    if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp") {
      return protectedResourceMetadata(origin);
    }
    if (p === "/.well-known/oauth-authorization-server") return authorizationServerMetadata(origin);
  }
  if (!env.MCP_ACCESS_TOKEN) return null;
  if (p === "/register" && request.method === "POST") return handleRegister(request, env);
  if (p === "/authorize" && (request.method === "GET" || request.method === "POST")) {
    return handleAuthorize(request, env);
  }
  if (p === "/token" && request.method === "POST") return handleToken(request, env);
  return null;
}

/**
 * Exchange GARMIN_PERSONAL_API_KEY for a Garmin Bearer token, caching in isolate memory.
 */
async function getGarminToken(ctx, forceRefresh = false) {
  // No key value, token or fingerprint is ever returned to the MCP caller.
  const fingerprint = b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(ctx.apiKey))));
  let entry = tokenCache.get(ctx.account);
  if (!entry || entry.fingerprint !== fingerprint) {
    entry = { fingerprint, token:null, expiresAt:0, pending:null };
    tokenCache.set(ctx.account, entry);
  }
  if (!forceRefresh && entry.token && Date.now() < entry.expiresAt) return entry.token;
  if (entry.pending) return entry.pending;
  if (forceRefresh) { entry.token = null; entry.expiresAt = 0; }
  const pending = (async () => {
    const resp = await fetch(`${GARMIN_BASE_URL}/personalapitoken-service/personal-api/personal-api-key/token`, {
      method:"POST", redirect:"error", headers:{ Authorization:`ApiKey ${ctx.apiKey}`, Accept:"*/*" },
    });
    if (!resp.ok) throw new Error(`Garmin token exchange failed for ${ctx.account} (HTTP ${resp.status})`);
    let token = (await resp.text()).trim();
    try {
      const parsed = JSON.parse(token);
      token = typeof parsed === "string" ? parsed : parsed?.access_token ?? parsed?.token;
    } catch { /* Garmin may provide a plaintext token. */ }
    if (typeof token !== "string" || !token.trim() || /[<>{}\s]/.test(token)) throw new Error(`Garmin token response invalid for ${ctx.account}`);
    const clean = token.trim();
    entry.token = clean;
    entry.expiresAt = Date.now() + TOKEN_TTL_MS;
    return clean;
  })();
  entry.pending = pending;
  try { return await pending; }
  finally { if (entry.pending === pending) entry.pending = null; }
}

/**
 * Fetch a Garmin Personal API endpoint with automatic single retry on 401.
 */
async function fetchGarminResponse(path, env, accept = "application/json") {
  const doFetch = async (token) =>
    fetch(`${GARMIN_BASE_URL}${path}`, {
      redirect: "error",
      headers: { Authorization: `Bearer ${token}`, Accept: accept },
    });
  let resp = await doFetch(await getGarminToken(env));
  if (resp.status === 401) resp = await doFetch(await getGarminToken(env, true));
  return resp;
}

async function fetchGarmin(path, env) {
  const resp = await fetchGarminResponse(path, env);
  if (!resp.ok) {
    return { __upstreamError: true, status: resp.status };
  }
  return resp.json();
}

/**
 * Collect an upstream error message (or null) from a fetchGarmin() result.
 */
function upstreamError(label, result) {
  if (!result?.__upstreamError) return null;
  return `${label}: HTTP ${result.status}${result.detail ? ` ${result.detail}` : ""}`;
}

/** First non-null/undefined value among candidates, else null. */
function pick(...vals) {
  for (const v of vals) if (v !== undefined && v !== null) return v;
  return null;
}

/** Percentage of part within total, 1 decimal; null if not computable. */
function pct(part, total) {
  if (typeof part !== "number" || !total || typeof total !== "number") return null;
  return Number(((part / total) * 100).toFixed(1));
}

/**
 * Format a Garmin timestamp as local "YYYY-MM-DDTHH:mm".
 * Accepts epoch-ms "local" values (local wall clock encoded as UTC), epoch-ms GMT
 * values (converted into timeZone), or ISO-like strings (passed through, trimmed).
 */
function formatLocalTime(localMs, gmtMs, timeZone) {
  if (typeof localMs === "string") return localMs.slice(0, 16);
  if (typeof localMs === "number") return new Date(localMs).toISOString().slice(0, 16);
  if (typeof gmtMs === "number") {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(new Date(gmtMs))
        .map((x) => [x.type, x.value])
    );
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
  }
  return null;
}

/**
 * Aggregate daily biometric metrics for a given date.
 */
async function getGarminHealth(dateInput, env, { debug = false } = {}) {
  const dateStr = resolveDate(dateInput, env.TIMEZONE || "Asia/Taipei");

  const [sumData, sleepData, hrvData] = await Promise.all([
    fetchGarmin(
      `/usersummary-service/v2/dailysummaries?startDate=${dateStr}&endDate=${dateStr}`,
      env
    ),
    fetchGarmin(`/sleep-service/sleep/dailySleep?date=${dateStr}`, env),
    fetchGarmin(`/hrv-service/hrv/${dateStr}`, env),
  ]);

  const errors = {};
  for (const [label, result] of [
    ["daily_summary", sumData],
    ["sleep", sleepData],
    ["hrv", hrvData],
  ]) {
    const msg = upstreamError(label, result);
    if (msg) errors[label] = msg;
  }

  const ok = (r) => (r?.__upstreamError ? null : r);
  const sumRaw = ok(sumData);
  const sum =
    (Array.isArray(sumRaw) ? sumRaw[0] : null) ||
    sumRaw?.dailySummaries?.[0] ||
    sumRaw?.summaries?.[0] ||
    sumRaw?.data?.[0] ||
    (sumRaw && !Array.isArray(sumRaw) ? sumRaw : null) ||
    {};
  const sleepDto = ok(sleepData)?.dailySleepDTO || ok(sleepData) || {};
  const hrvSummary = ok(hrvData)?.hrvSummary || {};

  const tz = env.TIMEZONE || "Asia/Taipei";
  const deepS = sleepDto.deepSleepSeconds;
  const remS = sleepDto.remSleepSeconds;
  const lightS = sleepDto.lightSleepSeconds;
  const stageTotal = [deepS, remS, lightS].every((v) => typeof v === "number")
    ? deepS + remS + lightS
    : null;
  const sleepTotal = sleepDto.sleepTimeSeconds || stageTotal;
  const baseline = hrvSummary.baseline || {};
  const baseLow = pick(baseline.balancedLow, baseline.lowUpper);
  const baseHigh = baseline.balancedUpper ?? null;

  const result = {
    account: env.account,
    date: dateStr,
    steps: sum.movement?.steps?.value ?? sum.totalSteps ?? sum.steps ?? null,
    resting_heart_rate:
      sum.heartRate?.restingValue ?? sum.restingHeartRate ?? null,
    stress_avg: sum.stress?.avgLevel ?? sum.averageStressLevel ?? null,
    calories_total:
      sum.calories?.burnedTotal ?? sum.totalKilocalories ?? null,
    body_battery_latest:
      sum.bodyBattery?.latestValue ?? sum.bodyBatteryMostRecentValue ?? null,
    body_battery_max:
      sum.bodyBattery?.maxValue ?? sum.bodyBatteryHighestValue ?? null,
    sleep_hours: sleepDto.sleepTimeSeconds
      ? Number((sleepDto.sleepTimeSeconds / 3600).toFixed(1))
      : null,
    sleep_score: sleepDto.sleepScores?.overall?.value ?? null,
    hrv_last_night_avg: hrvSummary.lastNightAvg ?? null,
    hrv_status: hrvSummary.status ?? null,

    // --- Extended fields (null when absent) ---
    calories_resting: pick(sum.calories?.burnedResting, sum.bmrKilocalories),
    calories_active: pick(sum.calories?.burnedActive, sum.activeKilocalories),
    distance_m: pick(
      sum.movement?.steps?.distanceInMeters,
      sum.movement?.distance?.value,
      sum.totalDistanceMeters,
      sum.distanceMeters
    ),
    step_goal: pick(sum.movement?.steps?.goal, sum.dailyStepGoal, sum.stepGoal),
    body_battery_charged: pick(
      sum.bodyBattery?.chargedValue,
      sum.bodyBatteryChargedValue
    ),
    body_battery_drained: pick(
      sum.bodyBattery?.drainedValue,
      sum.bodyBatteryDrainedValue
    ),
    sleep_start: formatLocalTime(
      sleepDto.sleepStartTimestampLocal,
      sleepDto.sleepStartTimestampGMT,
      tz
    ),
    sleep_end: formatLocalTime(
      sleepDto.sleepEndTimestampLocal,
      sleepDto.sleepEndTimestampGMT,
      tz
    ),
    sleep_deep_pct: pct(deepS, sleepTotal),
    sleep_rem_pct: pct(remS, sleepTotal),
    sleep_light_pct: pct(lightS, sleepTotal),
    awake_count: pick(sleepDto.awakeCount, sleepDto.awakeSleepCount),
    hrv_weekly_avg: hrvSummary.weeklyAvg ?? null,
    hrv_baseline:
      baseLow !== null && baseHigh !== null ? { low: baseLow, high: baseHigh } : null,
  };
  const water = pick(
    sum.hydration?.intakeInML,
    sum.hydrationIntakeInML,
    sum.hydrationIntake,
    sum.waterIntakeInML
  );
  if (water !== null) result.water_ml = water;
  if (Object.keys(errors).length) result.errors = errors;
  if (debug) result.raw = { daily_summary: sumData, sleep: sleepData, hrv: hrvData };
  return result;
}

/**
 * Fetch recent Garmin activities.
 */
async function getGarminActivities(limitInput, env) {
  const limit = Math.min(Math.max(Math.trunc(Number(limitInput)) || 5, 1), 20);
  const raw = await fetchGarmin(`/activitylist-service/activities/search/activities?start=0&limit=${limit}`, env);
  if (raw?.__upstreamError) return raw;
  return activityRows(raw).map(act => ({ ...activitySummary(act), account:env.account }));
}

function activityRows(raw) {
  const rows = Array.isArray(raw) ? raw : raw?.activities ?? raw?.data;
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new Error("Garmin activity response schema is not recognized; no data inferred.");
  }
  return rows;
}

function exactId(value) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return null;
  const id = String(value ?? "");
  return /^[1-9][0-9]{0,29}$/.test(id) ? id : null;
}

function metric(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function activitySummary(act) {
  const duration = metric(act.duration);
  const distance = metric(act.distance);
  return {
    activity_id: exactId(act.activityId ?? act.activity_id),
    name: act.activityName || "Activity",
    type: act.activityType?.typeKey || null,
    start_time_local: act.startTimeLocal || null,
    start_time_gmt: act.startTimeGMT || null,
    duration_seconds: duration,
    duration_minutes: duration === null ? null : Math.round(duration / 60),
    distance_meters: distance,
    distance_km: distance === null ? null : Number((distance / 1000).toFixed(2)),
    calories: metric(act.calories),
    avg_hr: metric(act.averageHR),
    max_hr: metric(act.maxHR),
    avg_power: metric(act.avgPower ?? act.averagePower),
    avg_running_cadence: metric(act.averageRunningCadenceInStepsPerMinute),
  };
}

function validDate(value, field) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`${field} must be YYYY-MM-DD`);
  const d = new Date(value + "T00:00:00Z");
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== value) throw new Error(`${field} is not a calendar date`);
  return value;
}

function nonnegativeInt(value, fallback, max, field) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new Error(`${field} must be an integer from 0 to ${max}`);
  return value;
}

function sportKey(value, field) {
  if (value === undefined || value === "all") return null;
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(value)) throw new Error(`${field} is not a valid type key`);
  return value;
}

function requireUpstreamSuccess(raw, label) {
  if (raw?.__upstreamError) throw new Error(`${label}: Garmin API HTTP ${raw.status}`);
  return raw;
}

async function getGarminActivitiesByDate(args, env) {
  const start_date = validDate(args.start_date, "start_date");
  const end_date = validDate(args.end_date, "end_date");
  if (start_date > end_date) throw new Error("start_date must not be after end_date");
  const start = nonnegativeInt(args.start, 0, 1000000, "start");
  const limit = nonnegativeInt(args.limit, 20, 100, "limit");
  if (!limit) throw new Error("limit must be at least 1");
  const type = sportKey(args.activity_type, "activity_type");
  const subtype = sportKey(args.activity_sub_type, "activity_sub_type");
  if (subtype && !type) throw new Error("activity_sub_type requires activity_type");
  const query = new URLSearchParams({ start: String(start), limit: String(limit), startDate: start_date, endDate: end_date });
  if (type) query.set("activityType", type);
  if (subtype) query.set("activitySubType", subtype);
  const raw = requireUpstreamSuccess(await fetchGarmin(`/activitylist-service/activities/search/activities?${query}`, env), "Activity search");
  const originals = activityRows(raw);
  const rows = originals.map(act => ({ ...activitySummary(act), account:env.account }));
  if (args.include_raw === true) rows.forEach((row, index) => { row.raw = originals[index]; });
  return { account:env.account, start_date, end_date, activity_type: type, activity_sub_type: subtype, start, limit, returned: rows.length,
    next_start: rows.length ? start + rows.length : null,
    missing_activity_ids: rows.filter(row => !row.activity_id).length, activities: rows };
}

// Documented Garmin Personal API read-only surface. Each route is fixed;
// user inputs are validated dates, activity IDs or constrained query values.
const READONLY_DATASETS = Object.freeze({
  daily_stress: ["range", (a,b) => `/usersummary-service/stats/stress/daily/${a}/${b}`],
  daily_steps: ["range", (a,b) => `/usersummary-service/stats/steps/daily/${a}/${b}`],
  daily_hydration: ["range", (a,b) => `/usersummary-service/stats/hydration/daily/${a}/${b}`],
  weight_goals: ["range", (a,b) => `/goal-service/goal/user/effective/weightgoal/${a}/${b}`],
  weight_measurements: ["range", (a,b) => `/weight-service/weight/range/${a}/${b}?includeAll=true`],
  food_logs: ["date", a => `/nutrition-service/food/logs/${a}`],
  profile_settings: ["none", () => "/userprofile-service/userprofile/settings"],
  daily_sleep: ["date", a => `/sleep-service/sleep/dailySleep?date=${a}`],
  sleep_summaries: ["range", (a,b) => `/sleep-service/sleep/dailySleepSummariesByDate?startDate=${a}&endDate=${b}`],
  body_battery: ["range", (a,b,args) => {
    const q = new URLSearchParams({startDate:a,endDate:b});
    if (args.chunks !== undefined) {
      const n = nonnegativeInt(args.chunks,1,100,"chunks");
      if (!n) throw new Error("chunks must be positive");
      q.set("chunks",String(n));
    }
    return "/wellness-service/wellness/bodyBattery/reports/daily?"+q;
  }],
  daily_summaries: ["range", (a,b) => `/usersummary-service/v2/dailysummaries?startDate=${a}&endDate=${b}`],
  daily_hrv: ["date", a => `/hrv-service/hrv/${a}`],
  hrv_summaries: ["range", (a,b) => `/hrv-service/hrv/daily/${a}/${b}`],
  vo2_max: ["range", (a,b,args) => {
    const q = new URLSearchParams();
    if (args.sport !== undefined) {
      if (!Array.isArray(args.sport) || args.sport.length > 10) throw new Error("sport must be a list of up to 10 sport keys");
      for (const sport of args.sport) {
        const k = sportKey(sport,"sport"); if (!k) throw new Error("sport must be a specific sport key");
        q.append("sport",k);
      }
    }
    return `/metrics-service/metrics/maxmet/daily/${a}/${b}`+(q.size?"?"+q:"");
  }],
  heart_rate_zones: ["none", () => "/biometric-service/heartRateZones/v2"],
  fitness_age: ["date", a => `/fitnessage-service/fitnessage/v2/${a}`],
  daily_heart_rate: ["date", a => `/wellness-service/wellness/dailyHeartRate?date=${a}`],
  menstrual_cycle_summary: ["date", a => `/periodichealth-service/menstrualcycle/summary/${a}`],
  menstrual_cycle_day_view: ["date_pair", (a,b) => `/periodichealth-service/menstrualcycle/dayview/${a}?todayDate=${b}`],
  daily_spo2: ["date", a => `/wellness-service/wellness/daily/spo2acclimation/${a}`],
  wellness_activity: ["range", (a,b) => `/wellnessactivity-service/activity/summary/range/${a}/${b}`],
  activity_details: ["id", id => `/activity-service/activity/${id}`],
  activity_workouts: ["id", id => `/activity-service/activity/${id}/workouts`],
});
function readonlyCatalog() {
  return { source:"Garmin official Personal API Python client", max_days_per_range:31,
    availability:"Documented, not proof of device or account data availability.", accounts:[DEFAULT_ACCOUNT,SECONDARY_ACCOUNT], default_account:DEFAULT_ACCOUNT,
    datasets:Object.entries(READONLY_DATASETS).map(([dataset,[kind]]) => ({
      dataset, required: {range:["start_date","end_date"], date:["date"], date_pair:["date","today_date"], id:["activity_id"], none:[]}[kind],
      optional: dataset === "body_battery" ? ["chunks"] : dataset === "vo2_max" ? ["sport"] : [],
    })),
    other_tools:["get_garmin_health","get_garmin_activities","get_garmin_activities_by_date","get_garmin_activity_types","get_garmin_activity_fit","get_garmin_accounts"],
  };
}
async function getReadonlyData(args,env) {
  if (typeof args.dataset !== "string" || !Object.hasOwn(READONLY_DATASETS,args.dataset)) throw new Error("Unknown documented read-only dataset");
  const [kind,route]=READONLY_DATASETS[args.dataset];
  let a,b;
  if (kind==="range") {
    a=validDate(args.start_date,"start_date"); b=validDate(args.end_date,"end_date");
    if (a>b || (Date.parse(b)-Date.parse(a))/86400000>=31) throw new Error("Choose an inclusive range of 1–31 days");
  } else if (kind==="date" || kind==="date_pair") {
    a=validDate(args.date,"date");
    if(kind==="date_pair") b=validDate(args.today_date,"today_date");
  } else if(kind==="id") {
    a=exactId(args.activity_id);
    if(!a) throw new Error("activity_id must be the exact positive Garmin Activity ID");
  }
  const path=route(a,b,args);
  const data=requireUpstreamSuccess(await fetchGarmin(path,env),args.dataset);
  return {account:env.account,dataset:args.dataset,data};
}

const MAX_ORIGINAL_BYTES = 4 * 1024 * 1024;
async function readBoundedArchive(response) {
  const declaredSize = Number(response.headers.get("Content-Length"));
  if (declaredSize > MAX_ORIGINAL_BYTES) throw new Error("Original archive exceeds 4 MiB MCP limit; no partial archive returned.");
  if (!response.body) throw new Error("Garmin returned an empty original archive");
  const reader = response.body.getReader();
  let total = 0;
  const chunks = [];
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ORIGINAL_BYTES) { await reader.cancel(); throw new Error("Original archive exceeds 4 MiB MCP limit; no partial archive returned."); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  // ZIP local-file signature only: do not mislabel an HTML/JSON response as a ZIP.
  if (total < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 3 || bytes[3] !== 4) {
    throw new Error("Garmin did not return a recognizable nonempty ZIP archive");
  }
  return bytes;
}

// Inspect ZIP central directory without inflating arbitrary data. A valid
// archive may contain GPX/TCX or several files instead of a FIT file.
function archiveMembers(bytes) {
  const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  let eocd=-1;
  for(let i=bytes.length-22;i>=Math.max(0,bytes.length-65557);i--) {
    if(v.getUint32(i,true)===0x06054b50 && i+22+v.getUint16(i+20,true)===bytes.length){eocd=i;break;}
  }
  if(eocd<0 || v.getUint16(eocd+4,true)!==0 || v.getUint16(eocd+6,true)!==0) throw new Error("ZIP directory is absent or spans disks");
  const count=v.getUint16(eocd+10,true), size=v.getUint32(eocd+12,true), start=v.getUint32(eocd+16,true);
  if(count===0 || count===65535 || count!==v.getUint16(eocd+8,true) || start+size!==eocd || count>1000) throw new Error("ZIP directory is not a supported single-disk archive");
  const members=[];
  let pos=start;
  for(let i=0;i<count;i++){
    if(pos+46>eocd || v.getUint32(pos,true)!==0x02014b50) throw new Error("Invalid ZIP directory entry");
    const nameLen=v.getUint16(pos+28,true), extra=v.getUint16(pos+30,true), comment=v.getUint16(pos+32,true);
    const next=pos+46+nameLen+extra+comment;
    if(!nameLen || next>eocd) throw new Error("Truncated ZIP directory entry");
    const name=new TextDecoder().decode(bytes.subarray(pos+46,pos+46+nameLen));
    const local=v.getUint32(pos+42,true);
    if(local+30>start || v.getUint32(local,true)!==0x04034b50) throw new Error("Invalid ZIP member offset");
    const compressed_bytes=v.getUint32(pos+20,true), uncompressed_bytes=v.getUint32(pos+24,true);
    const dataStart=local+30+v.getUint16(local+26,true)+v.getUint16(local+28,true);
    if(dataStart+compressed_bytes>start) throw new Error("Truncated ZIP member");
    members.push({name,compressed_bytes,uncompressed_bytes,encrypted:Boolean(v.getUint16(pos+8,true)&1),fit:/\.fit$/i.test(name)&&!name.endsWith("/")});
    pos=next;
  }
  if(pos!==eocd) throw new Error("ZIP directory size mismatch");
  return members;
}

function encodeArchive(bytes) {
  let result = "";
  // Multiples of 3 avoid padding in intermediate chunks.
  for (let offset = 0; offset < bytes.length; offset += 24576) {
    result += btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24576)));
  }
  return result;
}

async function getGarminActivityFit(activityId, env) {
  const id = exactId(activityId);
  if (!id) throw new Error("activity_id must be the exact positive Garmin Activity ID");
  const resp = await fetchGarminResponse(`/download-service/files/activity/${id}`, env, "application/zip, application/x-zip-compressed, application/octet-stream");
  if (!resp.ok) throw new Error(`Original activity download: Garmin API HTTP ${resp.status}`);
  const bytes = await readBoundedArchive(resp);
  const members = archiveMembers(bytes);
  return { content: [
    { type: "text", text: JSON.stringify({ account:env.account, activity_id: id, bytes: bytes.length, format: "zip", fit_members: members.filter(member => member.fit), members, note: "Directory validated; FIT content must still be decompressed and parsed. A missing FIT member is not a successful FIT download." }) },
    { type: "resource", resource: { uri: env.account===DEFAULT_ACCOUNT ? `garmin://activity/${id}/original.zip` : `garmin://account/secondary/activity/${id}/original.zip`, mimeType: "application/zip", blob: encodeArchive(bytes) } },
  ] };
}

/**
 * Handle Streamable HTTP MCP JSON-RPC requests.
 */
async function handleMcpPost(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonRpcError(null, -32700, "Parse error: invalid JSON");
  }

  const { id, method, params = {} } = body;

  if (method === "initialize") {
    return jsonRpcResult(id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "garmin-mcp-worker", version: "3.0.0" },
    });
  }

  if (method === "notifications/initialized") {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  if (method === "tools/list") {
    return jsonRpcResult(id, { tools: MCP_TOOLS });
  }

  if (method === "tools/call") {
    const toolName = params.name;
    const args = params.arguments || {};

    try {
      let data;
      if (!MCP_TOOLS.some(t => t.name === toolName)) return jsonRpcError(id,-32601,`Unknown tool: ${toolName}`);
      if (toolName === "get_garmin_accounts") {
        data = listAccounts(env);
      } else if (toolName === "get_garmin_readonly_catalog") {
        data = readonlyCatalog();
      } else {
        const ctx = accountContext(env,args.account);
        if (toolName === "get_garmin_health") {
          data = await getGarminHealth(args.date, ctx);
        } else if (toolName === "get_garmin_activities") {
          data = await getGarminActivities(args.limit, ctx);
        } else if (toolName === "get_garmin_activities_by_date") {
          data = await getGarminActivitiesByDate(args, ctx);
        } else if (toolName === "get_garmin_activity_types") {
          data = requireUpstreamSuccess(await fetchGarmin("/activity-service/activity/activityTypes/simple",ctx),"Activity types");
        } else if (toolName === "get_garmin_readonly_data") {
          data = await getReadonlyData(args,ctx);
        } else if (toolName === "get_garmin_activity_fit") {
          return jsonRpcResult(id,await getGarminActivityFit(args.activity_id,ctx));
        }
      }

      return jsonRpcResult(id, {
        content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      });
    } catch (err) {
      return jsonRpcResult(id, {
        isError: true,
        content: [{ type: "text", text: `Error: ${err.message}` }],
      });
    }
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const oauthResponse = await handleOAuthRoutes(request, env, url);
    if (oauthResponse) return oauthResponse;

    const auth = await authorize(request, env);
    if (!auth.ok) {
      const res = jsonResponse({ error: auth.message }, auth.status);
      if (auth.status === 401) {
        res.headers.set(
          "WWW-Authenticate",
          `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource"`
        );
      }
      return res;
    }

    if (request.method === "POST" && (url.pathname === "/mcp" || url.pathname === "/")) {
      return handleMcpPost(request, env);
    }

    if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
      try {
        const date = url.searchParams.get("date") || "today";
        if (url.searchParams.getAll("account").length > 1) return jsonResponse({error:"Select only one Garmin account"},400);
        const ctx = accountContext(env,url.searchParams.has("account") ? url.searchParams.get("account") : undefined);
        const data = await getGarminHealth(date, ctx, {
          debug: url.searchParams.get("debug") === "1",
        });
        return jsonResponse(data);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    return jsonResponse({ error: "Not found" }, 404);
  },
};
