// Aisle Walk ↔ Kroger bridge (Cloudflare Worker, no dependencies).
//
// Holds the Kroger keys and your Kroger sign-in so the static app never sees them.
//   GET  /login?key=ACCESS_KEY      sign in to Kroger once (stores a refresh token in KV)
//   GET  /callback                  Kroger redirects here after sign-in
//   GET  /status                    is the Kroger sign-in still good?            (needs key)
//   GET  /search?term=..            product search at your store                 (needs key)
//   GET  /products?ids=a,b          price, sale and aisle for known products     (needs key)
//   POST /cart  {items:[...]}       add items to your Kroger cart                (needs key)
//   POST /mcp/ACCESS_KEY            MCP endpoint for a Claude custom connector
//
// Secrets (Settings > Variables and Secrets, type "Secret"):
//   KROGER_CLIENT_ID, KROGER_CLIENT_SECRET, ACCESS_KEY
// Plain variables:  LOCATION_ID (your Kroger store id), APP_ORIGIN (optional, e.g. https://beknownllc.github.io)
// KV binding:       KV

const API = "https://api.kroger.com/v1";
const CART_SCOPE = "cart.basic:write profile.compact";

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (req.method === "OPTIONS") return cors(env, new Response(null, { status: 204 }));
    try {
      if (path.startsWith("/mcp/")) return await mcp(req, env, path.slice(5));
      if (path === "/login") return await login(url, env);
      if (path === "/callback") return await callback(url, env);
      if (path === "/") return html("Aisle Walk Kroger bridge is running.");
      if (!keyOk(req, url, env)) return cors(env, json({ error: "Wrong or missing access key." }, 401));
      let out;
      if (path === "/status") out = await status(env, url);
      else if (path === "/search") out = await searchProducts(env, url.searchParams.get("term") || "", +url.searchParams.get("limit") || 5, url.searchParams.get("location"));
      else if (path === "/products") out = await getProducts(env, (url.searchParams.get("ids") || "").split(",").filter(Boolean), url.searchParams.get("location"));
      else if (path === "/cart" && req.method === "POST") out = await addToCart(env, (await req.json()).items || [], url);
      else return cors(env, json({ error: "Not found" }, 404));
      return cors(env, json(out, out && out.error ? out.code || 400 : 200));
    } catch (e) {
      return cors(env, json({ error: String(e.message || e) }, 500));
    }
  },
};

/* ---------------- helpers ---------------- */
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const html = (msg, status = 200) => new Response(`<!doctype html><meta name=viewport content="width=device-width"><body style="font:17px system-ui;padding:24px;max-width:520px">${msg}</body>`, { status, headers: { "content-type": "text/html" } });
function cors(env, res) {
  const h = new Headers(res.headers);
  h.set("access-control-allow-origin", env.APP_ORIGIN || "*");
  h.set("access-control-allow-headers", "content-type, x-access-key");
  h.set("access-control-allow-methods", "GET, POST, OPTIONS");
  return new Response(res.body, { status: res.status, headers: h });
}
function same(a, b) { // constant-time-ish compare
  if (!a || !b || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const keyOk = (req, url, env) => same(req.headers.get("x-access-key") || url.searchParams.get("key") || "", env.ACCESS_KEY || "");
const basic = env => "Basic " + btoa(`${env.KROGER_CLIENT_ID}:${env.KROGER_CLIENT_SECRET}`);
const redirectUri = url => `${url.origin}/callback`;

async function tokenRequest(env, body) {
  const r = await fetch(`${API}/connect/oauth2/token`, {
    method: "POST",
    headers: { authorization: basic(env), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  const t = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Kroger token error ${r.status}: ${t.error_description || t.error || "unknown"}`);
  return t;
}

// App-level token for product searches (no sign-in needed).
let appTok = null;
async function appToken(env) {
  if (appTok && appTok.exp > Date.now() + 60000) return appTok.v;
  const t = await tokenRequest(env, { grant_type: "client_credentials", scope: "product.compact" });
  appTok = { v: t.access_token, exp: Date.now() + t.expires_in * 1000 };
  return appTok.v;
}

// Your sign-in token for the cart. Refresh token lives in KV.
async function userToken(env) {
  const c = await env.KV.get("user_access", "json");
  if (c && c.exp > Date.now() + 60000) return c.v;
  const rt = await env.KV.get("refresh_token");
  if (!rt) return null;
  let t;
  try { t = await tokenRequest(env, { grant_type: "refresh_token", refresh_token: rt }); }
  catch (e) { await env.KV.delete("refresh_token"); return null; }
  await saveUserTokens(env, t);
  return t.access_token;
}
async function saveUserTokens(env, t) {
  if (t.refresh_token) await env.KV.put("refresh_token", t.refresh_token);
  await env.KV.put("user_access", JSON.stringify({ v: t.access_token, exp: Date.now() + t.expires_in * 1000 }), { expirationTtl: Math.max(60, t.expires_in) });
  await env.KV.put("signed_in_at", new Date().toISOString());
}

async function kget(env, path) {
  const r = await fetch(API + path, { headers: { authorization: "Bearer " + (await appToken(env)), accept: "application/json" } });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Kroger ${r.status}: ${(b.errors && b.errors.reason) || b.error || "request failed"}`);
  return b;
}

/* ---------------- sign-in ---------------- */
async function login(url, env) {
  if (!same(url.searchParams.get("key") || "", env.ACCESS_KEY || "")) return html("Wrong or missing access key.", 401);
  const state = crypto.randomUUID();
  await env.KV.put("oauth_state:" + state, "1", { expirationTtl: 600 });
  const q = new URLSearchParams({ scope: CART_SCOPE, response_type: "code", client_id: env.KROGER_CLIENT_ID, redirect_uri: redirectUri(url), state });
  return Response.redirect(`${API}/connect/oauth2/authorize?${q}`, 302);
}
async function callback(url, env) {
  const state = url.searchParams.get("state"), code = url.searchParams.get("code");
  if (!state || !code || !(await env.KV.get("oauth_state:" + state))) return html("Sign-in link expired. Start again from the app.", 400);
  await env.KV.delete("oauth_state:" + state);
  const t = await tokenRequest(env, { grant_type: "authorization_code", code, redirect_uri: redirectUri(url) });
  await saveUserTokens(env, t);
  return html("<b>Kroger connected.</b><p>You can close this tab and go back to Aisle Walk.</p>");
}
async function status(env, url) {
  const ok = !!(await userToken(env));
  return { kroger_signed_in: ok, signed_in_at: await env.KV.get("signed_in_at"), location_id: env.LOCATION_ID || null, login_url: ok ? null : `${url.origin}/login?key=YOUR_ACCESS_KEY` };
}

/* ---------------- products ---------------- */
function shape(p) {
  const it = (p.items || [])[0] || {};
  const pr = it.price || {};
  const aisle = (p.aisleLocations || [])[0];
  return {
    productId: p.productId, upc: p.upc, brand: p.brand || "", name: p.description, size: it.size || "",
    price: pr.regular ?? null, sale: pr.promo && pr.promo < pr.regular ? pr.promo : null,
    aisle: aisle ? aisle.description || (aisle.number ? "Aisle " + aisle.number : "") : "",
    stock: (it.inventory && it.inventory.stockLevel) || "",
  };
}
async function searchProducts(env, term, limit = 5, location) {
  term = String(term).trim().split(/\s+/).slice(0, 8).join(" ");
  if (term.length < 3) return { error: "Search term needs 3+ characters." };
  const loc = location || env.LOCATION_ID;
  const q = new URLSearchParams({ "filter.term": term, "filter.limit": String(Math.min(Math.max(limit, 1), 20)) });
  if (loc) q.set("filter.locationId", loc);
  const b = await kget(env, "/products?" + q);
  return { location_id: loc || null, results: (b.data || []).map(shape) };
}
// Batch search for building the product map. Cloudflare's free plan allows 50 outbound calls per request, so cap at 40 terms.
async function searchMany(env, terms, limit = 3, location) {
  terms = (terms || []).map(String).filter(t => t.trim().length >= 3).slice(0, 40);
  const out = {};
  for (let i = 0; i < terms.length; i += 6) {
    const chunk = terms.slice(i, i + 6);
    const res = await Promise.all(chunk.map(t => searchProducts(env, t, Math.min(limit, 5), location).catch(e => ({ error: String(e.message || e) }))));
    chunk.forEach((t, j) => { out[t] = res[j].error ? { error: res[j].error } : res[j].results; });
  }
  return { location_id: location || env.LOCATION_ID || null, results: out };
}
async function getProducts(env, ids, location) {
  const loc = location || env.LOCATION_ID;
  ids = ids.slice(0, 50);
  const out = {};
  // Kroger allows looking up several ids at once with filter.productId (comma separated, up to 50).
  const q = new URLSearchParams({ "filter.productId": ids.join(","), "filter.limit": "50" });
  if (loc) q.set("filter.locationId", loc);
  if (ids.length) {
    const b = await kget(env, "/products?" + q);
    for (const p of b.data || []) out[p.productId] = shape(p);
  }
  return { location_id: loc || null, products: out };
}
async function findStores(env, zip, limit = 5) {
  const q = new URLSearchParams({ "filter.zipCode.near": String(zip), "filter.limit": String(Math.min(limit, 10)), "filter.chain": "Kroger" });
  const b = await kget(env, "/locations?" + q);
  return { stores: (b.data || []).map(l => ({ location_id: l.locationId, name: l.name, address: l.address && `${l.address.addressLine1}, ${l.address.city}` })) };
}

/* ---------------- cart ---------------- */
// items: [{upc?, productId?, term?, name?, quantity?}]. Items with no upc are matched by search (best guess).
async function addToCart(env, items, url) {
  const tok = await userToken(env);
  if (!tok) return { error: "Not signed in to Kroger.", code: 401, needs_login: true, login_url: url ? `${url.origin}/login` : null };
  const added = [], missing = [], send = [];
  let searches = 0; // stay under Cloudflare's 50 outbound calls per request
  for (const it of items.slice(0, 60)) {
    const qty = Math.max(1, Math.min(20, +it.quantity || 1));
    let upc = it.upc, label = it.name || it.term || upc, guess = null;
    if (!upc) {
      const term = it.term || it.name || "";
      const r = term.length >= 3 && searches++ < 40 ? await searchProducts(env, term, 1) : { results: [] };
      const p = (r.results || [])[0];
      if (!p) { missing.push(label); continue; }
      upc = p.upc; guess = `${p.brand} ${p.name}`.trim() + (p.size ? ` (${p.size})` : "");
    }
    send.push({ upc, quantity: qty, modality: it.modality || "PICKUP" });
    added.push({ name: label, upc, quantity: qty, matched: guess });
  }
  if (send.length) {
    const r = await fetch(`${API}/cart/add`, {
      method: "PUT",
      headers: { authorization: "Bearer " + tok, "content-type": "application/json" },
      body: JSON.stringify({ items: send }),
    });
    if (!r.ok) {
      const b = await r.text();
      return { error: `Kroger cart error ${r.status}: ${b.slice(0, 200)}`, code: r.status === 401 ? 401 : 502, needs_login: r.status === 401 };
    }
  }
  return { added, missing, note: "Kroger only lets apps add to the cart. Review and check out in the Kroger app." };
}

/* ---------------- MCP (Claude custom connector) ---------------- */
const TOOLS = [
  { name: "kroger_search_products", description: "Search Kroger products at Daniel's store. Returns productId, UPC, brand, size, regular price, sale price and aisle.",
    inputSchema: { type: "object", properties: { term: { type: "string", description: "What to search for, e.g. 'nonfat cottage cheese'" }, limit: { type: "integer", minimum: 1, maximum: 20 }, location_id: { type: "string" } }, required: ["term"] } },
  { name: "kroger_search_many", description: "Search up to 40 terms at once (top matches each). Use this to build or refresh the guide-food to Kroger product map in kroger.js.",
    inputSchema: { type: "object", properties: { terms: { type: "array", items: { type: "string" }, maxItems: 40 }, limit: { type: "integer", minimum: 1, maximum: 5 }, location_id: { type: "string" } }, required: ["terms"] } },
  { name: "kroger_get_products", description: "Current price, sale price and aisle for known Kroger product ids (from the product map).",
    inputSchema: { type: "object", properties: { product_ids: { type: "array", items: { type: "string" } }, location_id: { type: "string" } }, required: ["product_ids"] } },
  { name: "kroger_add_to_cart", description: "Add items to Daniel's Kroger cart. Give a UPC when known; otherwise a search term and the top match is used. Kroger cannot read or remove cart items, so only call this when Daniel asked for items to be added.",
    inputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { upc: { type: "string" }, term: { type: "string" }, name: { type: "string" }, quantity: { type: "integer", minimum: 1, maximum: 20 } } } } }, required: ["items"] } },
  { name: "kroger_find_stores", description: "Find Kroger store location ids near a ZIP code.",
    inputSchema: { type: "object", properties: { zip: { type: "string" }, limit: { type: "integer" } }, required: ["zip"] } },
  { name: "kroger_status", description: "Check whether the Kroger sign-in (needed for the cart) is still valid.",
    inputSchema: { type: "object", properties: {} } },
];

async function mcp(req, env, key) {
  if (!same(key, env.ACCESS_KEY || "")) return json({ error: "Not found" }, 404);
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  const url = new URL(req.url);
  const body = await req.json();
  const msgs = Array.isArray(body) ? body : [body];
  const replies = [];
  for (const m of msgs) {
    if (m.id === undefined || m.id === null) continue; // notification
    replies.push(await mcpOne(m, env, url));
  }
  if (!replies.length) return new Response(null, { status: 202 });
  return json(Array.isArray(body) ? replies : replies[0]);
}
async function mcpOne(m, env, url) {
  const ok = result => ({ jsonrpc: "2.0", id: m.id, result });
  const p = m.params || {};
  switch (m.method) {
    case "initialize":
      return ok({ protocolVersion: p.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "aisle-walk-kroger", version: "1.0.0" },
        instructions: "Kroger tools for Daniel's Aisle Walk app. The guide-food to Kroger product map lives in kroger.js in the grocery-aisles repo." });
    case "ping": return ok({});
    case "tools/list": return ok({ tools: TOOLS });
    case "tools/call": {
      const a = p.arguments || {};
      let out;
      try {
        if (p.name === "kroger_search_products") out = await searchProducts(env, a.term || "", a.limit || 5, a.location_id);
        else if (p.name === "kroger_search_many") out = await searchMany(env, a.terms || [], a.limit || 3, a.location_id);
        else if (p.name === "kroger_get_products") out = await getProducts(env, a.product_ids || [], a.location_id);
        else if (p.name === "kroger_add_to_cart") {
          out = await addToCart(env, a.items || [], null);
          if (out.needs_login) out.error = "Not signed in to Kroger. Daniel needs to open the Worker's /login link (with his access key) once.";
        }
        else if (p.name === "kroger_find_stores") out = await findStores(env, a.zip, a.limit || 5);
        else if (p.name === "kroger_status") out = await status(env, url);
        else return { jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Unknown tool " + p.name } };
      } catch (e) { out = { error: String(e.message || e) }; }
      return ok({ content: [{ type: "text", text: JSON.stringify(out, null, 1) }], isError: !!out.error });
    }
    default:
      return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } };
  }
}
