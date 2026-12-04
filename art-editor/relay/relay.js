/* ============================================================
   A.R.T website inbox: relay (Cloudflare Email Worker)
   ------------------------------------------------------------
   Lives in the Cloudflare account that holds artmusic.co.nz, because
   Cloudflare only routes a domain's mail to a Worker in the same account.
   It does no thinking of its own: it hands each message to the site-editor
   Worker (/api/inbox), which decides, then it bounces or replies as told.

   Config:  Variable INBOX_URL       = https://<site-editor-worker>/api/inbox
            Secret   INBOX_RELAY_KEY = same value as on the site-editor Worker
   ============================================================ */
import { EmailMessage } from "cloudflare:email";

export default {
  async email(message, env) {
    let out;
    try {
      const r = await fetch(env.INBOX_URL, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + env.INBOX_RELAY_KEY,
          "Content-Type": "message/rfc822",
          "X-Mail-From": message.from,
          "X-Mail-To": message.to,
          "X-Mail-Auto-Submitted": message.headers.get("auto-submitted") || "",
          "X-Mail-List-Id": message.headers.get("list-id") || "",
          "X-Mail-Auth": (message.headers.get("authentication-results") || "").slice(0, 2000),
        },
        body: await new Response(message.raw).arrayBuffer(),
      });
      if (!r.ok) throw new Error("site editor answered " + r.status);
      out = await r.json();
    } catch (e) {
      console.log("relay: failed:", String((e && e.message) || e));
      message.setReject("The A.R.T website inbox is unavailable right now. Please try again shortly.");
      return;
    }
    if (out.reject) { message.setReject(out.reject); return; }
    if (out.reply) {
      try { await message.reply(new EmailMessage(message.to, message.from, out.reply)); }
      catch (e) { console.log("relay: reply not sent:", String((e && e.message) || e)); }
    }
  },
};
