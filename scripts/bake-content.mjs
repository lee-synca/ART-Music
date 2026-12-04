// Build-time render of the News and Events sections into static HTML.
//
// The team edits data/art-news.json and data/art-events.json (via the admin
// editor). Those sections used to render client-side only, which meant non-JS
// crawlers — including AI answer engines (GPTBot, ClaudeBot, PerplexityBot) —
// saw two empty sections and missed the press coverage + live shows.
//
// This bakes the same card HTML that js/content.js produces directly into
// index.html between markers, so the content is in the raw HTML. js/content.js
// still runs as a fallback when the static content is absent.
//
// The same data also feeds /live/ (live/index.html): upcoming and past show lists, the
// MusicEvent JSON-LD and the share/description meta, between <!-- AUTO:LIVE-* --> markers.
//
// It also writes the MusicEvent JSON-LD (upcoming events only) into the <head>
// between <!-- AUTO:EVENTS-SCHEMA --> markers, from the same data, so the
// structured data never goes stale when a show passes or a new one is added.
//
// Run: node scripts/bake-content.mjs   (also runs in .github/workflows/bake-content.yml)

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const INDEX = join(root, "index.html");
const LIVE = join(root, "live", "index.html");

const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const attr = (s) => esc(s).replace(/"/g, "&quot;");
const url = (s) => {
  s = String(s == null ? "" : s).trim();
  if (!s || s.charAt(0) === "#" || /^(https?:|mailto:|tel:)/i.test(s)) return s;
  return "https://" + s.replace(/^\/+/, "");
};

// Finished shows stay on the page (it shows how much A.R.T play live), marked "Past show"
// and listed after the upcoming ones. A show counts as finished the day after its last
// date, in New Zealand time. The date comes from an optional "date" field (YYYY-MM-DD),
// otherwise from the last "21 November 2026"-style date in date_display.
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
function endDate(ev) {
  if (ev.date && /^\d{4}-\d{2}-\d{2}$/.test(String(ev.date).trim())) return String(ev.date).trim();
  const re = /(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})/gi;
  let m, last = null;
  while ((m = re.exec(String(ev.date_display || "")))) last = m;
  if (!last) return null;
  const mm = String(MONTHS.indexOf(last[2].toLowerCase()) + 1).padStart(2, "0");
  return `${last[3]}-${mm}-${String(last[1]).padStart(2, "0")}`;
}
const todayNZ = process.env.ART_TODAY || new Intl.DateTimeFormat("en-CA", { timeZone: "Pacific/Auckland" }).format(new Date());
const isPast = (ev) => { const d = endDate(ev); return !!d && d < todayNZ; };
// Upcoming first (in the order the team set), then past shows, most recent first.
function orderEvents(list) {
  const up = list.filter((ev) => !isPast(ev));
  const past = list.filter(isPast).sort((a, b) => (endDate(b) < endDate(a) ? -1 : endDate(b) > endDate(a) ? 1 : 0));
  return up.concat(past);
}

// ---- MusicEvent JSON-LD (upcoming events only) ----
const SITE = "https://artmusic.co.nz";
const absUrl = (s) => {
  s = String(s == null ? "" : s).trim();
  if (!s) return "";
  return /^https?:/i.test(s) ? s : SITE + "/" + s.replace(/^\.?\/+/, "");
};
const MONTH_RE = MONTHS.map((m) => m[0].toUpperCase() + m.slice(1)).join("|");
const iso = (d, m, y) => `${y}-${String(MONTHS.indexOf(String(m).toLowerCase()) + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
// First day of the show: optional "start_date" (YYYY-MM-DD), else "19–20 February 2027" -> 2027-02-19,
// else the first "21 November 2026"-style date in date_display.
function startDate(ev) {
  if (ev.start_date && /^\d{4}-\d{2}-\d{2}$/.test(String(ev.start_date).trim())) return String(ev.start_date).trim();
  const text = String(ev.date_display || "");
  let m = new RegExp(`(\\d{1,2})\\s*[–—-]\\s*\\d{1,2}\\s+(${MONTH_RE})\\s+(\\d{4})`, "i").exec(text);
  if (m) return iso(m[1], m[2], m[3]);
  m = new RegExp(`(\\d{1,2})\\s+(${MONTH_RE})\\s+(\\d{4})`, "i").exec(text);
  return m ? iso(m[1], m[2], m[3]) : null;
}
// The data has a free-text venue ("Bay Oval, Mount Maunganui"). Optional fields venue_name, locality,
// region and country override the guess; region/country otherwise come from this small lookup.
const PLACES = {
  wellington: { region: "Wellington", country: "NZ" },
  "mount maunganui": { region: "Bay of Plenty", country: "NZ" },
  "gold coast": { region: "Queensland", country: "AU" },
};
function eventLocation(ev) {
  const parts = String(ev.venue || "").split(",").map((p) => p.trim()).filter(Boolean);
  const name = ev.venue_name || parts[0];
  if (!name) return null;
  const locality = ev.locality || (parts.length > 1 ? parts[parts.length - 1] : "");
  const known = PLACES[locality.toLowerCase()] || {};
  const address = { "@type": "PostalAddress" };
  if (locality) address.addressLocality = locality;
  if (ev.region || known.region) address.addressRegion = ev.region || known.region;
  if (ev.country || known.country) address.addressCountry = ev.country || known.country;
  const place = { "@type": "Place", name };
  if (Object.keys(address).length > 1) place.address = address;
  return place;
}
const STATUS = { cancelled: "EventCancelled", canceled: "EventCancelled", postponed: "EventPostponed", rescheduled: "EventRescheduled" };
function eventLd(ev, pageUrl) {
  const start = startDate(ev);
  if (!start || !ev.name) return null;
  const end = endDate(ev);
  const ld = { "@context": "https://schema.org", "@type": "MusicEvent", name: ev.name, startDate: start };
  if (end && end > start) ld.endDate = end;
  ld.eventStatus = "https://schema.org/" + (STATUS[String(ev.status || "").toLowerCase()] || "EventScheduled");
  ld.eventAttendanceMode = "https://schema.org/OfflineEventAttendanceMode";
  const loc = eventLocation(ev);
  if (loc) ld.location = loc;
  if (ev.poster) ld.image = absUrl(ev.poster);
  ld.url = pageUrl || SITE + "/#live";
  ld.performer = { "@id": SITE + "/#art" };
  const desc = ev.description || ev.lineup;
  if (desc) ld.description = String(desc).trim();
  if (ev.tickets_url && String(ev.tickets_url).trim()) {
    const offer = { "@type": "Offer", url: url(ev.tickets_url), availability: "https://schema.org/InStock" };
    if (ev.price != null && ev.price !== "") {
      offer.price = String(ev.price);
      offer.priceCurrency = ev.currency || ev.price_currency || "NZD";
    }
    ld.offers = offer;
  }
  return ld;
}
const eventsSchema = (list, urlFor) => list.filter((ev) => !isPast(ev)).map((ev) => eventLd(ev, urlFor && urlFor(ev))).filter(Boolean).map((ld) =>
  `<script type="application/ld+json">\n  ${JSON.stringify(ld, null, 2).replace(/</g, "\\u003c").split("\n").join("\n  ")}\n  </script>`
).join("\n  ");

function eventCard(ev) {
  const past = isPast(ev);
  const ticket = past ? ""
    : ev.tickets_url && ev.tickets_url.trim()
    ? `<a class="btn btn--ink" href="${attr(url(ev.tickets_url))}" target="_blank" rel="noopener">Tickets</a>`
    : `<span class="btn btn--ink event__soon" aria-disabled="true">Tickets on sale soon</span>`;
  return `<div class="card event${past ? " event--past" : ""}">` +
      `<a class="event__poster" style="background-image:url(&quot;${attr(encodeURI(ev.poster || ""))}&quot;)" href="${attr(ev.poster)}" target="_blank" rel="noopener" aria-label="View the ${attr(ev.name)} poster">` +
        `<img src="${attr(ev.poster)}" alt="${attr(ev.poster_alt)}" loading="lazy">` +
        (past ? `<span class="event__banner">Past show</span>` : "") +
      `</a>` +
      `<div class="event__body">` +
        `<div class="label ${past ? "label--past" : "label--coral"}">${esc(past ? "Past show" : ev.eyebrow || "Upcoming")}</div>` +
        `<h3 class="event__name">${esc(ev.name)}</h3>` +
        `<div class="event__date">${esc(ev.date_display)}</div>` +
        `<div class="event__venue">${esc(ev.venue)}</div>` +
        (ev.lineup ? `<p class="event__lineup">${esc(ev.lineup)}</p>` : "") +
        `<div class="event__actions">${ticket}` +
          `<a class="btn btn--soft" href="#connect">Get show alerts</a>` +
        `</div>` +
      `</div>` +
    `</div>`;
}

function newsCard(n) {
  return `<article class="card news-card">` +
      `<img class="news-card__img" src="${attr(n.image)}" alt="${attr(n.image_alt)}" loading="lazy" width="800" height="450">` +
      `<div class="news-card__body">` +
        `<div class="label label--coral">${esc(n.label)}</div>` +
        `<h3>${esc(n.headline)}</h3>` +
        (n.summary ? `<p>${esc(n.summary)}</p>` : "") +
        `<a class="news-card__link" href="${attr(url(n.link))}" target="_blank" rel="noopener">Read on ${esc(n.source)} &rarr;</a>` +
      `</div>` +
    `</article>`;
}

function readItems(file, key) {
  try {
    const data = JSON.parse(readFileSync(join(root, "data", file), "utf8"));
    return Array.isArray(data[key]) ? data[key] : [];
  } catch { return []; }
}

// Ensure the container has the marker pair, then replace what's between them.
function bake(html, containerId, name, cardsHtml) {
  const open = `<!-- AUTO:${name} -->`;
  const close = `<!-- /AUTO:${name} -->`;
  if (!html.includes(open)) {
    // First run: inject empty markers inside the (empty) container div.
    const emptyDiv = new RegExp(`(id="${containerId}">)(</div>)`);
    html = html.replace(emptyDiv, `$1${open}${close}$2`);
  }
  const between = new RegExp(`${open}[\\s\\S]*?${close.replace("/", "\\/")}`);
  return html.replace(between, () => `${open}\n          ${cardsHtml}\n          ${close}`);
}

// Same idea for the <head>: on first run the marker pair is added just before </head>.
function bakeHead(html, name, content) {
  const open = `<!-- AUTO:${name} -->`;
  const close = `<!-- /AUTO:${name} -->`;
  if (!html.includes(open)) html = html.replace("</head>", () => `  ${open}${close}\n</head>`);
  const between = new RegExp(`${open}[\\s\\S]*?${close.replace("/", "\\/")}`);
  return html.replace(between, () => `${open}\n  ${content ? content + "\n  " : ""}${close}`);
}

// ---- /live/ page ----
// Anchor id for each show ("Kingston Calling" -> "kingston-calling"); duplicates get -2, -3...
function slugMap(list) {
  const seen = {}, map = new Map();
  for (const ev of list) {
    const base = String(ev.name || "show").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "show";
    seen[base] = (seen[base] || 0) + 1;
    map.set(ev, seen[base] > 1 ? base + "-" + seen[base] : base);
  }
  return map;
}

// Site-root path for a poster ("assets/img/x.jpg" -> "/assets/img/x.jpg"); absolute URLs are left alone.
const rootPath = (p) => { p = String(p == null ? "" : p).trim(); return /^https?:/i.test(p) ? p : "/" + p.replace(/^[.]?[/]+/, ""); };

function liveUpcomingBlock(up, slugs) {
  if (!up.length) {
    return `<section class="lv-block" aria-labelledby="lv-up-title">
      <div class="wrap">
        <div class="section-head"><h2 id="lv-up-title">Upcoming shows</h2></div>
        <div class="card lv-empty">
          <h3>No shows announced right now.</h3>
          <p>New A.R.T dates are added here as soon as they&#39;re confirmed. <a class="textlink" href="/#connect">Sign up on the homepage</a> to hear first.</p>
        </div>
      </div>
    </section>`;
  }
  const cards = up.map((ev) => {
    const ticket = ev.tickets_url && ev.tickets_url.trim()
      ? `<a class="btn btn--ink" href="${attr(url(ev.tickets_url))}" target="_blank" rel="noopener">Get tickets</a>`
      : `<span class="btn btn--ink event__soon" aria-disabled="true">Tickets on sale soon</span>`;
    return `<article class="card event lv-event" id="${attr(slugs.get(ev))}">` +
        `<a class="event__poster" style="background-image:url(&quot;${attr(encodeURI(rootPath(ev.poster)))}&quot;)" href="${attr(rootPath(ev.poster))}" target="_blank" rel="noopener" aria-label="View the ${attr(ev.name)} poster">` +
          `<img src="${attr(rootPath(ev.poster))}" alt="${attr(ev.poster_alt)}" loading="lazy">` +
        `</a>` +
        `<div class="event__body">` +
          `<div class="label label--coral">${esc(ev.eyebrow || "Upcoming")}</div>` +
          `<h3 class="event__name">${esc(ev.name)}</h3>` +
          `<div class="event__date">${esc(ev.date_display)}</div>` +
          `<div class="event__venue">${esc(ev.venue)}</div>` +
          (ev.lineup ? `<p class="event__lineup">${esc(ev.lineup)}</p>` : "") +
          `<div class="event__actions">${ticket}<a class="btn btn--soft" href="/#connect">Get show alerts</a></div>` +
        `</div>` +
      `</article>`;
  }).join("\n        ");
  return `<section class="lv-block" aria-labelledby="lv-up-title">
      <div class="wrap">
        <div class="section-head">
          <h2 id="lv-up-title">Upcoming shows</h2>
          <p>Festivals and headline nights, with tickets.</p>
        </div>
        <div class="event-list">
        ${cards}
        </div>
      </div>
    </section>`;
}

function livePastBlock(past) {
  if (!past.length) return "";
  const rows = past.map((ev) =>
    `<div class="show"><div class="show__meta"><span class="show__date">${esc(ev.date_display)}</span>` +
    `<div><div class="show__venue">${esc(ev.name)}</div><div class="show__city">${esc(ev.venue)}</div></div></div></div>`
  ).join("\n          ");
  return `<section class="lv-block lv-past" aria-labelledby="lv-past-title">
      <div class="wrap">
        <div class="section-head">
          <h2 id="lv-past-title">Past shows</h2>
          <p>Where A.R.T have played recently.</p>
        </div>
        <div class="card showlist">
          ${rows}
        </div>
      </div>
    </section>`;
}

// Description + share tags in <head>: names the next shows; og:image is the first upcoming poster.
function liveMeta(up) {
  const items = up.slice(0, 3).map((ev) => `${ev.name} (${String(ev.date_display).replace(/^[A-Za-z]+days+/, "")})`);
  const desc = up.length
    ? `Upcoming A.R.T shows and tour dates: ${items.join("; ")}. Tickets and details for Wellington R&B trio A.R.T.`
    : "A.R.T live dates and past shows. No shows announced right now. Sign up for alerts when new tour dates for the Wellington R&B, island soul and Poly reggae trio go on sale.";
  const first = up.find((ev) => ev.poster && String(ev.poster).trim());
  const lines = [
    `<meta name="description" content="${attr(desc)}">`,
    `<meta property="og:description" content="${attr(desc)}">`,
    `<meta property="og:image" content="${attr(first ? absUrl(first.poster) : SITE + "/assets/img/og-image.jpg")}">`,
  ];
  if (first) lines.push(`<meta property="og:image:alt" content="${attr(first.poster_alt || first.name)}">`);
  else lines.push(`<meta property="og:image:width" content="1200">`, `<meta property="og:image:height" content="630">`);
  lines.push(`<meta name="twitter:description" content="${attr(desc)}">`);
  lines.push(`<meta name="twitter:image" content="${attr(first ? absUrl(first.poster) : SITE + "/assets/img/og-image.jpg")}">`);
  return lines.join("\n  ");
}

// Replace everything between existing <!-- AUTO:NAME --> ... <!-- /AUTO:NAME --> markers (body sections).
function bakeBlock(html, name, content) {
  const open = `<!-- AUTO:${name} -->`, close = `<!-- /AUTO:${name} -->`;
  if (!html.includes(open) || !html.includes(close)) throw new Error(`live/index.html is missing the ${open} markers`);
  const between = new RegExp(`${open}[\\s\\S]*?${close.replace("/", "\\/")}`);
  return html.replace(between, () => `${open}\n    ${content ? content + "\n    " : ""}${close}`);
}

// Work in LF internally; write back with the file's own line endings (CRLF on Windows checkouts).
const raw = readFileSync(INDEX, "utf8");
const crlf = raw.includes("\r\n");
let html = raw.replace(/\r\n/g, "\n");
const allEvents = readItems("art-events.json", "events");
const events = orderEvents(allEvents);
const news = readItems("art-news.json", "news");

html = bake(html, "events-list", "EVENTS", events.map(eventCard).join("\n          "));
html = bake(html, "news-grid", "NEWS", news.map(newsCard).join("\n          "));
html = bakeHead(html, "EVENTS-SCHEMA", eventsSchema(allEvents));

writeFileSync(INDEX, crlf ? html.replace(/\n/g, "\r\n") : html);

// /live/ page
const liveRaw = readFileSync(LIVE, "utf8");
const liveCrlf = liveRaw.includes("\r\n");
let live = liveRaw.replace(/\r\n/g, "\n");
const liveUp = events.filter((ev) => !isPast(ev));
const livePast = events.filter(isPast);
const slugs = slugMap(allEvents);
live = bakeHead(live, "LIVE-META", liveMeta(liveUp));
live = bakeHead(live, "LIVE-SCHEMA", eventsSchema(allEvents, (ev) => `${SITE}/live/#${slugs.get(ev)}`));
live = bakeBlock(live, "LIVE-UPCOMING", liveUpcomingBlock(liveUp, slugs));
live = bakeBlock(live, "LIVE-PAST", livePastBlock(livePast));
writeFileSync(LIVE, liveCrlf ? live.replace(/\n/g, "\r\n") : live);
const upcoming = events.filter((ev) => !isPast(ev)).length;
console.log(`Baked ${news.length} news item(s) and ${events.length} event(s) (${events.length - upcoming} past) into index.html; ${upcoming} upcoming event(s) in JSON-LD. Baked /live/ (${liveUp.length} upcoming, ${livePast.length} past).`);
