# A.R.T Site Editor — backend deploy guide

This is the small Cloudflare Worker that powers the band's editor login and
commits their changes to the site. Do this once. ~10–15 minutes.

## 1. Create a GitHub token (scoped to just this repo)

1. Go to **github.com/settings/personal-access-tokens** → **Fine-grained tokens** → **Generate new token**.
2. **Token name:** `A.R.T site editor`
3. **Resource owner:** `lee-synca`
4. **Expiration:** 1 year (set a reminder to renew).
5. **Repository access:** *Only select repositories* → **website-mockups**.
6. **Permissions:** expand **Repository permissions** → **Contents** → **Read and write**. (Leave everything else as "No access".)
7. **Generate token** → copy it (starts with `github_pat_…`). You'll paste it in step 3.

That token can only read/write files in this one repo — nothing else.

## 2. Create the Worker

**Easiest (dashboard):**
1. Cloudflare dashboard → **Workers & Pages** → **Create** → **Create Worker**.
2. Name it **`art-site-editor`** → **Deploy** (it deploys a placeholder).
3. **Edit code** → delete the placeholder → paste the entire contents of **`worker/worker.js`** → **Deploy**.

**Or CLI:** from `art-editor/worker/`, run `npx wrangler deploy`.

## 3. Add the settings & secrets

In the Worker → **Settings** → **Variables and Secrets**:

**Plain variables (Text):**
| Name | Value |
|------|-------|
| `GH_OWNER` | `lee-synca` |
| `GH_REPO` | `website-mockups` |
| `GH_BRANCH` | `main` |
| `SITE_DIR` | `art` |
| `ALLOWED_ORIGIN` | `https://mockups.getsynca.com.au` |

**Secrets (Encrypt / “Secret” type):**
| Name | Value |
|------|-------|
| `GH_TOKEN` | the token from step 1 |
| `EDITOR_PASSWORD` | the shared password the band will type |
| `SESSION_SECRET` | any long random string (e.g. from a password generator, 30+ chars) |

Save/Deploy.

## 4. Send me the Worker URL

It looks like **`https://art-site-editor.<your-subdomain>.workers.dev`**
(shown at the top of the Worker page). Send it to me and I'll:
- test the login + save endpoints directly to confirm the backend works, and
- wire the editor app to it.

## Later: moving to the A.R.T repo / new domain

Only the plain variables change — update `GH_OWNER`, `GH_REPO`, `GH_BRANCH`,
`SITE_DIR`, `ALLOWED_ORIGIN` in the Worker settings. No code changes, no
re-deploy of the app.

## Letting the Control Centre use this Worker

The Control Centre's Website tab saves events and news through this same Worker, so
there is only one place that holds the GitHub key. To switch that on:

1. Worker → **Edit code** → replace everything with the current **`worker/worker.js`** → **Deploy**.
2. Worker → **Settings** → **Variables and Secrets** → add two plain **Text** variables:

| Name | Value |
|------|-------|
| `SUPABASE_URL` | the Control Centre's Supabase project URL, e.g. `https://xxxx.supabase.co` |
| `SUPABASE_KEY` | that project's **publishable** key (not the secret/service key) |

3. Open `https://<worker-url>/api/version`. It should show `"centreLogin": true`.

The shared editor password keeps working alongside. Once everyone uses the Control
Centre, remove it by deleting the `EDITOR_PASSWORD` secret: password logins then fail
and only Control Centre managers can save.

## Taking news links and shows by email

The team can email content to the site instead of logging in to the editor:

- **An article link** becomes a News card and is published straight away.
- **A show** (poster attached, details typed in the email) becomes a draft. The sender
  gets a reply with the details it read and an approve link. Nothing is added until
  they tap it. Approve links last 14 days.

Only addresses on the allowed list are listened to. Mail from anyone else is bounced.
If Cloudflare can't confirm a message really came from the sender's address, news is
held for approval too instead of being published.

How it is wired (set up 4 Dec 2026):

- `artmusic.co.nz` is in the **Ikon Music** Cloudflare account. The site-editor Worker
  is in a different account, and Cloudflare only routes a domain's mail to a Worker in
  the same account. So a small relay Worker, **`art-inbox-relay`** (`art-editor/relay/`),
  sits in the Ikon Music account. It hands each message to `/api/inbox` on the
  site-editor Worker and then bounces or replies as it is told.
- Email Routing is on for `artmusic.co.nz`, with one rule: `news@artmusic.co.nz` →
  Worker `art-inbox-relay`. Everything else to the domain is dropped.
- Secrets: `INBOX_SENDERS` (allowed addresses, comma-separated) and `INBOX_RELAY_KEY`
  on the site-editor Worker; the same `INBOX_RELAY_KEY` on the relay.

To change who can send content in:

- **From the Control Centre** (managers): Website → **By email** → add or remove an
  address. This needs the `INBOX` key-value store bound to the site-editor Worker
  (see the commented block in `worker/wrangler.toml`) and the Control Centre login
  switched on (see "Letting the Control Centre use this Worker" above). Once a manager
  saves a change there, that list is the one used.
- **Until then:** site-editor Worker → **Settings** → **Variables and Secrets** → edit
  the `INBOX_SENDERS` secret.

To redeploy: `npx wrangler deploy --keep-vars` from `art-editor/worker/`, and
`npx wrangler deploy` from `art-editor/relay/` (signed in to the Ikon Music account).

Check: `https://<worker-url>/api/version` shows `"inbox": true` and `"inboxRelay": true`.

Tips for senders:

- News: just paste the article link. Up to three links per email.
- Shows: attach the poster (JPG or PNG) and type the name, date, venue and ticket link.
  Starting the subject with `Event:` or `News:` forces which one it is.

To turn it off, delete the `news@` routing rule in the Ikon Music account (or the `INBOX_SENDERS` secret).
