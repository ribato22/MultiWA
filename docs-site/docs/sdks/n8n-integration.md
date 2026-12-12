---
sidebar_position: 4
title: "n8n Integration"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/15-n8n-integration.md
---

# n8n Integration

Use MultiWA with n8n for powerful workflow automation.

---

## Installation

### n8n Community Nodes

```bash
npm install n8n-nodes-multiwa
```

Or install via n8n UI:
1. Go to **Settings** → **Community Nodes**
2. Click **Install a community node**
3. Enter `n8n-nodes-multiwa`
4. Click **Install**

---

## Setup Credentials

1. In n8n, go to **Credentials** → **Add Credential**
2. Search for **MultiWA API**
3. Enter:
   - **API URL**: the API's base URL, which ends with `/api/v1`, such as `http://localhost:3333/api/v1`
   - **API Key**: a MultiWA API key, from the dashboard's **API Keys** page. Sending needs `messages:write`. The trigger needs `webhooks:read` and `webhooks:write`, and the key's user must be an owner or an admin. A key with no scope list may do everything its user may
   - **Default Profile ID** (optional): the trigger's profile when the trigger names none

---

## Available Nodes

### MultiWA Node

Send WhatsApp messages with 7 operations:

| Operation | Description |
|-----------|-------------|
| Send Text | Send a text message |
| Send Image | Send an image with caption |
| Send Video | Send a video with caption |
| Send Document | Send a document/file |
| Send Location | Send a location pin |
| Send Contact | Send a contact card |
| Send Poll | Send a poll with options |

### MultiWA Trigger

Starts a workflow on an event of one profile, as [09 - Webhook Events](<../api/webhook-events.md>) lists them:

| Event | Description |
|-------|-------------|
| Message Received | Incoming message |
| Message Sent | Outgoing message confirmation |
| Message Delivered | Delivery confirmation |
| Message Read | Read receipt |
| Message Failed | A message could not be sent |
| QR Code Generated, Connected, Disconnected | The profile's connection: `connection.qr`, `connection.ready`, `connection.disconnected` |
| Call Received, Answered, Rejected, Ended, Updated | The calls' events, `call.*` |
| Call Recording Ready, Call Recording Deleted | `call.recording.ready`, `call.recording.deleted` |
| All Events | Every event above |

When the workflow is activated, the trigger registers its own webhook in MultiWA (`POST /webhooks`) for that profile and event, and deletes it when the workflow is deactivated. A webhook for the trigger's URL made before, by hand, is reused, not added twice. The trigger runs the workflow only for an event signed with that webhook's secret (`X-MultiWA-Signature`, see [HMAC Verification](<../api/webhook-events.md#hmac-verification>)) in the last 5 minutes. An unsigned, wrongly signed or older request gets `401`. MultiWA must reach n8n at the trigger's webhook URL.

---

## Example Workflows

### Auto-Reply Bot

1. **Trigger**: MultiWA Trigger (Message Received)
2. **IF**: Check if message contains "help"
3. **MultiWA Node**: Send Text reply

```
[MultiWA Trigger] → [IF] → [MultiWA Send Text]
```

### AI Customer Support

1. **Trigger**: MultiWA Trigger (Message Received)
2. **OpenAI Node**: Generate response
3. **MultiWA Node**: Send Text reply

```
[MultiWA Trigger] → [OpenAI] → [MultiWA Send Text]
```

### Order Notification

1. **Webhook**: Receive order from e-commerce
2. **MultiWA Node**: Send order confirmation
3. **MultiWA Node**: Send invoice PDF

```
[Webhook] → [MultiWA Text] → [MultiWA Document]
```

### Lead Capture

1. **Trigger**: MultiWA Trigger (Message Received)
2. **Google Sheets**: Add contact
3. **MultiWA Node**: Send welcome message

```
[MultiWA Trigger] → [Google Sheets] → [MultiWA Send Text]
```

---

## Node Configuration

### Send Text

| Parameter | Description |
|-----------|-------------|
| Profile ID | WhatsApp profile to use |
| To | Recipient phone number |
| Text | Message content |

### Send Image

| Parameter | Description |
|-----------|-------------|
| Profile ID | WhatsApp profile |
| To | Recipient |
| Image URL | Direct link to image |
| Caption | Optional caption |

### Trigger

| Parameter | Description |
|-----------|-------------|
| Event | Event type to listen for |
| Profile ID | The profile whose events start the workflow. Empty: the credential's Default Profile ID |

---

## Tips

1. **Use expressions** for dynamic content: `{{ $json.customer_name }}`
2. **Error handling**: Add Error Trigger for failed messages
3. **Rate limiting**: Add Wait node between bulk sends
4. **Logging**: Use n8n's execution history

---

[← PHP SDK](<php-sdk.md>) · [Documentation Index](<../intro.md>) · [Docker Deployment →](<../operations/deployment-docker.md>)
