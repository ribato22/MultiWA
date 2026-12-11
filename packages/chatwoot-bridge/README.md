# MultiWA ↔ Chatwoot Bridge

Bridges WhatsApp messages between **MultiWA Gateway** and **Chatwoot**.

## Features

- 📥 **Incoming**: WhatsApp messages → Chatwoot conversations
- 📤 **Outgoing**: Agent replies in Chatwoot → WhatsApp via MultiWA
- 👤 Auto-creates contacts and conversations in Chatwoot
- 🔒 Acts only on webhooks that MultiWA and Chatwoot signed in the last 5 minutes. A private note, or a reply in another inbox, never goes to WhatsApp.

## Setup

### 1. Environment Variables

```bash
# MultiWA
MULTIWA_URL=http://localhost:3333/api/v1
MULTIWA_API_KEY=your-api-key            # with messages:write
MULTIWA_PROFILE_ID=your-profile-id
MULTIWA_WEBHOOK_SECRET=                 # the MultiWA webhook's secret (step 2)

# Chatwoot
CHATWOOT_URL=http://localhost:3000
CHATWOOT_ACCESS_TOKEN=your-chatwoot-token
CHATWOOT_ACCOUNT_ID=1
CHATWOOT_INBOX_ID=1
CHATWOOT_WEBHOOK_SECRET=                # the Chatwoot webhook's secret (step 2)

# Bridge
BRIDGE_PORT=3100
```

The bridge does not start without both webhook secrets. Without them, anyone who reaches it could send WhatsApp messages from your number.

### 2. Configure Webhooks

**MultiWA**: add a webhook for the profile, with the URL `http://bridge-host:3100/webhook/multiwa` and the event `message.received` (dashboard **Webhooks**, or `POST /api/v1/webhooks`). MultiWA generates its secret: put the webhook's `secret` (in the create response, or from `GET /api/v1/webhooks/:id`) in `MULTIWA_WEBHOOK_SECRET`.

**Chatwoot**: in **Settings → Integrations → Webhooks**, add the URL `http://bridge-host:3100/webhook/chatwoot` with the event **Message created**, and put the secret Chatwoot shows for it in `CHATWOOT_WEBHOOK_SECRET`. This needs a Chatwoot version that signs its webhooks (`X-Chatwoot-Signature`).

### 3. Run

```bash
pnpm install
pnpm dev
```

`pnpm test` runs the bridge's tests.

## Architecture

```text
WhatsApp User → MultiWA API → Bridge → Chatwoot (Agent sees message)
WhatsApp User ← MultiWA API ← Bridge ← Chatwoot (Agent replies)
```
