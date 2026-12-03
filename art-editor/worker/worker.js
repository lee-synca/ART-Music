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

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(env) });
    const url = new URL(request.url);
    try {
      // Unauthenticated health/version check.
      if (url.pathname === "/api/version") {
        return json(env, 200, { version: "2026-12-04", aiBound: !!env.AI, centreLogin: !!(env.SUPABASE_URL && env.SUPABASE_KEY), crmSync: !!(env.CRM_KEY && env.CRM_KEY.length >= 32), endpoints: ["login", "load", "save", "upload", "parse-url", "parse-poster", "crm/event"] });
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

      // ---- auto-fill: news from a URL (page metadata; no AI needed) ----
      if (url.pathname === "/api/parse-url" && request.method === "POST") {
        const raw = String((await request.json()).url || "").trim();
        if (!raw) return json(env, 400, { error: "Paste a link first" });
        const { res, full, html } = await fetchHtml(raw);
        if (!res.ok) return json(env, 502, { error: `Couldn't open that link (${res.status})` });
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
        return json(env, 200, { label: tag, headline, summary, source, link: full, image, image_alt: headline ? headline.slice(0, 80) : "Article image" });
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
};
