/* ============================================================
   A.R.T Site Editor — backend (Cloudflare Worker)
   ------------------------------------------------------------
   - Two ways in:
       * the shared editor password (issues a signed session), and
       * a manager's login from the A.R.T Control Centre (checked with its database).
   - Commits Events/News edits + image uploads to the site's repo.
   - Auto-fill helpers (free, via Cloudflare Workers AI + page metadata):
       /api/parse-url     news URL  -> {headline, summary, source, image, ...}
       /api/parse-poster  poster    -> uploads it + {name, date, venue, lineup}
     Auto-fill only PRE-FILLS a draft; the editor reviews before saving.

   Config (Worker "Variables & Secrets"):
     Secrets:  GH_TOKEN, EDITOR_PASSWORD, SESSION_SECRET
     Variables: GH_OWNER, GH_REPO, GH_BRANCH, SITE_DIR, ALLOWED_ORIGIN
     Optional, to accept Control Centre logins:
       Variables: SUPABASE_URL (https://xxxx.supabase.co), SUPABASE_KEY (the publishable key)
     Optional, to take news links and shows by email (see "Email inbox" below):
       Secret: INBOX_SENDERS (comma-separated addresses allowed to email content in)
     Optional, to let the Ikon CRM put gigs on the site:
       Secret: CRM_KEY (a long random string, 32+ characters; the same value is saved in the CRM)
   Binding (for auto-fill):  Workers AI, variable name  AI
   ============================================================ */

const enc = new TextEncoder();
const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
function safeEqual(a, b) {
  const ba = enc.encode(a), bb = enc.encode(b);
  if (ba.length !== bb.length) return false;
  let out = 0;
  for (let i = 0; i < ba.length; i++) out |= ba[i] ^ bb[i];
  return out === 0;
}
async function issueSession(env) {
  const exp = Date.now() + 8 * 60 * 60 * 1000;
  const payload = b64url(enc.encode(JSON.stringify({ exp })));
  return payload + "." + (await hmac(env.SESSION_SECRET, payload));
}
async function validSession(env, token) {
  if (!token || token.indexOf(".") < 0) return false;
  const [payload, sig] = token.split(".");
  if (!safeEqual(sig, await hmac(env.SESSION_SECRET, payload))) return false;
  try {
    const { exp } = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    return typeof exp === "number" && Date.now() < exp;
  } catch { return false; }
}

// A Control Centre login counts if the centre's database says this person is a manager.
// The token is the visitor's own login token; the database decides, not this Worker.
async function isCentreManager(env, token) {
  if (!env.SUPABASE_URL || !env.SUPABASE_KEY || !token) return false;
  try {
    const r = await fetch(env.SUPABASE_URL.replace(/\/+$/, "") + "/rest/v1/rpc/centre_me", {
      method: "POST",
      headers: { apikey: env.SUPABASE_KEY, Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: "{}",
    });
    if (!r.ok) return false;
    const rows = await r.json();
    return Array.isArray(rows) && rows.length === 1 && rows[0].role === "manager";
  } catch { return false; }
}

// The Ikon CRM signs in with its own key (CRM_KEY), never with the editor password.
function isCrm(env, token) {
  return !!(env.CRM_KEY && env.CRM_KEY.length >= 32 && token && safeEqual(token, env.CRM_KEY));
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
// A gig's date as YYYY-MM-DD: the CRM's own "date", or read from a hand-written
// date like "19–20 February 2027" (its first day). Empty if it can't be read.
function dateOf(x) {
  if (!x) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(x.date || "")) return x.date;
  const m = String(x.date_display || "").match(/(\d{1,2})(?:\s*[–-]\s*\d{1,2})?\s+([A-Za-z]+)\s+(\d{4})/);
  const mon = m ? MONTHS.findIndex((n) => n.startsWith(m[2].toLowerCase().slice(0, 3))) : -1;
  return mon < 0 ? "" : `${m[3]}-${String(mon + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

/*
 * One gig from the Ikon CRM: added, updated or taken off. Gigs the CRM manages
 * carry "crm_id" (the CRM's booking id) and an ISO "date"; the rest of the
 * list, added by hand, is left exactly as it is. New CRM gigs go in date order
 * among the other dated gigs.
 */
async function crmEvent(env, body) {
  const crmId = String(body.crm_id || "");
  if (!/^[0-9a-f-]{36}$/i.test(crmId)) return { status: 400, out: { error: "Missing gig id" } };
  const dir = env.SITE_DIR ? env.SITE_DIR + "/" : "";
  const path = dir + TYPE_PATHS.events;
  const data = (await ghGetJson(env, path)) || { events: [] };
  const list = Array.isArray(data.events) ? data.events : [];
  const at = list.findIndex((e) => e && e.crm_id === crmId);

  if (body.action === "remove") {
    if (at < 0) return { status: 200, out: { ok: true, changed: false } };
    list.splice(at, 1);
    await ghPut(env, path, utf8ToB64(JSON.stringify({ events: list }, null, 2) + "\n"), "Ikon CRM: take a gig off the site");
    return { status: 200, out: { ok: true, changed: true } };
  }
  if (body.action !== "upsert") return { status: 400, out: { error: "Unknown action" } };

  const e = body.event || {};
  const str = (v, n) => String(v == null ? "" : v).trim().slice(0, n);
  const ev = {
    crm_id: crmId,
    date: /^\d{4}-\d{2}-\d{2}$/.test(e.date || "") ? e.date : "",
    eyebrow: str(e.eyebrow, 60) || "Upcoming",
    name: str(e.name, 160),
    date_display: str(e.date_display, 80),
    venue: str(e.venue, 160),
    lineup: str(e.lineup, 600),
    poster: str(e.poster, 300),
    poster_alt: str(e.poster_alt, 200) || "Event poster",
    tickets_url: str(e.tickets_url, 500),
  };
  if (!ev.name || !ev.poster) return { status: 400, out: { error: "A gig needs a name and a poster" } };
  if (at >= 0) {
    if (JSON.stringify(list[at]) === JSON.stringify(ev)) return { status: 200, out: { ok: true, changed: false } };
    list[at] = ev;
  } else {
    let i = list.length;
    if (ev.date) {
      const later = list.findIndex((x) => { const d = dateOf(x); return d && d > ev.date; });
      if (later >= 0) i = later;
    }
    list.splice(i, 0, ev);
  }
  await ghPut(env, path, utf8ToB64(JSON.stringify({ events: list }, null, 2) + "\n"), (at >= 0 ? "Ikon CRM: update gig " : "Ikon CRM: add gig ") + ev.name);
  return { status: 200, out: { ok: true, changed: true } };
}

function cors(env) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
  };
}
function json(env, status, obj) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...cors(env) } });
}

// ---- GitHub ----
function ghHeaders(env) {
  return { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "art-site-editor", "X-GitHub-Api-Version": "2022-11-28" };
}
async function ghGetSha(env, path) {
  const r = await fetch(`https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/contents/${path}?ref=${env.GH_BRANCH}`, { headers: ghHeaders(env) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub GET ${path}: ${r.status}`);
  return (await r.json()).sha;
}
// Reads a JSON file straight from the repo, so the editor shows what was last saved
// even before the public site has finished republishing.
async function ghGetJson(env, path) {
  const r = await fetch(`https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/contents/${path}?ref=${env.GH_BRANCH}`,
    { headers: { ...ghHeaders(env), Accept: "application/vnd.github.raw+json" } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub GET ${path}: ${r.status}`);
  return JSON.parse(await r.text());
}
async function ghPut(env, path, contentB64, message) {
  const sha = await ghGetSha(env, path);
  const body = { message, content: contentB64, branch: env.GH_BRANCH };
  if (sha) body.sha = sha;
  const r = await fetch(`https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/contents/${path}`, { method: "PUT", headers: ghHeaders(env), body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`GitHub PUT ${path}: ${r.status} ${(await r.text()).slice(0, 160)}`);
  return true;
}
function b64FromBytes(bytes) {
  let bin = ""; for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
const utf8ToB64 = (s) => b64FromBytes(enc.encode(s));

async function commitImage(env, filename, b64) {
  let safe = String(filename || "image.jpg").toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^-+/, "").slice(-80);
  if (!/\.(jpe?g|png|webp|gif)$/.test(safe)) safe += ".jpg";
  const dir = env.SITE_DIR ? env.SITE_DIR + "/" : "";
  const stamped = Date.now().toString(36) + "-" + safe;
  await ghPut(env, `${dir}assets/img/uploads/${stamped}`, b64, `Editor: image ${stamped}`);
  return `assets/img/uploads/${stamped}`;
}

// ---- helpers for auto-fill ----
function decodeEntities(s) {
  return String(s || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return " "; } })
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(+n); } catch { return " "; } })
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
    .replace(/&(?:mdash|ndash);/g, "-").replace(/&(?:lsquo|rsquo);/g, "'").replace(/&(?:ldquo|rdquo);/g, '"').replace(/&hellip;/g, "…");
}
function metaTag(html, prop) {
  const a = html.match(new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]*content=["\']([^"\']*)["\']', "i"));
  if (a) return decodeEntities(a[1]);
  const b = html.match(new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']' + prop + '["\']', "i"));
  return b ? decodeEntities(b[1]) : "";
}
// Pull the text out of whatever shape a model returns.
function aiExtract(out) {
  if (!out) return "";
  if (typeof out === "string") return out;
  if (out.response) return out.response;
  if (out.description) return out.description;
  if (out.result) return typeof out.result === "string" ? out.result : (out.result.response || "");
  const c = out.choices && out.choices[0];
  if (c) return (c.message && c.message.content) || c.text || "";
  return "";
}
// Read an image with a multimodal model (data-URI messages format) and parse JSON.
// The data-URI format is what actually delivers the image to these models.
async function aiVisionJson(env, base64Jpeg, system, user, max_tokens) {
  const dataUri = "data:image/jpeg;base64," + base64Jpeg;
  const input = {
    messages: [
      { role: "system", content: system },
      { role: "user", content: [{ type: "text", text: user }, { type: "image_url", image_url: { url: dataUri } }] },
    ],
    max_tokens, temperature: 0.1,
  };
  const models = ["@cf/meta/llama-4-scout-17b-16e-instruct", "@cf/mistralai/mistral-small-3.1-24b-instruct"];
  let lastErr;
  for (const m of models) {
    try {
      const t = aiExtract(await env.AI.run(m, input));
      const mm = t.match(/\{[\s\S]*\}/);
      if (mm) return JSON.parse(mm[0]);
    } catch (e) { lastErr = e; }
  }
  if (lastErr) throw lastErr;
  return {};
}
// Run an input (with messages) through the first working (non-deprecated) model.
async function aiRun(env, input) {
  const models = [
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "@cf/meta/llama-3.2-3b-instruct",
    "@cf/meta/llama-3.1-8b-instruct-fp8",
    "@cf/meta/llama-3.2-1b-instruct",
  ];
  let lastErr;
  for (const m of models) {
    try {
      const t = aiExtract(await env.AI.run(m, input));
      if (t && t.trim()) return t.trim();
    } catch (e) { lastErr = e; }
  }
  if (lastErr) throw lastErr;
  return "";
}
// Ask the model for a JSON object and parse it robustly.
async function aiJson(env, system, user, max_tokens) {
  const t = await aiRun(env, {
    messages: [{ role: "system", content: system }, { role: "user", content: user }],
    max_tokens, temperature: 0.2,
  });
  const m = t.match(/\{[\s\S]*\}/);
  return m ? JSON.parse(m[0]) : {};
}
async function fetchHtml(target) {
  const full = /^https?:\/\//i.test(target) ? target : "https://" + target.replace(/^\/+/, "");
  const res = await fetch(full, { headers: { "User-Agent": "Mozilla/5.0 (art-site-editor)" }, redirect: "follow" });
  const html = new TextDecoder("utf-8").decode(await res.arrayBuffer()).slice(0, 600000);
  return { res, full, html };
}
async function reframeNews(env, html) {
  const body = textFromHtml(html).slice(0, 6000);
  const system = "You write short news-card entries for the website of A.R.T, a female R&B and Poly-reggae trio from Wellington, New Zealand (members Anastasia, Rosetta and T-R3X). You reply with ONLY one valid JSON object and no other text.";
  const user = 'From the article below, return {"headline":"","summary":"","tag":""}. ' +
    "headline: a short news headline, focused on A.R.T if they are mentioned, otherwise the article's main point. " +
    "summary: one sentence under 22 words, focused on A.R.T if relevant. " +
    'tag: a 1-3 word label like "Awards", "Interview" or "News". Article:\n' + body;
  return aiJson(env, system, user, 300);
}
function textFromHtml(html) {
  return decodeEntities(
    String(html || "")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  ).replace(/\s+/g, " ").trim();
}
const TYPE_PATHS = { events: "data/art-events.json", news: "data/art-news.json" };

// The day an article was published, as YYYY-MM-DD (New Zealand time), read from the
// page itself: its publishing tags first, then its structured data, then a date in
// the link. Empty if the page doesn't say.
function publishedDate(html, link) {
  const found = [];
  for (const k of ["article:published_time", "og:article:published_time", "article:published", "datePublished", "parsely-pub-date", "sailthru.date", "publish-date", "publishdate", "pubdate", "dc.date.issued", "dcterms.created", "dc.date", "date"]) {
    found.push(metaTag(html, k));
  }
  found.push((html.match(/"datePublished"\s*:\s*"([^"]+)"/i) || [])[1]);
  found.push((html.match(/itemprop=["']datePublished["'][^>]*(?:content|datetime)=["']([^"']+)["']/i) || [])[1]);
  found.push((html.match(/(?:content|datetime)=["']([^"']+)["'][^>]*itemprop=["']datePublished["']/i) || [])[1]);
  found.push((html.match(/<time[^>]+datetime=["']([^"']+)["']/i) || [])[1]);
  // sites that keep the article in page data ({"publishedAt":"..."}): the first one is the article itself
  found.push((html.match(/(?:publishedAt|published_at|publishDate|firstPublished)\\?["']\s*:\s*\\?["']([^"'\\]+)/i) || [])[1]);
  const inLink = String(link || "").match(/\/(20\d\d)[/-](\d{1,2})[/-](\d{1,2})(?:\/|$)/);
  if (inLink) found.push(`${inLink[1]}-${inLink[2].padStart(2, "0")}-${inLink[3].padStart(2, "0")}`);
  for (const v of found) {
    if (!v) continue;
    const t = Date.parse(String(v).trim());
    if (Number.isNaN(t) || t < Date.UTC(2000, 0, 1) || t > Date.now() + 2 * 864e5) continue;
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Auckland", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
  }
  return "";
}

// A news card from an article link: the page's own title, summary and share image,
// reframed around A.R.T by AI when it is bound. Used by the editor and the email inbox.
async function newsFromUrl(env, raw) {
  const { res, full, html } = await fetchHtml(raw);
  if (!res.ok) return { error: `Couldn't open that link (${res.status})` };
  const host = new URL(res.url || full).hostname.replace(/^www\./, "");
  let headline = metaTag(html, "og:title") || decodeEntities((html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || "").trim();
  headline = headline.replace(/\s*[|–—-]\s*[^|–—-]{1,40}$/, "").trim(); // drop " | Site" suffix
  let summary = metaTag(html, "og:description") || metaTag(html, "description") || "";
  if (summary.length > 170) summary = summary.slice(0, 167).replace(/\s+\S*$/, "") + "…";
  // Use the article's own share image directly (og:images are made to be embedded,
  // so this shows instantly with no site rebuild). The editor can replace it.
  let image = "";
  const og = metaTag(html, "og:image") || metaTag(html, "twitter:image");
  if (og) image = new URL(og, res.url || full).href;
  const source = metaTag(html, "og:site_name") || host;

  // Read the article with AI and reframe it around A.R.T (falls back to page metadata).
  let tag = "";
  if (env.AI) {
    try {
      const j = await reframeNews(env, html);
      if (j.headline) headline = j.headline;
      if (j.summary) summary = j.summary;
      if (j.tag) tag = j.tag;
    } catch { /* keep page-metadata values */ }
  }
  return { label: tag, headline, summary, source, link: full, image, image_alt: headline ? headline.slice(0, 80) : "Article image", date: publishedDate(html, res.url || full) };
}

/* ============================================================
   Email inbox
   ------------------------------------------------------------
   Mail sent to the site's inbox address (Cloudflare Email Routing -> this
   Worker) becomes site content:
     - an article link  -> a News card, published straight away
     - a show (poster and/or details) -> an Events draft; the sender gets a
       reply with an approve link and it goes on the site when they confirm.
   Only people on the allowed list are listened to, and only when Cloudflare
   confirms the mail really came from their address. Anything it can't
   confirm is held for approval instead of published.

   The site's domain is in a different Cloudflare account from this Worker, so a
   small relay Worker there (art-editor/relay) receives the mail and hands it to
   /api/inbox here, then bounces or replies as this Worker tells it to.

   Config:  Secret INBOX_SENDERS  = comma-separated email addresses (the starting list)
            KV binding INBOX      = where a list edited in the Control Centre is kept (optional)
            Variable INBOX_ADDRESS = the inbox address shown to the team (optional, has a default)
            Secret INBOX_RELAY_KEY = long random string shared with the relay Worker
            Variable PUBLIC_URL   = this Worker's address (optional, has a default)
   ============================================================ */

const DEFAULT_INBOX_ADDRESS = "news@artmusic.co.nz";
const DEFAULT_PUBLIC_URL = "https://art-site-editor.flat-union-a317.workers.dev";
const INBOX_DRAFT_DAYS = 14;

function binOf(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  return s;
}
function bytesOfBin(bin) {
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i) & 255;
  return u;
}
function decodeText(bin, charset) {
  try { return new TextDecoder(charset || "utf-8").decode(bytesOfBin(bin)); }
  catch { return new TextDecoder("utf-8").decode(bytesOfBin(bin)); }
}
function qpDecode(s, isHeader) {
  if (isHeader) s = s.replace(/_/g, " ");
  return s.replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}
function b64ToBin(s) {
  try { return atob(s.replace(/[^A-Za-z0-9+/=]/g, "")); } catch { return ""; }
}
// "=?UTF-8?B?...?=" style header words -> text
function decodeWords(v) {
  return String(v || "")
    .replace(/(\?=)\s+(=\?)/g, "$1$2")
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, cs, e, data) =>
      decodeText(e.toUpperCase() === "B" ? b64ToBin(data) : qpDecode(data, true), cs));
}
function parseHeaders(block) {
  const h = {};
  for (const line of block.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i < 1) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    h[k] = h[k] ? h[k] + "\n" + v : v;
  }
  return h;
}
function headerParams(v) {
  const out = { value: String(v || "").split(";")[0].trim().toLowerCase(), params: {} };
  const re = /;\s*([\w*-]+)\s*=\s*(?:"([^"]*)"|([^;\s]*))/g;
  let m;
  while ((m = re.exec(String(v || "")))) out.params[m[1].toLowerCase().replace(/\*$/, "")] = m[2] != null ? m[2] : m[3];
  return out;
}
// Every leaf part of a message (text, html, attachments), decoded.
function mimeLeaves(bin, depth) {
  const cut = bin.search(/\r?\n\r?\n/);
  const head = cut < 0 ? bin : bin.slice(0, cut);
  const body = cut < 0 ? "" : bin.slice(cut).replace(/^\r?\n\r?\n/, "");
  const headers = parseHeaders(head);
  const ct = headerParams(headers["content-type"] || "text/plain");
  if (ct.value.startsWith("multipart/") && ct.params.boundary && (depth || 0) < 6) {
    const out = [];
    const chunks = body.split("--" + ct.params.boundary);
    for (let i = 1; i < chunks.length; i++) {
      if (chunks[i].startsWith("--")) break;
      out.push(...mimeLeaves(chunks[i].replace(/^[ \t]*\r?\n/, "").replace(/\r?\n$/, ""), (depth || 0) + 1));
    }
    return out;
  }
  const cte = (headers["content-transfer-encoding"] || "").toLowerCase();
  const data = cte === "base64" ? b64ToBin(body) : cte === "quoted-printable" ? qpDecode(body) : body;
  const cd = headerParams(headers["content-disposition"] || "");
  let filename = cd.params.filename || ct.params.name || "";
  if (/^[\w-]+'[^']*'/.test(filename)) { // RFC 5987: utf-8''name%20here.jpg
    try { filename = decodeURIComponent(filename.replace(/^[\w-]+'[^']*'/, "")); } catch { /* keep as sent */ }
  }
  return [{ type: ct.value, charset: ct.params.charset, filename: decodeWords(filename), data }];
}
function addressOf(v) {
  const m = String(v || "").match(/<([^<>\s]+@[^<>\s]+)>/) || String(v || "").match(/([^\s<>"',;]+@[^\s<>"',;]+)/);
  return m ? m[1].toLowerCase() : "";
}
function readEmail(rawBytes) {
  const bin = binOf(rawBytes);
  const cut = bin.search(/\r?\n\r?\n/);
  const headers = parseHeaders(cut < 0 ? bin : bin.slice(0, cut));
  const leaves = mimeLeaves(bin, 0);
  let text = "", html = "";
  const images = [];
  for (const p of leaves) {
    if (p.type === "text/plain" && !p.filename) text += decodeText(p.data, p.charset) + "\n";
    else if (p.type === "text/html" && !p.filename) html += decodeText(p.data, p.charset) + "\n";
    else if (/^image\/(jpeg|jpg|png|webp)$/.test(p.type) && p.data.length > 30000) { // skips signature logos
      images.push({ type: p.type, filename: p.filename || "poster." + p.type.split("/")[1].replace("jpeg", "jpg"), data: p.data });
    }
  }
  if (!text.trim() && html) text = textFromHtml(html.replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n"));
  // Drop the quoted thread and the signature: only what the sender wrote counts.
  const own = text.split(/\r?\n/).filter((l) => !/^\s*>/.test(l)).join("\n")
    .split(/\n\s*(?:-- |On .{5,80} wrote:|From: .+|-{2,} ?Forwarded message ?-{2,})\s*\n/)[0];
  const forwarded = /-{2,} ?Forwarded message ?-{2,}/i.test(text) ? text : own;
  const hrefs = [...html.matchAll(/href=["'](https?:\/\/[^"']+)["']/gi)].map((m) => decodeEntities(m[1]));
  return {
    subject: decodeWords(headers.subject || "").trim(),
    from: addressOf(decodeWords(headers.from || "")),
    messageId: (headers["message-id"] || "").split("\n")[0].trim(),
    auth: headers["authentication-results"] || "",
    text: (forwarded || "").trim(),
    hrefs, images,
  };
}

// Cloudflare stamps each inbound message with its own SPF/DKIM/DMARC verdict.
// "yes" = it confirms the From address; "no" = it says the mail is forged;
// "unknown" = no verdict to read, so nothing is published without approval.
function senderVerified(auth) {
  const lines = String(auth || "").split("\n").filter((l) => /cloudflare/i.test(l.split(";")[0]));
  if (!lines.length) return "unknown";
  const a = lines.join(" ").toLowerCase();
  if (/\bdmarc=pass\b/.test(a)) return "yes";
  if (/\bdmarc=fail\b/.test(a)) return "no";
  return /\bdkim=pass\b/.test(a) && /\bspf=pass\b/.test(a) ? "yes" : "unknown";
}
// Who may email content in. A list saved from the Control Centre (kept in the INBOX
// key-value store) wins; until one is saved, it is the INBOX_SENDERS secret.
async function inboxSenders(env) {
  if (env.INBOX) {
    try {
      const saved = JSON.parse((await env.INBOX.get("senders")) || "null");
      if (Array.isArray(saved)) return saved.filter((x) => typeof x === "string");
    } catch { /* fall back to the secret */ }
  }
  return String(env.INBOX_SENDERS || "").toLowerCase().split(/[\s,;]+/).filter((x) => x.includes("@"));
}
const INBOX_MAX_SENDERS = 30;
// The Control Centre's "By email" tab: see the list, add an address, take one off.
async function inboxSendersApi(env, body) {
  const out = async (status, extra) => ({ status, out: { address: env.INBOX_ADDRESS || DEFAULT_INBOX_ADDRESS, senders: await inboxSenders(env), editable: !!env.INBOX, ...extra } });
  const action = body.action || "list";
  if (action === "list") return out(200);
  if (action !== "add" && action !== "remove") return { status: 400, out: { error: "Unknown action" } };
  if (!env.INBOX) return { status: 503, out: { error: "The list can't be changed from here yet." } };
  const email = String(body.email || "").trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@<>,;"']+@[^\s@<>,;"']+\.[a-z]{2,}$/.test(email)) return { status: 400, out: { error: "That doesn't look like an email address." } };
  let list = await inboxSenders(env);
  if (action === "add") {
    if (list.includes(email)) return out(200);
    if (list.length >= INBOX_MAX_SENDERS) return { status: 400, out: { error: `The list is full (${INBOX_MAX_SENDERS} addresses). Take one off first.` } };
    list = [...list, email];
  } else {
    if (!list.includes(email)) return out(200);
    list = list.filter((x) => x !== email);
  }
  await env.INBOX.put("senders", JSON.stringify(list));
  return { status: 200, out: { address: env.INBOX_ADDRESS || DEFAULT_INBOX_ADDRESS, senders: list, editable: true } };
}

const NOT_ARTICLES = /(^|\.)(instagram\.com|facebook\.com|fb\.me|fb\.com|tiktok\.com|linktr\.ee|x\.com|twitter\.com|threads\.net|spotify\.com|apple\.com|youtu\.be|youtube\.com|google\.com|artmusic\.co\.nz|getsynca\.com\.au|whatsapp\.com|wa\.me)$/i;
const TICKET_SITES = /ticket|eventfinda|humanitix|eventbrite|moshtix|flicket|undertheradar|dice\.fm|trybooking|oztix|events\.|\/events?\//i;
function linksIn(mail) {
  const found = (mail.text.match(/https?:\/\/[^\s<>"')\]]+/gi) || []).map((u) => u.replace(/[.,;:!?]+$/, ""));
  const all = found.length ? found : mail.hrefs;
  const seen = new Set(), out = [];
  for (const u of all) {
    let host;
    try { host = new URL(u).hostname; } catch { continue; }
    if (seen.has(u) || /\.(png|jpe?g|gif|webp|svg)(\?|$)/i.test(u) || /unsubscribe|mailto:/i.test(u)) continue;
    seen.add(u);
    out.push({ url: u, host, ticket: TICKET_SITES.test(u), article: !NOT_ARTICLES.test(host) });
  }
  return out;
}
function kindOf(mail, links) {
  const s = mail.subject.replace(/^((re|fwd?|fw)\s*:\s*)+/i, "");
  if (/^\s*(event|gig|show|tour|concert|festival)s?\b/i.test(s)) return "event";
  if (/^\s*(news|article|press|story|review|interview)s?\b/i.test(s)) return "news";
  if (mail.images.length) return "event";
  if (links.some((l) => l.ticket)) return "event";
  if (links.some((l) => l.article)) return "news";
  return /\b(gig|show|concert|festival|tickets?|doors|venue|live at)\b/i.test(s + " " + mail.text) ? "event" : "";
}
// "Aug 2026" for a YYYY-MM-DD day, or for today if the day isn't known.
function monthLabel(day) {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(day || "") ? new Date(day + "T12:00:00Z") : new Date();
  return new Intl.DateTimeFormat("en-NZ", { month: "short", year: "numeric", timeZone: "Pacific/Auckland" }).format(d);
}
// When a news card is from, for ordering: its own date, else the month in its label
// ("Aug 2026 · Rolling Stone"). Empty if neither says.
function newsDay(n) {
  if (n && /^\d{4}-\d{2}-\d{2}$/.test(n.date || "")) return n.date;
  const m = String((n && n.label) || "").match(/^\s*([A-Za-z]{3,9})\s+(\d{4})\b/);
  const mon = m ? MONTHS.findIndex((x) => x.startsWith(m[1].toLowerCase().slice(0, 3))) : -1;
  return mon < 0 ? "" : `${m[2]}-${String(mon + 1).padStart(2, "0")}-15`;
}

async function inboxNews(env, links) {
  const items = [], problems = [];
  for (const l of links.filter((x) => x.article && !x.ticket).slice(0, 3)) {
    try {
      const n = await newsFromUrl(env, l.url);
      if (n.error || !n.headline) { problems.push(`${l.url} (${n.error || "no headline found"})`); continue; }
      const tag = (n.label || "").trim() || n.source;
      const item = { label: `${monthLabel(n.date)} · ${tag}`, headline: n.headline, summary: n.summary, source: n.source, link: n.link, image: n.image, image_alt: n.image_alt };
      if (n.date) item.date = n.date;
      items.push(item);
    } catch (e) { problems.push(`${l.url} (${String(e.message || e).slice(0, 80)})`); }
  }
  return { items, problems };
}
// Newest first, by the day each article was published. A new card goes in above the
// first card that is older than it; cards with no date stay where they are. A link
// that is already on the site is left alone.
async function addNews(env, items) {
  const dir = env.SITE_DIR ? env.SITE_DIR + "/" : "";
  const path = dir + TYPE_PATHS.news;
  const data = (await ghGetJson(env, path)) || { news: [] };
  const list = Array.isArray(data.news) ? data.news : [];
  const key = (u) => String(u || "").replace(/^https?:\/\/(www\.)?/, "").replace(/[/?#]+$/, "").toLowerCase();
  const fresh = items.filter((n) => !list.some((x) => key(x.link) === key(n.link)));
  if (!fresh.length) return 0;
  for (const n of fresh) {
    const day = newsDay(n);
    let at = 0; // an article with no date of its own is treated as new
    if (day) {
      at = list.findIndex((x) => { const d = newsDay(x); return d && d <= day; });
      if (at < 0) at = list.length;
    }
    list.splice(at, 0, n);
  }
  await ghPut(env, path, utf8ToB64(JSON.stringify({ news: list }, null, 2) + "\n"),
    "Email inbox: add news " + fresh.map((n) => n.headline).join("; ").slice(0, 120));
  return fresh.length;
}

async function inboxEvent(env, mail, links) {
  const ticket = links.find((l) => l.ticket) || links.find((l) => l.article) || null;
  let poster = "", seen = {}, typed = {}, page = "";
  if (mail.images.length) {
    const img = mail.images[0];
    const b64 = btoa(img.data);
    poster = await commitImage(env, img.filename, b64);
    if (env.AI) {
      try {
        seen = await aiVisionJson(env, b64,
          "You read event and concert posters accurately and reply with ONLY one valid JSON object, no other text. Do not guess or invent details.",
          'Extract from this poster: {"name":"","date_display":"","venue":"","lineup":""}. ' +
          "name = the biggest title (the event or festival name). date_display = the date(s) exactly as printed. " +
          "venue = the venue and city/town. lineup = all the performing acts, comma-separated. " +
          'Use "" for anything not shown.', 600);
      } catch { /* fall back to what was typed */ }
    }
  }
  if (ticket) {
    try {
      const { res, full, html } = await fetchHtml(ticket.url);
      if (res.ok) {
        page = [metaTag(html, "og:title"), metaTag(html, "og:description")].filter(Boolean).join(" — ").slice(0, 600);
        const og = metaTag(html, "og:image") || metaTag(html, "twitter:image");
        if (!poster && og) poster = new URL(og, res.url || full).href;
      }
    } catch { /* the ticket page is a bonus, not required */ }
  }
  const subject = mail.subject.replace(/^((re|fwd?|fw)\s*:\s*)+/i, "").replace(/^\s*(event|gig|show)s?\s*[:\-–]\s*/i, "").trim();
  if (env.AI && (mail.text || page || subject)) {
    try {
      typed = await aiJson(env,
        "You pull show details out of emails for the website of A.R.T, a music trio from Wellington, New Zealand. You reply with ONLY one valid JSON object and no other text. Never guess or invent a detail.",
        'Return {"name":"","date_display":"","venue":"","lineup":""}. name = the show or festival name. ' +
        'date_display = the date written out in full like "Saturday 21 November 2026", only if a date is given. ' +
        "venue = the venue and town. lineup = one sentence on who is playing, only from what is written. " +
        'Use "" for anything not stated.\nSubject: ' + subject + "\nEmail: " + mail.text.slice(0, 2500) + (page ? "\nTicket page: " + page : ""), 400);
    } catch { /* fall back to the poster reading */ }
  }
  const pick = (k, n) => String(typed[k] || seen[k] || "").trim().slice(0, n);
  const ev = {
    eyebrow: "Upcoming",
    name: pick("name", 160) || subject.slice(0, 160),
    date_display: pick("date_display", 80),
    venue: pick("venue", 160),
    lineup: pick("lineup", 600),
    poster,
    poster_alt: "",
    tickets_url: ticket ? ticket.url : "",
  };
  ev.poster_alt = ev.name ? "Poster for " + ev.name : "Event poster";
  const iso = dateOf(ev);
  if (iso) ev.date = iso;
  return ev;
}
// In date order among the other dated shows; one draft is only ever added once.
async function addEvent(env, ev, inboxId) {
  const dir = env.SITE_DIR ? env.SITE_DIR + "/" : "";
  const path = dir + TYPE_PATHS.events;
  const data = (await ghGetJson(env, path)) || { events: [] };
  const list = Array.isArray(data.events) ? data.events : [];
  if (list.some((e) => e && e.inbox_id === inboxId)) return false;
  const item = { ...ev, inbox_id: inboxId };
  let i = list.length;
  if (item.date) {
    const later = list.findIndex((x) => { const d = dateOf(x); return d && d > item.date; });
    if (later >= 0) i = later;
  }
  list.splice(i, 0, item);
  await ghPut(env, path, utf8ToB64(JSON.stringify({ events: list }, null, 2) + "\n"), "Email inbox: add show " + item.name);
  return true;
}

// A draft travels inside its own approve link, signed so it can't be altered.
async function draftLink(env, draft) {
  const bytes = enc.encode(JSON.stringify({ ...draft, id: crypto.randomUUID(), exp: Date.now() + INBOX_DRAFT_DAYS * 864e5 }));
  const d = b64url(bytes);
  return `${(env.PUBLIC_URL || DEFAULT_PUBLIC_URL).replace(/\/+$/, "")}/inbox/approve?d=${d}&s=${await hmac(env.SESSION_SECRET, "inbox." + d)}`;
}
async function readDraft(env, d, s) {
  if (!d || !s || !safeEqual(s, await hmac(env.SESSION_SECRET, "inbox." + d))) return null;
  try {
    const draft = JSON.parse(new TextDecoder().decode(bytesOfBin(atob(d.replace(/-/g, "+").replace(/_/g, "/")))));
    return typeof draft.exp === "number" && Date.now() < draft.exp ? draft : null;
  } catch { return null; }
}
const escHtml = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function inboxPage(title, bodyHtml, status) {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escHtml(title)}</title>
<style>body{margin:0;font:16px/1.5 system-ui,sans-serif;background:#faf6f2;color:#17121a}main{max-width:520px;margin:0 auto;padding:40px 22px}h1{font-size:26px;letter-spacing:-.02em;margin:0 0 18px}dl{background:#fff;border:1px solid #eadfd8;border-radius:18px;padding:6px 20px;margin:0 0 22px}dt{font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#77697b;margin-top:14px}dd{margin:2px 0 14px;overflow-wrap:anywhere}img{max-width:100%;border-radius:14px;display:block;margin:0 0 20px}button{font:600 16px system-ui,sans-serif;color:#fff;background:#e8367d;border:0;border-radius:100px;height:54px;padding:0 30px;width:100%;cursor:pointer}p{color:#5d5162}.warn{color:#b3261e;font-weight:600}</style>
<main>${bodyHtml}</main></html>`, { status: status || 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}
function draftSummaryHtml(draft) {
  const row = (k, v) => `<dt>${k}</dt><dd>${v ? escHtml(v) : '<span class="warn">Missing</span>'}</dd>`;
  if (draft.k === "event") {
    const e = draft.event, src = /^https?:/.test(e.poster) ? e.poster : "https://artmusic.co.nz/" + e.poster;
    return (e.poster ? `<img src="${escHtml(src)}" alt="">` : "") +
      `<dl>${row("Show", e.name)}${row("Date", e.date_display)}${row("Venue", e.venue)}${row("Line-up", e.lineup)}${row("Tickets link", e.tickets_url)}</dl>`;
  }
  return draft.news.map((n) => `<dl>${row("Headline", n.headline)}${row("Summary", n.summary)}${row("From", n.source)}${row("Link", n.link)}</dl>`).join("");
}
async function inboxApprove(env, request, url) {
  const draft = await readDraft(env, url.searchParams.get("d"), url.searchParams.get("s"));
  if (!draft || (draft.k !== "event" && draft.k !== "news")) {
    return inboxPage("Link not valid", "<h1>This link isn't valid any more</h1><p>Approve links last " + INBOX_DRAFT_DAYS + " days. Email it in again and you'll get a fresh one.</p>", 410);
  }
  const what = draft.k === "event" ? "show" : "news";
  if (request.method !== "POST") {
    return inboxPage("Put this on the site?", `<h1>Put this ${what} on the A.R.T site?</h1>${draftSummaryHtml(draft)}` +
      `<form method="post"><button type="submit">Put it on the site</button></form>` +
      `<p>Something wrong? Close this page and nothing is added. You can fix details afterwards in the site editor.</p>`);
  }
  const added = draft.k === "event" ? await addEvent(env, draft.event, draft.id) : (await addNews(env, draft.news)) > 0;
  return inboxPage("Done", added
    ? `<h1>Done. It's on its way to the site</h1><p>It shows on artmusic.co.nz within a couple of minutes.</p>`
    : `<h1>Already on the site</h1><p>This one was added earlier, so nothing changed.</p>`);
}

function eventText(e) {
  return [["Show", e.name], ["Date", e.date_display], ["Venue", e.venue], ["Line-up", e.lineup], ["Tickets", e.tickets_url], ["Poster", !e.poster ? "" : /^https?:/.test(e.poster) ? "taken from the ticket page" : "attached"]]
    .map(([k, v]) => `${k}: ${v || "(missing)"}`).join("\n");
}
async function sendReply(env, message, mail, text) {
  try {
    const EmailMessage = env.EMAIL_MESSAGE_CLASS || (await import("cloudflare:email")).EmailMessage;
    const subj = "Re: " + (mail.subject || "your email");
    const b64 = b64FromBytes(enc.encode(text + "\n\nA.R.T website inbox\n")).replace(/(.{76})/g, "$1\r\n");
    const raw = [
      `From: A.R.T website <${message.to}>`,
      `To: <${message.from}>`,
      `Subject: =?UTF-8?B?${b64FromBytes(enc.encode(subj))}?=`,
      `Message-ID: <${crypto.randomUUID()}@${message.to.split("@")[1]}>`,
      mail.messageId ? `In-Reply-To: ${mail.messageId}` : "",
      mail.messageId ? `References: ${mail.messageId}` : "",
      `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
      "Auto-Submitted: auto-replied",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "", b64, "",
    ].filter((l, i) => l !== "" || i > 9).join("\r\n");
    await message.reply(new EmailMessage(message.to, message.from, raw));
  } catch (e) {
    console.log("inbox: reply not sent:", String(e && e.message || e), "| reply was:", text.slice(0, 300));
  }
}

async function handleInboxEmail(message, env) {
  const mail = readEmail(new Uint8Array(await new Response(message.raw).arrayBuffer()));
  const allowed = await inboxSenders(env);
  const envelope = String(message.from || "").toLowerCase();
  // Auto-replies and mailing lists never get an answer (no mail loops).
  const hdr = (k) => (message.headers && message.headers.get && message.headers.get(k)) || "";
  if (/auto-(replied|generated)/i.test(hdr("auto-submitted")) || hdr("list-id") || /^(mailer-daemon|postmaster|no-?reply)@/i.test(envelope)) return;
  if (!allowed.length || !allowed.includes(mail.from) ) {
    message.setReject("This address only accepts mail from the A.R.T team.");
    return;
  }
  const verdict = senderVerified([mail.auth, hdr("authentication-results")].filter(Boolean).join("\n"));
  if (verdict === "no") { message.setReject("This message failed sender checks."); return; }
  const trusted = verdict === "yes";

  const links = linksIn(mail);
  const kind = kindOf(mail, links);
  if (kind === "news") {
    const { items, problems } = await inboxNews(env, links);
    const trouble = problems.length ? "\n\nCouldn't read: " + problems.join(", ") : "";
    if (!items.length) return sendReply(env, message, mail, "I couldn't read an article from that email, so nothing was added." + trouble + "\n\nSend the article's link on its own line and I'll try again.");
    const list = items.map((n) => `• ${n.headline}\n  ${n.link}`).join("\n");
    if (trusted) {
      const n = await addNews(env, items);
      return sendReply(env, message, mail, (n ? `Added to the News section (${n}):\n\n${list}\n\nIt shows on artmusic.co.nz within a couple of minutes.` : `Already on the site, so nothing changed:\n\n${list}`) + trouble);
    }
    return sendReply(env, message, mail, `Ready to add to News:\n\n${list}\n\nTap to check and put it on the site:\n${await draftLink(env, { k: "news", news: items })}` + trouble);
  }
  if (kind === "event") {
    const ev = await inboxEvent(env, mail, links);
    if (!ev.poster) return sendReply(env, message, mail, "I need a poster to list a show. Send it again with the poster image attached (JPG or PNG) and I'll draft it.\n\nWhat I read so far:\n" + eventText(ev));
    if (!ev.name) return sendReply(env, message, mail, "I couldn't work out the show's name. Send it again with the name as the email subject.");
    const missing = ["date_display", "venue", "tickets_url"].filter((k) => !ev[k]).length;
    return sendReply(env, message, mail, `Here's the show I drafted:\n\n${eventText(ev)}\n\n` +
      (missing ? "Some details are missing. You can still add it and fill them in from the site editor, or send it again with them written in the email.\n\n" : "") +
      `Tap to check and put it on the site:\n${await draftLink(env, { k: "event", event: ev })}\n\nNothing is added until you tap that. The link lasts ${INBOX_DRAFT_DAYS} days.`);
  }
  return sendReply(env, message, mail, "I couldn't tell what to add from that email, so nothing changed.\n\n• For news: send the article's link.\n• For a show: attach the poster and write the name, date, venue and ticket link.");
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(env) });
    const url = new URL(request.url);
    try {
      // Unauthenticated health/version check.
      if (url.pathname === "/api/version") {
        return json(env, 200, { version: "2026-12-05", aiBound: !!env.AI, centreLogin: !!(env.SUPABASE_URL && env.SUPABASE_KEY), crmSync: !!(env.CRM_KEY && env.CRM_KEY.length >= 32), inbox: (await inboxSenders(env)).length > 0, inboxEditable: !!env.INBOX, inboxRelay: !!(env.INBOX_RELAY_KEY && env.INBOX_RELAY_KEY.length >= 32), endpoints: ["login", "load", "save", "upload", "parse-url", "parse-poster", "crm/event", "inbox/senders"] });
      }
      // Mail handed over by the relay Worker that sits in the domain's own Cloudflare
      // account. It gets back what to do with the message: bounce it, or send a reply.
      if (url.pathname === "/api/inbox" && request.method === "POST") {
        const key = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
        if (!env.INBOX_RELAY_KEY || env.INBOX_RELAY_KEY.length < 32 || !safeEqual(key, env.INBOX_RELAY_KEY)) return json(env, 401, { error: "Not allowed" });
        const out = { reject: "", reply: "" };
        const relayed = {
          from: request.headers.get("X-Mail-From") || "",
          to: request.headers.get("X-Mail-To") || "",
          raw: request.body,
          headers: new Headers({
            "auto-submitted": request.headers.get("X-Mail-Auto-Submitted") || "",
            "list-id": request.headers.get("X-Mail-List-Id") || "",
            "authentication-results": request.headers.get("X-Mail-Auth") || "",
          }),
          setReject(reason) { out.reject = String(reason); },
          async reply(m) { out.reply = m.raw; },
        };
        const capture = class { constructor(from, to, raw) { this.raw = raw; } };
        try {
          await handleInboxEmail(relayed, { ...env, AI: env.AI, EMAIL_MESSAGE_CLASS: capture });
        } catch (e) {
          console.log("inbox: failed:", String(e && e.stack || e));
          out.reject = "Sorry, the A.R.T website inbox hit a problem. Please try again.";
        }
        return json(env, 200, out);
      }

      // Approve links from the email inbox: the signed link itself is the permission.
      if (url.pathname === "/inbox/approve" && (request.method === "GET" || request.method === "POST")) {
        return await inboxApprove(env, request, url);
      }
      if (url.pathname === "/api/login" && request.method === "POST") {
        const { password } = await request.json();
        await new Promise((r) => setTimeout(r, 300));
        if (!password || !safeEqual(String(password), env.EDITOR_PASSWORD)) return json(env, 401, { error: "Wrong password" });
        return json(env, 200, { token: await issueSession(env) });
      }

      const auth = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      // The CRM's key only reaches its own two endpoints: posting gigs and uploading their posters.
      if (isCrm(env, auth)) {
        if (url.pathname === "/api/crm/event" && request.method === "POST") {
          const r = await crmEvent(env, await request.json());
          return json(env, r.status, r.out);
        }
        if (url.pathname !== "/api/upload") return json(env, 403, { error: "Not allowed" });
      } else if (!(await validSession(env, auth)) && !(await isCentreManager(env, auth))) {
        return json(env, 401, { error: "Not logged in" });
      }

      if (url.pathname === "/api/inbox/senders" && request.method === "POST") {
        const r = await inboxSendersApi(env, await request.json());
        return json(env, r.status, r.out);
      }

      if (url.pathname === "/api/load" && request.method === "POST") {
        const { type } = await request.json();
        const path = TYPE_PATHS[type];
        if (!path) return json(env, 400, { error: "Unknown content type" });
        const dir = env.SITE_DIR ? env.SITE_DIR + "/" : "";
        const data = await ghGetJson(env, dir + path);
        return json(env, 200, { [type]: (data && Array.isArray(data[type])) ? data[type] : [] });
      }

      if (url.pathname === "/api/save" && request.method === "POST") {
        const { type, data } = await request.json();
        const path = TYPE_PATHS[type];
        if (!path) return json(env, 400, { error: "Unknown content type" });
        const content = JSON.stringify({ [type]: data[type] ?? data }, null, 2) + "\n";
        await ghPut(env, path, utf8ToB64(content), `Editor: update ${type}`);
        return json(env, 200, { ok: true });
      }

      if (url.pathname === "/api/upload" && request.method === "POST") {
        const { filename, dataBase64 } = await request.json();
        if (!/\.(jpe?g|png|webp|gif)$/i.test(filename || "")) return json(env, 400, { error: "Need a .jpg/.png/.webp/.gif file" });
        const path = await commitImage(env, filename, (dataBase64 || "").replace(/^data:[^;]+;base64,/, ""));
        return json(env, 200, { path });
      }

      // ---- auto-fill: news from a URL (page metadata, reframed by AI when bound) ----
      if (url.pathname === "/api/parse-url" && request.method === "POST") {
        const raw = String((await request.json()).url || "").trim();
        if (!raw) return json(env, 400, { error: "Paste a link first" });
        const n = await newsFromUrl(env, raw);
        if (n.error) return json(env, 502, { error: n.error });
        return json(env, 200, n);
      }

      // ---- auto-fill: event from a poster (Workers AI vision; graceful) ----
      if (url.pathname === "/api/parse-poster" && request.method === "POST") {
        const { filename, dataBase64 } = await request.json();
        const clean = (dataBase64 || "").replace(/^data:[^;]+;base64,/, "");
        if (!clean) return json(env, 400, { error: "No image" });
        const poster = await commitImage(env, filename || "poster.jpg", clean);

        let f = {};
        if (env.AI) {
          try {
            const system = "You read event and concert posters accurately and reply with ONLY one valid JSON object, no other text. Do not guess or invent details.";
            const user =
              'Extract from this poster: {"name":"","date_display":"","venue":"","lineup":""}. ' +
              "name = the biggest title (the event or festival name). date_display = the date(s) exactly as printed. " +
              "venue = the venue and city/town. lineup = all the performing acts, comma-separated. " +
              'Use "" for anything not shown.';
            f = await aiVisionJson(env, clean, system, user, 600);
          } catch { /* leave fields blank for manual entry */ }
        }
        return json(env, 200, {
          poster,
          poster_alt: f.name ? "Poster for " + f.name : "Event poster",
          eyebrow: "Upcoming",
          name: f.name || "",
          date_display: f.date_display || "",
          venue: f.venue || "",
          lineup: f.lineup || "",
          tickets_url: "",
          _ai: !!env.AI,
        });
      }

      return json(env, 404, { error: "Not found" });
    } catch (e) {
      return json(env, 500, { error: String(e.message || e) });
    }
  },

  // Mail routed here by Cloudflare Email Routing (see "Email inbox" above).
  async email(message, env, ctx) {
    try {
      await handleInboxEmail(message, env);
    } catch (e) {
      console.log("inbox: failed:", String(e && e.stack || e));
      message.setReject("Sorry, the A.R.T website inbox hit a problem. Please try again.");
    }
  },
};
