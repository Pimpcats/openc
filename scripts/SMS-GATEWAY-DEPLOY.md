# SMS Gateway — Deployment Handoff

**Service:** `scripts/sms-gateway.js` — port `19600`, behind Caddy `/sms/*`.
**What it does:** Clients text a phone number; Telnyx webhooks the gateway; the
gateway calls the Claude API directly (same SOUL.md brain, NOT through OpenClaw)
and replies over SMS. MMS photo + product details → drafts a Shopify product,
confirms over SMS, then publishes live and tags it `faire`.

> This Claude session runs in a sandbox with **no SSH access** to the VPS, so the
> code was built and pushed to git. A Claude (or operator) **with SSH access**
> performs the steps below on the server. All commands run **on the client's
> server** unless noted. Test server SSH: `root@31.97.215.160 -p 2847`.

---

## 0. Prereqs to confirm on the server first

```bash
node --version                      # v18+ (uses only Node built-ins, no npm install)
ls /root/.openclaw/workspace/SOUL.md   # system prompt source must exist
pgrep -af caddy                     # Caddy is the reverse proxy
cat /root/shopify-proxy.js 2>/dev/null | head -40   # review existing proxy conventions
```

The gateway has **zero npm dependencies** — pure Node built-ins. No `npm install`.

## 1. Get the code onto the server

```bash
cd /root
# First time:
git clone https://github.com/pimpcats/openc.git pocketexec-platform-sms
# (or, if /root/pocketexec-platform already tracks this remote:)
cd /root/pocketexec-platform && git fetch origin && git checkout claude/new-session-96a0nf && git pull
```

Final path used by the startup script: `/root/pocketexec-platform/scripts/sms-gateway.js`.
If you cloned to a different dir, update the path in `start-sms-gateway.sh`.

## 2. Create the env file (secrets — never committed)

```bash
cp /root/pocketexec-platform/scripts/sms-gateway.env.example /root/.sms-gateway.env
nano /root/.sms-gateway.env        # fill in real values (see table below)
chmod 600 /root/.sms-gateway.env
```

| Var | Value |
|-----|-------|
| `TELNYX_API_KEY` | API V2 key from the Telnyx portal (Auth → API Keys) |
| `TELNYX_PHONE_NUMBER` | the client's Telnyx number, `+1XXXXXXXXXX` |
| `TELNYX_MESSAGING_PROFILE_ID` | the messaging profile the number belongs to (UUID) |
| `TELNYX_PUBLIC_KEY` | Ed25519 public key (base64) for webhook signature verification |
| `TELNYX_VALIDATE_SIGNATURE` | `false` until the public key is set, then `true` |
| `PUBLIC_BASE_URL` | `https://<client-domain>/sms` |
| `ANTHROPIC_API_KEY` | platform key |
| `CLAUDE_MODEL` | `claude-sonnet-4-6` |
| `SOUL_PATH` | `/root/.openclaw/workspace/SOUL.md` |
| `MONITOR_BOT_TOKEN` / `VATCHE_CHAT_ID` | already in the example |
| `SHOPIFY_STORE` / `SHOPIFY_ADMIN_TOKEN` | client's own Shopify Admin API creds (leave blank to disable listing) |
| `SHOPIFY_API_VERSION` | `2024-10` (see API-version note at bottom) |

## 3. Allowlist

```bash
echo '[]' > /root/.sms-allowlist.json     # start closed; or omit file for open mode
chmod +x /root/pocketexec-platform/scripts/add-sms-user.sh
/root/pocketexec-platform/scripts/add-sms-user.sh +1XXXXXXXXXX   # add the client's cell
```
- File present + number absent → auto-reply "access is being set up" + Telegram ping to Vatche, **no Claude call** (zero cost for unknown senders).
- File missing/empty → open mode (everyone allowed).

## 4. Caddy route

Add inside the client's domain block in `/root/Caddyfile`, **before** the catch-all:
```
handle_path /sms/* {
    reverse_proxy 127.0.0.1:19600
}
```
Caddy has `admin off`, so reload won't work — full restart:
```bash
kill $(pgrep caddy)
/root/caddy start --config /root/Caddyfile
```

## 5. Start it

```bash
chmod +x /root/pocketexec-platform/scripts/start-sms-gateway.sh
# Edit the script's path if you cloned somewhere other than /root/pocketexec-platform
/root/pocketexec-platform/scripts/start-sms-gateway.sh
curl http://127.0.0.1:19600/health      # {"ok":true,"service":"sms-gateway","port":19600}
```

Auto-restart guard (add to watchdog or crontab):
```
*/5 * * * * pgrep -f "sms-gateway.js" > /dev/null || /root/pocketexec-platform/scripts/start-sms-gateway.sh
```

## 6. Telnyx portal — wire the messaging profile

Telnyx delivers **both** inbound messages and delivery receipts to a single
webhook URL on the **messaging profile** (no separate status URL like Twilio).

- Messaging profile → **Inbound settings → Webhook URL:** `https://<client-domain>/sms/sms`
- Webhook API version: **API v2** (JSON `data.payload` format — what the gateway parses).
- (Optional, recommended) **Failover URL:** leave blank or a second host.
- Assign the client's phone number to this messaging profile.
- Copy the account **public key** (Telnyx portal) into `TELNYX_PUBLIC_KEY`, then
  set `TELNYX_VALIDATE_SIGNATURE=true` and restart the gateway.

(Caddy's `handle_path` strips `/sms`, so the gateway sees `/sms`, `/status`,
`/health`. The gateway routes inbound vs. delivery-receipt by `event_type`, so
the single profile webhook URL is all that's needed.)

## 7. Test checklist

```bash
curl http://127.0.0.1:19600/health
curl https://<client-domain>/sms/health
```
1. Health endpoints OK (local + via Caddy).
2. Non-allowlisted number → "access is being set up" + Vatche Telegram ping.
3. Allowlisted number → conversational reply over SMS.
4. Send two messages → history persists (`ls /root/.sms-history`).
5. Long answer → splits into `(1/N)` parts.
6. MMS photo → passed to vision (reply references the image).
7. Photo + "List this on Shopify, wholesale $45, sizes S-XL, 100% cotton, made in USA"
   → draft confirmation SMS → reply `YES` → product created live, tagged `faire`.
8. Force a send failure (e.g. invalid number) → delivery-failure Telegram ping.

---

## How the product-listing flow behaves (Component 2)

- Triggers when an inbound MMS has a **photo + listing intent** (keywords: list/
  create/add + product/shopify/item, or "wholesale", or "new product").
- **Regulated fields** (fiber content, country of origin) are taken **verbatim
  from the typed text only** — never inferred from the photo (FTC liability).
  Marketing copy + colors come from the photo.
- Validation: fiber % must sum to 100; origin must be a real country; price +
  sizes required. Missing → it asks. Low-confidence label-only read → re-shoot gate.
- `AWAITING_CONFIRM`: `YES` publishes; `CANCEL`/`STOP` scraps; anything else is
  treated as a correction and re-drafts.
- Publish: `stagedUploadsCreate` → upload image → `productCreate` (DRAFT, with
  Color+Size options + media) → `productVariantsBulkCreate` (full matrix, SKU
  `STYLE-COLOR-SIZE`, wholesale price on every variant) → `productUpdate` to
  ACTIVE → `publishablePublish` to Online Store. `faire` tag added automatically.
- State + history are per phone number under `HISTORY_DIR` (`.sms-history/` and
  `.sms-history/state/`). These stay on the server and are gitignored.

## Shopify API-version note (IMPORTANT before bumping)

Mutations are written for **Admin API `2024-10`** (the pinned default). If you set
`SHOPIFY_API_VERSION=2025-01` or later, two calls renamed their argument:
- `productCreate(input: ProductInput!)` → `productCreate(product: ProductCreateInput!)`
- `productUpdate(input: ProductInput!)` → `productUpdate(product: ProductUpdateInput!)`

Everything else (`stagedUploadsCreate`, `productVariantsBulkCreate` with
`strategy: REMOVE_STANDALONE_VARIANT`, `publishablePublish`) is unchanged.
Verify field names at shopify.dev for the version you pin before first use on a
new client.

## Faire reminder

The bot's only Faire job is to produce a Faire-eligible product (image + SKU per
variant + wholesale price per variant + ≤3 options) tagged `faire`. Reaching
Faire requires the brand to have the **"Faire: Sell Wholesale" Shopify sales
channel** installed and connected, and select `faire`-tagged products to publish.
Realistic promise: *live on Shopify, queued to Faire* — not instantly live on Faire.
