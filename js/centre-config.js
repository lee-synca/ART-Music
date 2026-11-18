/* A.R.T — connection to the fan list backend (Supabase).
   Both values are safe to publish: the key is the public ("publishable") one and the
   database only lets the public through a handful of locked-down functions.
   Leave them blank until the project exists: every page falls back gracefully. */
window.ART_CENTRE = {
  url: "",   // Supabase project URL, e.g. https://xxxx.supabase.co
  key: "",   // Supabase publishable key
  // The website editor's backend (Cloudflare Worker): saves events and news to the site.
  editor: "https://art-site-editor.flat-union-a317.workers.dev",
};

// Local development: talk to the stand-in backend (ControlCentre/dev/server.mjs).
if (location.hostname === "localhost" || location.hostname === "127.0.0.1") {
  window.ART_CENTRE = { url: "http://localhost:8792", key: "dev", editor: "http://localhost:8792" };
}

/* Tiny client for the public pages (no library needed). */
window.ART_API = (function () {
  var c = window.ART_CENTRE;
  var ready = !!(c.url && c.key);
  function post(path, body) {
    return fetch(c.url + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: c.key, Authorization: "Bearer " + c.key },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      if (r.status === 204) return null;
      return r.json().catch(function () { return null; }).then(function (j) {
        if (!r.ok) { var e = new Error((j && (j.message || j.error)) || "Something went wrong."); e.status = r.status; e.code = j && j.code; throw e; }
        return j;
      });
    });
  }
  return {
    ready: ready,
    rpc: function (name, args) { return post("/rest/v1/rpc/" + name, args); },
    fn: function (name, body) { return post("/functions/v1/" + name, body); },
    // artwork lives in a public storage bucket; full URLs pass straight through
    artwork: function (path) {
      if (!path) return "";
      return /^https?:\/\//.test(path) ? path : c.url + "/storage/v1/object/public/artwork/" + path;
    },
    // Only show the visitor messages we wrote ourselves (validation errors).
    friendly: function (e, fallback) { return e && e.code === "22023" && e.message ? e.message : fallback; },
  };
})();
