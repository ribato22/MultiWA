---
sidebar_position: 3
title: "Automation"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/12-automation.md
---

# Automation

## Overview

All paths use the global `/api/v1` prefix (Docker default base URL: `http://localhost:3333/api/v1`). Endpoints below are source-verified from `apps/api/src/modules/autoreply/autoreply.controller.ts` and `apps/api/src/modules/automation/automation.controller.ts`.

MultiWA provides three layers of automation:

- **Auto-Reply** — keyword rules, a reply webhook and an AI hook, with one answer per incoming message.
- **Visual Flow Builder** — drag-and-drop multi-step workflows on top of the same engine.
- **Scheduled Messages** — time-based sending via the messages module.

---

## Auto-Reply

The auto-reply controller is mounted at `/autoreply`. Rules live directly under that prefix — there is no `/rules` segment.

### One Answer per Message

A message gets one answer at most, tried in this order:

1. **Automation rules**, keyword auto-replies included, by priority.
2. **The reply webhook**, for a message no rule answered.
3. **The AI hook**, for a message neither answered.

The first reply sent ends it. A step that fails, or has no reply, leaves the message to the next one. The reply webhook and the AI hook never answer in a group, nor in a chat that has an assignee: there a person answers. A profile at its daily message limit runs none of them.

### Keyword Rules

```bash
POST /api/v1/autoreply
{
  "profileId": "profile-123",
  "keywords": ["price", "harga"],
  "matchMode": "contains",
  "response": "Hi {{name}}! Our prices:\n1. Basic: $10\n2. Pro: $25",
  "privateOnly": true,
  "cooldownSecs": 60
}
```

| Field | Required | Description |
|-------|----------|-------------|
| `keywords` | ✅ | Words that trigger the reply |
| `response` | ✅ | The reply. `{{name}}`, `{{phone}}`, `{{message}}`, `{{time}}` and `{{date}}` are filled in |
| `matchMode` | ❌ | `contains` (default), `exact` or `startsWith`. Case is ignored |
| `privateOnly` | ❌ | Answer in private chats only, not in groups |
| `cooldownSecs` | ❌ | Seconds before the rule answers the same contact again. Default `60` |
| `isActive` | ❌ | Default `true` |

A keyword rule is stored as an automation rule named `Autoreply: <its first keywords>…`, so `GET /automation` lists it too. For an AI answer to some keywords only, use a flow with an AI Reply action ([Visual Flow Builder](#visual-flow-builder)).

```bash
GET    /api/v1/autoreply?profileId=profile-123   # list
GET    /api/v1/autoreply/:id
PUT    /api/v1/autoreply/:id                     # the same fields, each optional
DELETE /api/v1/autoreply/:id
PUT    /api/v1/autoreply/:id/toggle              # on or off
```

### Reply Webhook

```bash
POST /api/v1/autoreply/webhook-reply
{ "profileId": "profile-123", "webhookUrl": "https://example.com/reply", "enabled": true }

GET  /api/v1/autoreply/webhook-reply/:profileId
```

MultiWA posts each message no rule answered to the URL:

```json
{
  "event": "message.received",
  "profileId": "profile-123",
  "message": {
    "profileId": "profile-123",
    "conversationId": "conv-123",
    "senderJid": "628123456789@s.whatsapp.net",
    "senderName": "Ana",
    "messageType": "text",
    "content": { "text": "Is the store open?" },
    "timestamp": "2026-12-12T03:00:00.000Z",
    "isGroup": false,
    "isNewContact": false
  }
}
```

Answer `200` with `{ "reply": "Open until 9." }` to send that text to the contact. With no `reply`, or an empty one, the message goes on to the AI hook. The answer must come within 10 seconds. The URL passes the webhooks' address check (no private or cloud metadata address unless [`WEBHOOK_ALLOW_PRIVATE_TARGETS`](<../operations/configuration-reference.md#webhook_allow_private_targets>) is `true`), and a redirect is refused.

The request is not signed. For your endpoint to know a request comes from MultiWA, put a secret in the URL's query string: only owners and admins read the URL back.

### AI Hook

```bash
POST /api/v1/autoreply/ai-hook
{
  "profileId": "profile-123",
  "enabled": true,
  "prompt": "You answer for Example Store. Keep it short and friendly.",
  "model": "gpt-4o-mini"
}

GET  /api/v1/autoreply/ai-hook/:profileId
```

The AI hook answers text messages with the server's OpenAI key ([`OPENAI_API_KEY`](<../operations/configuration-reference.md#openai_api_key>); `GET /ai/status` says whether one is set). A profile sets only its prompt and its model. Without them, the hook uses a default customer-service prompt and `gpt-4o-mini`. The customer's name and the chat's last messages follow the prompt. A `POST` sets the whole hook: a prompt or model left out goes back to the default. `provider` can be left out or be `openai`; there is no other.

### Quick Replies

Saved answers, each with a shortcut unique within its profile, for your client to offer agents while they write:

```bash
POST   /api/v1/autoreply/quick-replies
{ "profileId": "profile-123", "shortcut": "/hours", "title": "Opening hours", "message": "We are open 8 to 9, Monday to Saturday." }

GET    /api/v1/autoreply/quick-replies?profileId=profile-123
DELETE /api/v1/autoreply/quick-replies/:id
```

A shortcut the profile already has: `409`.

---

## Visual Flow Builder

Create complex automation workflows visually. The controller is mounted at `/automation`; flows live directly under that prefix — there is no `/flows` segment.

### Node Types

| Node | Description |
|------|-------------|
| **Trigger** | Starts the flow (message, keyword, schedule) |
| **Condition** | Branches based on message content |
| **Action** | Performs an action (send, tag, AI) |
| **Delay** | Waits before next step |

A **regex** trigger (`triggerType: "regex"`, `triggerConfig: { "pattern": "…", "flags": "i" }`) runs on every incoming message. So that one pattern cannot stall every WhatsApp session of the server, the API refuses one that is longer than 200 characters or repeats a repetition, such as `(a+)+` or `(\w+\s?)+`, with `400` and the reason. Only the first 4,096 characters of a message are tested, and the `g` and `y` flags are ignored. A pattern saved before this check matches nothing until it is changed.

### Example Flow

```
[Message Received] 
    → [Contains "order"?]
        → Yes → [Send Order Confirmation] → [Add Tag "customer"]
        → No  → [AI Reply]
```

### API

```bash
# Create flow
POST   /api/v1/automation
{
  "profileId": "profile-123",
  "name": "Order Flow",
  "nodes": [...],
  "edges": [...]
}

# List flows (filter by profile via query string)
GET    /api/v1/automation?profileId=xxx

# Get one
GET    /api/v1/automation/:id

# Update
PUT    /api/v1/automation/:id

# Delete
DELETE /api/v1/automation/:id

# Toggle active flag
PUT    /api/v1/automation/:id/toggle

# Test a flow with a sample payload
POST   /api/v1/automation/:id/test

# Read execution stats
GET    /api/v1/automation/:id/stats

# Reorder flows
POST   /api/v1/automation/reorder
```

---

## Scheduled Messages

Scheduling is part of the messages module, not the automation module:

```bash
# Schedule
POST   /api/v1/messages/schedule
{
  "profileId": "profile-123",
  "to": "628123456789",
  "text": "Happy Birthday!",
  "scheduledAt": "2026-02-14T00:00:00Z"
}

# List scheduled messages for a profile
GET    /api/v1/messages/schedule/:profileId

# Cancel a scheduled message
DELETE /api/v1/messages/schedule/:id
```

---

[← Groups](<groups.md>) · [Documentation Index](<../intro.md>) · [Python SDK →](<../sdks/python-sdk.md>)
