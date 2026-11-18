/* A.R.T Control Centre — Home, Fans, QR drops, Team.
   The database decides who can see and change what; this app only reflects it.
   All data goes through the database functions in ControlCentre/supabase/migrations. */
(function () {
  "use strict";
  const cfg = window.ART_CENTRE || {};
  const DEV = cfg.key === "dev"; // local test mode: demo data, pick-a-user login
  const $ = (s, r = document) => r.querySelector(s);
  const screen = (id) => ["setup", "login", "denied", "app"].forEach((v) => $("#" + v).classList.toggle("hide", v !== id));

  // ---------- tiny DOM helper (text is always set as text, never as HTML)
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "value") el.value = v;
      else if (v === true) el.setAttribute(k, "");
      else el.setAttribute(k, v);
    }
    kids.flat().forEach((c) => { if (c != null && c !== false) el.append(c.nodeType ? c : String(c)); });
    return el;
  }
  const nf = (n) => Number(n || 0).toLocaleString("en-NZ");
  const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString("en-NZ", { day: "numeric", month: "short", year: "numeric" }) : "");
  const sourceLabel = (s) => !s ? "" : s === "website" ? "Website" : s.startsWith("drop:") ? "QR · " + s.slice(5) : s.startsWith("import") ? "Imported" : s;

  let toastTimer;
  function toast(msg, isErr) {
    const t = $("#toast"); t.textContent = msg; t.className = "toast on" + (isErr ? " toast--err" : "");
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = "toast"), isErr ? 6000 : 3000);
  }
  // Messages we wrote ourselves (validation / permission) are safe to show as-is.
  const friendly = (e) => (e && (e.code === "22023" || e.code === "42501") && e.message) || "Something went wrong. Please try again.";

  if (!cfg.url || !cfg.key) { screen("setup"); return; }

  // ---------- session + API
  let token = "", me = null, sb = null;

  async function call(path, opts) {
    const r = await fetch(cfg.url + path, {
      method: "POST", ...opts,
      headers: { apikey: cfg.key, Authorization: "Bearer " + token, ...(opts.headers || {}) },
    });
    if (r.status === 204) return null;
    const j = await r.json().catch(() => null);
    if (!r.ok) { const e = new Error((j && (j.message || j.error)) || "Request failed"); e.code = j && j.code; e.status = r.status; throw e; }
    return j;
  }
  const rpc = (name, args) => call("/rest/v1/rpc/" + name, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(args || {}) });
  async function upload(bucket, dropId, file) {
    const safe = file.name.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "") || "file";
    const path = dropId + "/" + Date.now() + "-" + safe;
    await call("/storage/v1/object/" + bucket + "/" + path, {
      headers: { "Content-Type": file.type || "application/octet-stream", "x-upsert": "true" }, body: file,
    });
    return path;
  }

  // ---------- login
  async function signedIn(newToken) {
    token = newToken;
    if (!token) { me = null; screen("login"); return; }
    let rows;
    try { rows = await rpc("centre_me"); } catch (_) { rows = null; }
    if (!rows || !rows[0]) { screen("denied"); return; }
    me = rows[0]; me.manager = me.role === "manager";
    $("#whoEmail").textContent = me.display_name || me.email;
    screen("app");
    if (/access_token|code=/.test(location.hash + location.search)) history.replaceState(null, "", location.pathname);
    route();
  }

  if (DEV) {
    $("#loginReal").classList.add("hide"); $("#loginDev").classList.remove("hide");
    fetch(cfg.url + "/dev/users").then((r) => r.json()).then((users) => {
      users.forEach((u) => $("#devUsers").append(h("button", {
        class: "btn " + (u.role === "manager" ? "btn--grad" : "btn--soft"), type: "button",
        onclick: () => { sessionStorage.setItem("art_dev_user", u.id); signedIn("dev-user:" + u.id); },
      }, "Log in as " + u.label)));
    }).catch(() => { $("#loginNote").textContent = "The test backend isn't running."; $("#loginNote").className = "note note--err"; });
    const saved = sessionStorage.getItem("art_dev_user");
    signedIn(saved ? "dev-user:" + saved : "");
  } else {
    if (!window.supabase) { screen("setup"); return; }
    sb = window.supabase.createClient(cfg.url, cfg.key);
    $("#loginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = $("#loginBtn"), out = $("#loginNote"), email = $("#email").value.trim();
      if (!email) return;
      btn.disabled = true; out.className = "note"; out.textContent = "Sending…";
      const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } });
      btn.disabled = false;
      // Same message whether or not the email is on the team, so the form can't be used to find out who is.
      if (error && error.status === 429) { out.className = "note note--err"; out.textContent = "Too many tries. Wait a minute and try again."; }
      else { out.className = "note note--ok"; out.textContent = "If that email is on the team, a login link is on its way. Check your inbox."; }
    });
    sb.auth.onAuthStateChange((_e, session) => setTimeout(() => signedIn(session ? session.access_token : ""), 0));
  }
  document.querySelectorAll("[data-logout]").forEach((b) => b.addEventListener("click", async () => {
    if (DEV) { sessionStorage.removeItem("art_dev_user"); signedIn(""); } else await sb.auth.signOut();
  }));

  // ---------- dialog
  const dlg = $("#dialog");
  function openDialog(...kids) { const b = $("#dialogBody"); b.textContent = ""; b.append(...kids); dlg.showModal(); }
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
  const field = (label, input, hint) => h("div", { class: "field" }, h("label", { for: input.id }, label), input, hint && h("div", { class: "hint" }, hint));
  function confirmBox(title, text, actionLabel, onYes) {
    openDialog(h("h2", null, title), h("p", { class: "muted" }, text),
      h("div", { class: "form__actions", style: "margin-top:20px" },
        h("button", { class: "btn btn--danger", type: "button", onclick: async () => { dlg.close(); await onYes(); } }, actionLabel),
        h("button", { class: "btn btn--soft", type: "button", onclick: () => dlg.close() }, "Cancel")));
  }

  // ---------- routing
  const view = $("#view");
  function route() {
    if (!me) return;
    if (dlg.open) dlg.close();
    const [name, arg] = (location.hash.replace(/^#/, "") || "home").split("/");
    const tab = name === "drop" ? "drops" : name === "mail" ? "email" : name;
    document.querySelectorAll(".tab").forEach((t) => t.dataset.tab === tab ? t.setAttribute("aria-current", "page") : t.removeAttribute("aria-current"));
    const pages = { home: homeView, fans: fansView, drops: dropsView, drop: dropView, email: emailView, mail: mailView, team: teamView };
    view.textContent = "";
    view.append(h("p", { class: "muted" }, "Loading…"));
    (pages[name] || homeView)(arg).catch((e) => { view.textContent = ""; view.append(h("div", { class: "panel" }, h("p", null, friendly(e)))); });
    window.scrollTo(0, 0);
  }
  window.addEventListener("hashchange", route);
  const show = (...kids) => { view.textContent = ""; view.append(...kids.flat().filter((k) => k != null && k !== false)); };
  const head = (title, ...actions) => h("div", { class: "head" }, h("h1", null, title), h("div", { class: "head__actions" }, ...actions));
  const tile = (num, cap) => h("div", { class: "tile" }, h("div", { class: "tile__num" }, nf(num)), h("div", { class: "tile__cap" }, cap));

  // ================================================================ HOME
  async function homeView() {
    const d = await rpc("centre_home");
    show(
      head("Kia ora" + (me.display_name ? ", " + me.display_name : "")),
      h("div", { class: "tiles" },
        tile(d.fans, "Fans on the list"), tile(d.fans_week, "New this week"),
        tile(d.qr_signups, "QR signups"), tile(d.plays, "Early listens played")),
      h("section", { class: "panel" }, h("h2", null, "Newest fans"),
        d.latest.length ? d.latest.map((f) => h("div", { class: "row" },
          h("div", { class: "row__main" }, h("div", { class: "strong" }, f.first_name || f.email), h("div", { class: "muted" }, [f.first_name ? f.email : "", f.city].filter(Boolean).join(" · "))),
          h("div", { class: "row__side muted" }, sourceLabel(f.consent_source) + " · " + fmtDate(f.created_at))))
          : h("p", { class: "muted" }, "No fans yet. They'll appear here as people sign up.")),
      h("section", { class: "panel" }, h("h2", null, "Website"),
        h("div", { class: "form__actions" },
          h("a", { class: "btn btn--soft", href: "../" }, "Edit events & news"),
          h("a", { class: "btn btn--soft", href: "../../", target: "_blank", rel: "noopener" }, "View the site"))),
      h("p", { class: "muted" }, me.manager ? "You're a manager: you can change everything and invite the team." : "You're on the team: you can see everything. The manager makes changes."));
  }

  // ================================================================ FANS
  const fanState = { search: "", status: "", page: 0 };
  const PAGE = 50;
  async function fansView() {
    const search = h("input", { id: "fanSearch", type: "search", placeholder: "Search email, name or town", value: fanState.search, "aria-label": "Search fans" });
    const status = h("select", { id: "fanStatus", "aria-label": "Filter by status" },
      [["", "Everyone"], ["subscribed", "Subscribed"], ["unsubscribed", "Unsubscribed"], ["bounced", "Bounced"]].map(([v, t]) => h("option", { value: v }, t)));
    status.value = fanState.status;
    const list = h("div");
    let timer;
    search.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => { fanState.search = search.value; fanState.page = 0; load(); }, 250); });
    status.addEventListener("change", () => { fanState.status = status.value; fanState.page = 0; load(); });

    async function load() {
      const d = await rpc("fans_list", { p_search: fanState.search, p_status: fanState.status, p_limit: PAGE, p_offset: fanState.page * PAGE });
      list.textContent = "";
      if (!d.rows.length) { list.append(h("div", { class: "tablewrap" }, h("div", { class: "empty" }, fanState.search || fanState.status ? "Nobody matches that search." : "No fans yet."))); return; }
      list.append(
        h("div", { class: "tablewrap" }, h("table", null,
          h("thead", null, h("tr", null, ["Email", "Name", "Town", "Joined via", "Joined", "Status"].map((t) => h("th", null, t)))),
          h("tbody", null, d.rows.map((f) => h("tr", { class: me.manager ? "click" : "", tabindex: me.manager ? "0" : null,
            onclick: me.manager ? () => editFan(f, load) : null,
            onkeydown: me.manager ? (e) => { if (e.key === "Enter") editFan(f, load); } : null },
            h("td", { class: "strong" }, f.email), h("td", null, f.first_name || ""), h("td", null, f.city || ""),
            h("td", null, sourceLabel(f.consent_source)), h("td", null, fmtDate(f.created_at)),
            h("td", null, h("span", { class: "tag tag--" + f.status }, f.status))))))),
        h("div", { class: "pager" },
          h("span", { class: "muted" }, `${nf(fanState.page * PAGE + 1)}–${nf(fanState.page * PAGE + d.rows.length)} of ${nf(d.total)}`),
          h("div", { class: "form__actions" },
            h("button", { class: "btn btn--soft btn--sm", disabled: fanState.page === 0, onclick: () => { fanState.page--; load(); } }, "Previous"),
            h("button", { class: "btn btn--soft btn--sm", disabled: (fanState.page + 1) * PAGE >= d.total, onclick: () => { fanState.page++; load(); } }, "Next"))));
    }

    show(
      head("Fans", me.manager && [
        h("button", { class: "btn btn--ink btn--sm", onclick: () => addFans(load) }, "Add or import"),
        h("button", { class: "btn btn--soft btn--sm", onclick: exportFans }, "Export"),
      ]),
      h("div", { class: "toolbar" }, search, status), list);
    await load();
  }

  function editFan(f, reload) {
    const name = h("input", { id: "fName", type: "text", value: f.first_name || "", maxlength: "80" });
    const city = h("input", { id: "fCity", type: "text", value: f.city || "", maxlength: "80" });
    const notes = h("textarea", { id: "fNotes", maxlength: "2000" }); notes.value = f.notes || "";
    const st = h("select", { id: "fStatus" }, ["subscribed", "unsubscribed", "bounced", "complained"].map((s) => h("option", { value: s }, s[0].toUpperCase() + s.slice(1))));
    st.value = f.status === "pending" ? "subscribed" : f.status;
    const save = async () => {
      try { await rpc("fan_update", { p_id: f.id, p_first_name: name.value, p_city: city.value, p_notes: notes.value, p_status: st.value }); dlg.close(); toast("Saved"); reload(); }
      catch (e) { toast(friendly(e), true); }
    };
    openDialog(h("h2", null, f.email),
      h("p", { class: "muted", style: "margin:-8px 0 16px" }, `Joined ${fmtDate(f.created_at)} via ${sourceLabel(f.consent_source) || "unknown"}${f.confirmed ? " · email confirmed" : ""}`),
      h("div", { class: "grid2" }, field("First name", name), field("Town or city", city)),
      field("Status", st, "Only subscribed fans receive emails."), field("Notes", notes),
      h("div", { class: "form__actions" },
        h("button", { class: "btn btn--grad", type: "button", onclick: save }, "Save"),
        h("button", { class: "btn btn--soft", type: "button", onclick: () => dlg.close() }, "Cancel"),
        h("button", { class: "btn btn--danger btn--sm", type: "button", style: "margin-left:auto",
          onclick: () => confirmBox("Delete this fan?", `${f.email} and their history will be removed for good. Use this for privacy requests; to just stop emails, set them to Unsubscribed.`, "Delete for good",
            async () => { try { await rpc("fan_delete", { p_id: f.id }); toast("Deleted"); reload(); } catch (e) { toast(friendly(e), true); } }) }, "Delete")));
  }

  // Accepts pasted emails or a CSV with a header row containing "email".
  function parsePeople(text) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return [];
    const split = (l) => l.split(/[,;\t]/).map((c) => c.trim().replace(/^"|"$/g, ""));
    const first = split(lines[0]).map((c) => c.toLowerCase());
    const hasHeader = first.some((c) => c.includes("email"));
    const col = (names) => first.findIndex((c) => names.some((n) => c.includes(n)));
    const iE = hasHeader ? col(["email"]) : -1, iN = hasHeader ? col(["first", "name"]) : -1, iC = hasHeader ? col(["city", "town"]) : -1;
    return (hasHeader ? lines.slice(1) : lines).map((l) => {
      const c = split(l);
      if (hasHeader) return { email: c[iE] || "", first_name: iN >= 0 ? c[iN] : "", city: iC >= 0 ? c[iC] : "" };
      const e = c.findIndex((x) => x.includes("@"));
      return { email: e >= 0 ? c[e] : c[0], first_name: "", city: "" };
    });
  }
  function addFans(reload) {
    const box = h("textarea", { id: "impText", placeholder: "mele@example.com\nsione@example.com" });
    const file = h("input", { id: "impFile", type: "file", accept: ".csv,text/csv,text/plain" });
    file.addEventListener("change", async () => { if (file.files[0]) box.value = await file.files[0].text(); });
    const agree = h("input", { id: "impAgree", type: "checkbox" });
    const out = h("div", { class: "note", role: "status" });
    const go = async (e) => {
      const people = parsePeople(box.value);
      if (!people.length) { out.className = "note note--err"; out.textContent = "Paste at least one email, or choose a file."; return; }
      if (!agree.checked) { out.className = "note note--err"; out.textContent = "Tick the box to confirm they agreed."; return; }
      e.target.disabled = true; out.className = "note"; out.textContent = "Adding…";
      try {
        const r = await rpc("fans_import", { p_rows: people, p_source: "import", p_consent_text: "Team confirmed these people agreed to receive A.R.T emails (added by " + me.email + ")" });
        dlg.close(); toast(`${nf(r.added)} added · ${nf(r.already_listed)} already on the list · ${nf(r.invalid)} not valid`); reload();
      } catch (err) { e.target.disabled = false; out.className = "note note--err"; out.textContent = friendly(err); }
    };
    openDialog(h("h2", null, "Add or import fans"),
      field("Emails, one per line", box, "Or a spreadsheet saved as CSV with columns like email, first name, city."),
      field("Or choose a CSV file", file),
      h("label", { class: "check", for: "impAgree" }, agree, h("span", null, "These people agreed to get emails from A.R.T. (Anyone who has unsubscribed stays unsubscribed.)")),
      out,
      h("div", { class: "form__actions" },
        h("button", { class: "btn btn--grad", type: "button", onclick: go }, "Add to the list"),
        h("button", { class: "btn btn--soft", type: "button", onclick: () => dlg.close() }, "Cancel")));
  }
  async function exportFans() {
    try {
      const d = await rpc("fans_list", { p_search: fanState.search, p_status: fanState.status, p_limit: 5000, p_offset: 0 });
      const q = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
      const csv = ["email,first_name,city,status,joined_via,joined"].concat(d.rows.map((f) =>
        [f.email, f.first_name, f.city, f.status, f.consent_source, (f.created_at || "").slice(0, 10)].map(q).join(","))).join("\r\n");
      download(new Blob(["﻿" + csv], { type: "text/csv" }), "art-fans-" + new Date().toISOString().slice(0, 10) + ".csv");
      toast(`Exported ${nf(d.rows.length)} fans`);
    } catch (e) { toast(friendly(e), true); }
  }
  function download(blob, name) {
    const a = h("a", { href: URL.createObjectURL(blob), download: name }); document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  // ================================================================ DROPS
  async function dropsView() {
    const drops = await rpc("drops_list");
    const create = () => {
      const title = h("input", { id: "newTitle", type: "text", maxlength: "120", placeholder: "Song title" });
      const out = h("div", { class: "note note--err", role: "status" });
      const go = async () => {
        try { const id = await rpc("drop_save", { p_id: null, p_title: title.value }); dlg.close(); location.hash = "#drop/" + id; }
        catch (e) { out.textContent = friendly(e); }
      };
      title.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
      openDialog(h("h2", null, "New QR drop"), field("Which song is it for?", title, "You'll add the track, artwork and QR codes next. Nothing is public until you go live."), out,
        h("div", { class: "form__actions" }, h("button", { class: "btn btn--grad", type: "button", onclick: go }, "Create"),
          h("button", { class: "btn btn--soft", type: "button", onclick: () => dlg.close() }, "Cancel")));
      title.focus();
    };
    show(head("QR drops", me.manager && h("button", { class: "btn btn--ink btn--sm", onclick: create }, "New drop")),
      drops.length ? h("div", { class: "dropcards" }, drops.map((d) => h("a", { class: "dropcard", href: "#drop/" + d.id },
        h("span", { class: "tag tag--" + d.status }, d.status), h("h3", null, d.title),
        h("div", { class: "muted" }, d.release_at ? "Release " + fmtDate(d.release_at) : "No release date yet"),
        h("div", { class: "dropcard__stats" },
          h("div", null, h("b", null, nf(d.signups)), "signups"), h("div", null, h("b", null, nf(d.listeners)), "listened"),
          h("div", null, h("b", null, nf(d.plays)), "plays"), h("div", null, h("b", null, nf(d.placements)), "QR codes")))))
        : h("div", { class: "panel empty" }, "No drops yet. A drop gives fans an early listen of an unreleased single in exchange for their email."));
  }

  const toLocal = (iso) => { if (!iso) return ""; const d = new Date(iso); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
  const dropUrl = (code) => new URL("../../drop/?c=" + code, location.href).href;

  function drawQr(canvas, text, px) {
    const qr = window.qrcode(0, "M"); qr.addData(text); qr.make();
    const n = qr.getModuleCount(), quiet = 4, cell = Math.floor(px / (n + quiet * 2)), size = cell * (n + quiet * 2);
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, size, size); ctx.fillStyle = "#000";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * cell, (r + quiet) * cell, cell, cell);
  }

  async function dropView(id) {
    const data = await rpc("drop_get", { p_id: id });
    if (!data) { show(h("a", { class: "back", href: "#drops" }, "← All drops"), h("div", { class: "panel" }, "That drop no longer exists.")); return; }
    const d = data.drop, ro = !me.manager;
    const reload = () => dropView(id);

    const f = {
      title: h("input", { id: "dTitle", type: "text", value: d.title, maxlength: "120", disabled: ro }),
      release: h("input", { id: "dRelease", type: "datetime-local", value: toLocal(d.release_at), disabled: ro }),
      plays: h("input", { id: "dPlays", type: "number", min: "1", max: "100", value: d.max_plays, disabled: ro }),
      subject: h("input", { id: "dSubject", type: "text", value: d.email_subject || "", maxlength: "200", placeholder: "Your early listen: " + d.title, disabled: ro }),
      body: h("textarea", { id: "dBody", maxlength: "10000", disabled: ro, placeholder: "Thanks for scanning! Here's your private link to hear it first." }),
      released: h("input", { id: "dReleased", type: "url", value: d.released_url || "", placeholder: "https://…", disabled: ro }),
    };
    f.body.value = d.email_body || "";
    let artwork = d.artwork_path, audio = d.audio_path;

    const save = async (quiet) => {
      await rpc("drop_save", {
        p_id: id, p_title: f.title.value, p_slug: d.slug,
        p_release_at: f.release.value ? new Date(f.release.value).toISOString() : null,
        p_released_url: f.released.value, p_max_plays: Number(f.plays.value) || 5,
        p_email_subject: f.subject.value, p_email_body: f.body.value, p_artwork_path: artwork, p_audio_path: audio,
      });
      if (!quiet) toast("Saved");
    };
    const trySave = async () => { try { await save(); reload(); } catch (e) { toast(friendly(e), true); } };
    const setStatus = async (s, msg) => {
      try { await save(true); await rpc("drop_set_status", { p_id: id, p_status: s }); toast(msg); reload(); } catch (e) { toast(friendly(e), true); }
    };

    // status actions
    const acts = [];
    if (!ro) {
      if (d.status === "draft") acts.push(h("button", { class: "btn btn--grad", onclick: () => setStatus("live", "Live: QR codes now work") }, "Go live"));
      if (d.status === "live") acts.push(
        h("button", { class: "btn btn--ink", onclick: () => setStatus("released", "Marked as released") }, "Mark as released"),
        h("button", { class: "btn btn--soft", onclick: () => setStatus("draft", "Paused: QR codes are switched off") }, "Pause"));
      if (d.status === "released") acts.push(h("button", { class: "btn btn--soft", onclick: () => setStatus("archived", "Archived") }, "Archive"));
      if (d.status === "archived") acts.push(h("button", { class: "btn btn--soft", onclick: () => setStatus("draft", "Back to draft") }, "Back to draft"));
    }
    const statusText = { draft: "Not public yet. QR codes show “not available” until you go live.", live: "Live. Scanning a QR code collects an email and sends the early-listen link.",
      released: "Released. Early-listen links and QR codes now point to the released single.", archived: "Archived. QR codes show “not available”." }[d.status];

    // uploads
    const fileRow = (label, bucket, current, accept, onDone, hint) => {
      const input = h("input", { id: "up-" + bucket, type: "file", accept, disabled: ro });
      const stat = h("div", { class: "hint" }, current ? "Uploaded ✓" : hint);
      const thumb = bucket === "artwork" && current ? h("img", { src: window.ART_API.artwork(current), alt: "" }) : h("div", { class: "ph" });
      input.addEventListener("change", async () => {
        const file = input.files[0]; if (!file) return;
        stat.textContent = "Uploading…";
        try { const path = await upload(bucket, id, file); onDone(path); await save(true); toast(label + " uploaded"); reload(); }
        catch (e) { stat.textContent = e.status === 413 ? "That file is too big." : "Upload failed. Try again."; }
      });
      return h("div", { class: "field" }, h("label", { for: input.id }, label), h("div", { class: "filebox" }, bucket === "artwork" ? thumb : null, h("div", null, input, stat)));
    };

    // QR codes
    const qrRow = (p) => {
      const url = dropUrl(p.code), canvas = h("canvas", { role: "img", "aria-label": "QR code for " + p.label });
      drawQr(canvas, url, 264);
      const png = () => { const big = document.createElement("canvas"); drawQr(big, url, 1200); big.toBlob((b) => download(b, `art-${d.slug}-${p.label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.png`)); };
      return h("div", { class: "qr" }, canvas, h("div", null,
        h("div", { class: "strong" }, p.label), h("div", { class: "muted" }, nf(p.signups) + (p.signups === 1 ? " signup" : " signups")),
        h("div", { class: "qr__link" }, url),
        h("div", { class: "qr__actions" },
          h("button", { class: "btn btn--ink btn--sm", onclick: png }, "Download for print"),
          h("button", { class: "btn btn--soft btn--sm", onclick: async () => { try { await navigator.clipboard.writeText(url); toast("Link copied"); } catch (_) { toast("Couldn't copy. Select the link above instead.", true); } } }, "Copy link"),
          h("a", { class: "btn btn--soft btn--sm", href: url, target: "_blank", rel: "noopener" }, "Preview"),
          !ro && h("button", { class: "btn btn--danger btn--sm", onclick: () => confirmBox("Delete this QR code?", `“${p.label}” will stop working anywhere it has been printed. Its ${nf(p.signups)} signups stay on the fan list.`, "Delete QR code",
            async () => { try { await rpc("placement_delete", { p_id: p.id }); toast("Deleted"); reload(); } catch (e) { toast(friendly(e), true); } }) }, "Delete"))));
    };
    const newLabel = h("input", { id: "newPlace", type: "text", maxlength: "80", placeholder: "Where will it go? e.g. Wellington poster", "aria-label": "Where the new QR code will go" });
    const addPlace = async () => { try { await rpc("placement_add", { p_drop_id: id, p_label: newLabel.value }); toast("QR code added"); reload(); } catch (e) { toast(friendly(e), true); } };
    newLabel.addEventListener("keydown", (e) => { if (e.key === "Enter") addPlace(); });

    show(
      h("a", { class: "back", href: "#drops" }, "← All drops"),
      head(d.title),
      h("section", { class: "panel" }, h("div", { class: "statusbar" },
        h("div", null, h("span", { class: "tag tag--" + d.status }, d.status), h("p", { class: "muted", style: "margin-top:8px" }, statusText)),
        h("div", { class: "form__actions" }, acts))),
      h("div", { class: "tiles" }, tile(data.signups, "Signups"), tile(data.listeners, "Fans who listened"), tile(data.plays, "Total plays"), tile(data.placements.length, "QR codes")),
      h("section", { class: "panel" }, h("h2", null, "QR codes"),
        h("p", { class: "muted", style: "margin:-6px 0 6px" }, "Make one per place you'll put it, so you can see which poster or show brought people in."),
        data.placements.length ? data.placements.map(qrRow) : h("p", { class: "muted", style: "padding:10px 0" }, "No QR codes yet."),
        !ro && h("div", { class: "addrow" }, newLabel, h("button", { class: "btn btn--ink", onclick: addPlace }, "Add QR code"))),
      h("section", { class: "panel" }, h("h2", null, "The track"),
        fileRow("Unreleased track", "previews", audio, "audio/*", (p) => (audio = p), "MP3 or WAV. Stored privately; fans can only stream it from their personal link."),
        fileRow("Artwork", "artwork", artwork, "image/*", (p) => (artwork = p), "Square image, shown on the signup and listening pages."),
        h("div", { class: "grid2" },
          field("Release date and time", f.release, "Early-listen links stop working at this moment."),
          field("Plays per fan", f.plays, "How many times each fan can play it."))),
      h("section", { class: "panel" }, h("h2", null, "The email fans get"),
        field("Song title", f.title), field("Subject line", f.subject),
        field("Message", f.body, "Their personal listening link and an unsubscribe link are added automatically."),
        field("Released link", f.released, "Where everyone is sent once it's out (Spotify or a smart link). Needed before you mark it released."),
        !ro && h("div", { class: "form__actions" }, h("button", { class: "btn btn--grad", onclick: trySave }, "Save changes"))));
  }

  // ================================================================ EMAIL
  // Nudges the sender to work through the queue now, rather than waiting for its schedule.
  const kickSender = () => call("/functions/v1/send-queued", { headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => null);
  const pct = (n, of) => (of ? Math.round((n / of) * 100) + "%" : "–");
  const kindLabel = { broadcast: "Email", drop_auto: "Automatic · QR drop", drop_release: "Automatic · release" };

  async function emailView() {
    const list = await rpc("campaigns_list");
    const create = async () => { try { location.hash = "#mail/" + (await rpc("campaign_save", { p_id: null, p_subject: "", p_body: "" })); } catch (e) { toast(friendly(e), true); } };
    show(head("Email", me.manager && h("button", { class: "btn btn--ink btn--sm", onclick: create }, "New email")),
      list.length ? h("div", { class: "tablewrap" }, h("table", null,
        h("thead", null, h("tr", null, h("th", null, "Email"), h("th", null, "Status"), h("th", { class: "num" }, "Sent to"), h("th", { class: "num" }, "Opened"), h("th", { class: "num" }, "Clicked"), h("th", { class: "num" }, "Failed"))),
        h("tbody", null, list.map((c) => {
          const open = c.kind === "broadcast";
          return h("tr", { class: open ? "click" : "", tabindex: open ? "0" : null,
            onclick: open ? () => (location.hash = "#mail/" + c.id) : null,
            onkeydown: open ? (e) => { if (e.key === "Enter") location.hash = "#mail/" + c.id; } : null },
            h("td", null, h("div", { class: "strong" }, c.subject || "(no subject yet)"),
              h("div", { class: "muted" }, kindLabel[c.kind] + (c.drop_title ? " · " + c.drop_title : "") + " · " + fmtDate(c.sent_at || c.created_at))),
            h("td", null, h("span", { class: "tag tag--" + (c.status === "sent" ? "released" : c.status === "sending" ? "live" : "draft") }, c.kind === "broadcast" ? c.status : "on")),
            h("td", { class: "num" }, nf(c.sent)), h("td", { class: "num" }, pct(c.opened, c.sent)), h("td", { class: "num" }, pct(c.clicked, c.sent)), h("td", { class: "num" }, nf(c.failed)));
        }))))
        : h("div", { class: "panel empty" }, "No emails yet. Write one to tell the list about new music or a show."),
      h("p", { class: "hint", style: "margin-top:14px" }, "Opened and clicked numbers come from the email service once it's connected. Opens are an estimate: some mail apps hide them."));
  }

  async function mailView(id) {
    const [c, drops] = await Promise.all([rpc("campaign_get", { p_id: id }), rpc("drops_list")]);
    if (!c) { show(h("a", { class: "back", href: "#email" }, "← All emails"), h("div", { class: "panel" }, "That email no longer exists.")); return; }
    const draft = c.status === "draft", ro = !me.manager || !draft;
    const seg = c.segment || {};

    if (!draft) {
      show(h("a", { class: "back", href: "#email" }, "← All emails"), head(c.subject),
        h("div", { class: "tiles" }, tile(c.recipients, "Fans it went to"), tile(c.sent, "Sent"), tile(c.opened, "Opened"), tile(c.clicked, "Clicked")),
        h("section", { class: "panel" }, h("h2", null, c.status === "sending" ? "Sending now…" : "Sent " + fmtDate(c.sent_at)),
          c.failed ? h("p", { class: "muted", style: "margin-bottom:14px" }, nf(c.failed) + " could not be delivered (bounced, or unsubscribed just before sending).") : null,
          h("div", { class: "preview" }, previewBody(c.body, "Mele"))));
      if (c.status === "sending") setTimeout(() => { if (location.hash === "#mail/" + id) mailView(id).catch(() => null); }, 2500);
      return;
    }

    const subject = h("input", { id: "mSubject", type: "text", value: c.subject, maxlength: "200", disabled: ro, placeholder: "New single out Thursday" });
    const body = h("textarea", { id: "mBody", maxlength: "20000", disabled: ro, style: "min-height:220px", placeholder: "Kia ora {{first_name}},\n\nWe've got something new for you…" });
    body.value = c.body;
    const who = h("select", { id: "mWho", disabled: ro },
      h("option", { value: "all" }, "Everyone on the list"), h("option", { value: "city" }, "Fans in a town or city"), h("option", { value: "drop" }, "Fans who scanned a QR drop"));
    who.value = seg.drop_id ? "drop" : seg.city ? "city" : "all";
    const city = h("input", { id: "mCity", type: "text", value: seg.city || "", maxlength: "80", placeholder: "e.g. Wellington", disabled: ro, "aria-label": "Town or city" });
    const drop = h("select", { id: "mDrop", disabled: ro, "aria-label": "Which drop" }, drops.map((d) => h("option", { value: d.id }, d.title)));
    if (seg.drop_id) drop.value = seg.drop_id;
    const count = h("p", { class: "strong", role: "status", style: "margin-top:12px" });
    const preview = h("div", { class: "preview" });
    let audience = 0;

    const segment = () => who.value === "city" ? { city: city.value } : who.value === "drop" ? { drop_id: drop.value } : {};
    const refresh = async () => {
      city.classList.toggle("hide", who.value !== "city"); drop.classList.toggle("hide", who.value !== "drop");
      preview.textContent = ""; preview.append(h("div", { class: "preview__subject" }, subject.value || "(no subject yet)"), previewBody(body.value, "Mele"));
      try { audience = await rpc("segment_count", { p_segment: segment() }); count.textContent = audience === 1 ? "This will go to 1 fan." : `This will go to ${nf(audience)} fans.`; }
      catch (_) { count.textContent = ""; }
    };
    let t; const soon = () => { clearTimeout(t); t = setTimeout(refresh, 250); };
    [subject, body, city].forEach((el) => el.addEventListener("input", soon));
    [who, drop].forEach((el) => el.addEventListener("change", refresh));

    const save = () => rpc("campaign_save", { p_id: id, p_subject: subject.value, p_body: body.value, p_segment: segment() });
    const doSave = async () => { try { await save(); toast("Draft saved"); } catch (e) { toast(friendly(e), true); } };
    const doTest = async () => {
      if (needsContent()) return;
      try { await save(); const to = await rpc("campaign_test", { p_id: id }); await kickSender(); toast("Test sent to " + to); }
      catch (e) { toast(friendly(e), true); }
    };
    const needsContent = () => { if (subject.value.trim() && body.value.trim()) return false; toast("Add a subject and a message first.", true); return true; };
    const doSend = async () => {
      if (needsContent()) return;
      try { await save(); await refresh(); } catch (e) { toast(friendly(e), true); return; }
      if (!audience) { toast("Nobody on the list matches that audience.", true); return; }
      openDialog(h("h2", null, `Send to ${nf(audience)} ${audience === 1 ? "fan" : "fans"}?`),
        h("p", { class: "muted" }, `“${subject.value}” will be emailed straight away. This can't be undone or edited afterwards.`),
        h("div", { class: "form__actions", style: "margin-top:20px" },
          h("button", { class: "btn btn--grad", type: "button", onclick: async (e) => {
            e.target.disabled = true;
            try { const n = await rpc("campaign_send", { p_id: id }); dlg.close(); kickSender(); toast(`Sending to ${nf(n)} ${n === 1 ? "fan" : "fans"}`); mailView(id); }
            catch (err) { dlg.close(); toast(friendly(err), true); }
          } }, "Send now"),
          h("button", { class: "btn btn--soft", type: "button", onclick: () => dlg.close() }, "Not yet")));
    };
    const doDelete = () => confirmBox("Delete this draft?", "It hasn't been sent to anyone.", "Delete draft",
      async () => { try { await rpc("campaign_delete", { p_id: id }); toast("Draft deleted"); location.hash = "#email"; } catch (e) { toast(friendly(e), true); } });

    show(h("a", { class: "back", href: "#email" }, "← All emails"), head(c.subject || "New email"),
      h("div", { class: "compose" },
        h("div", null,
          h("section", { class: "panel" }, h("h2", null, "Message"),
            field("Subject line", subject),
            field("Message", body, "Write it like a normal email. {{first_name}} becomes each fan's name. The A.R.T details and an unsubscribe link are added at the bottom automatically.")),
          h("section", { class: "panel" }, h("h2", null, "Who gets it"),
            h("div", { class: "stack" }, who, city, drop), count,
            h("p", { class: "hint" }, "Only subscribed fans are ever emailed."))),
        h("div", null, h("section", { class: "panel" }, h("h2", null, "Preview"), preview,
          h("p", { class: "hint" }, "Shown as a fan called Mele would see it.")))),
      !ro && h("div", { class: "sendbar" },
        h("button", { class: "btn btn--grad", onclick: doSend }, "Send…"),
        h("button", { class: "btn btn--soft", onclick: doTest }, "Send a test to me"),
        h("button", { class: "btn btn--soft", onclick: doSave }, "Save draft"),
        h("button", { class: "btn btn--danger btn--sm", style: "margin-left:auto", onclick: doDelete }, "Delete draft")));
    await refresh();
  }

  function previewBody(text, name) {
    const merged = String(text || "").replace(/\{\{\s*first_name\s*\}\}/gi, name);
    const wrap = h("div", { class: "preview__body" });
    (merged.trim() ? merged.trim().split(/\n{2,}/) : ["(your message will appear here)"]).forEach((p) => {
      const el = h("p"); p.split("\n").forEach((line, i) => { if (i) el.append(h("br")); el.append(line); }); wrap.append(el);
    });
    wrap.append(h("p", { class: "preview__foot" }, "A.R.T · IKON Music, Wellington, Aotearoa New Zealand · Unsubscribe"));
    return wrap;
  }

  // ================================================================ TEAM
  async function teamView() {
    const d = await rpc("team_list");
    const person = (m, sub, extra) => h("div", { class: "row" },
      h("div", { class: "row__main" }, h("div", { class: "strong" }, m.display_name || m.email), h("div", { class: "muted" }, sub)),
      h("div", { class: "row__side" }, h("span", { class: "tag" + (m.role === "manager" ? " tag--manager" : "") }, m.role), extra));
    const email = h("input", { id: "invEmail", type: "email", required: true }), name = h("input", { id: "invName", type: "text", maxlength: "80" });
    const role = h("select", { id: "invRole" }, h("option", { value: "artist" }, "Artist (can view)"), h("option", { value: "manager" }, "Manager (can change everything)"));
    const invite = async () => {
      try { await rpc("invite_add", { p_email: email.value, p_name: name.value, p_role: role.value }); toast("Invited. Tell them to log in here with that email."); teamView(); }
      catch (e) { toast(friendly(e), true); }
    };
    show(head("Team"),
      h("section", { class: "panel" }, h("h2", null, "Who has access"), d.members.map((m) => person(m, m.display_name ? m.email : ""))),
      me.manager && h("section", { class: "panel" }, h("h2", null, "Invites"),
        h("p", { class: "muted", style: "margin:-6px 0 8px" }, "Invited people log in with their email. Nobody else can get in."),
        d.invites.length ? d.invites.map((i) => person(i, (i.display_name ? i.email + " · " : "") + "hasn't logged in yet",
          h("button", { class: "btn btn--soft btn--sm", "aria-label": "Cancel invite for " + i.email,
            onclick: async () => { try { await rpc("invite_cancel", { p_email: i.email }); toast("Invite cancelled"); teamView(); } catch (e) { toast(friendly(e), true); } } }, "Cancel")))
          : h("p", { class: "muted" }, "No invites waiting."),
        h("div", { class: "grid2", style: "margin-top:18px" }, field("Email", email), field("Name", name)),
        field("Role", role),
        h("div", { class: "form__actions" }, h("button", { class: "btn btn--ink", onclick: invite }, "Send invite"))));
  }
})();
