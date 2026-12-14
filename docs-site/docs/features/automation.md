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

The first reply sent ends it. A step that fails, or has no reply, leaves the message to the next one. None of them runs in a group, nor in a chat that has an assignee: there a person answers. A profile at its daily message limit runs none of them.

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
| `keywords` | ✅ | Words that trigger the reply. A blank keyword is refused: it would match every message |
| `response` | ✅ | The reply. `{{name}}`, `{{phone}}`, `{{message}}`, `{{time}}` and `{{date}}` are filled in, the time and date in the organization's time zone |
| `matchMode` | ❌ | `contains` (default), `exact` or `startsWith`. Case is ignored |
| `privateOnly` | ❌ | Taken for older clients, and changes nothing: no rule answers in a group |
| `cooldownSecs` | ❌ | Seconds after the rule answers a contact before it answers that contact again; it still answers the others. Default `60`; `0` for none |
| `isActive` | ❌ | Default `true` |

A keyword rule is stored as an automation rule named `Autoreply: <its first keywords>…`, so `GET /automation` lists it too. For an AI answer to some keywords only, use a flow with an AI Reply action ([Visual Flow Builder](#visual-flow-builder)).

```bash
GET    /api/v1/autoreply?profileId=profile-123   # list
GET    /api/v1/autoreply/:id
PUT    /api/v1/autoreply/:id                     # the same fields, each optional
DELETE /api/v1/autoreply/:id
PUT    /api/v1/autoreply/:id/toggle              # on or off
```

The `:id` routes answer `404` for an automation rule that is not a keyword auto-reply: edit those under `/automation`.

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

Answer `200` with `{ "reply": "Open until 9." }` to send that text to the contact. With no `reply`, or an empty one, the message goes on to the AI hook. The answer must come within 10 seconds and be no larger than 1 MB. The URL passes the webhooks' address check (no private or cloud metadata address unless [`WEBHOOK_ALLOW_PRIVATE_TARGETS`](<../operations/configuration-reference.md#webhook_allow_private_targets>) is `true`), and a redirect is refused.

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

The AI hook answers text messages with the server's OpenAI key ([`OPENAI_API_KEY`](<../operations/configuration-reference.md#openai_api_key>); `GET /ai/status` says whether one is set). A profile sets only its prompt and its model. Without them, the hook uses a default customer-service prompt and `gpt-4o-mini`. The customer's name and the chat's last messages follow the prompt, and so does what the profile's knowledge base says about the message. A `POST` sets the whole hook: a prompt or model left out goes back to the default. `provider` can be left out or be `openai`; there is no other.

The knowledge base is the profile's documents on the dashboard's **AI Knowledge Base** page (in the API, `/ai/knowledge`). For each message, the three chunks of it that best match the message's words go with the prompt, at most 2,000 characters, each with its document's name, and the AI is asked to answer from them. A message that matches nothing goes without them. A flow's AI Reply action works the same way.

### Quick Replies

Saved answers, each with a shortcut unique within its profile. In the dashboard's chat, an agent types `/` at the start of the message, or clicks the quick replies button beside it, and picks one of the chat's number; in "All numbers" too, that is the number the chat is with. The text after the `/` narrows the list by shortcut and title. ↑ and ↓ move, Enter picks and Esc closes. The answer takes the place of the `/` and what follows it, to edit before sending: nothing is sent by itself. Owners and admins add, change and delete a number's quick replies on the **Templates** page, under **Quick replies**; members and viewers see the list there.

```bash
POST   /api/v1/autoreply/quick-replies
{ "profileId": "profile-123", "shortcut": "/hours", "title": "Opening hours", "message": "We are open 8 to 9, Monday to Saturday." }

GET    /api/v1/autoreply/quick-replies?profileId=profile-123

PUT    /api/v1/autoreply/quick-replies/:id
{ "message": "We are open 8 to 10, Monday to Saturday." }

DELETE /api/v1/autoreply/quick-replies/:id
```

A `PUT` changes the fields it sends: `shortcut`, `title` or `message`. A shortcut is one word, with no spaces (`400`); it may start with `/` or not, and the dashboard finds it either way. A shortcut the profile already has: `409`.

---

## Visual Flow Builder

Build automation rules by drawing them. The controller is mounted at `/automation`; rules live directly under that prefix — there is no `/flows` segment.

### Node Types

| Node | Description |
|------|-------------|
| **Trigger** | Starts a rule: All Messages, Keyword Match, Pattern Match (regex) or New Contact |
| **Condition** | A check the message must pass, such as on its text or its type. No rule runs in a group, so a chat type condition only ever sees a private chat |
| **Action** | Sends text, media, a poll, a location or a contact card; adds or removes tags; assigns the chat; calls a webhook; answers with AI |
| **Delay** | Waits before the next action |

Saving turns the drawing into automation rules. The Action and Delay nodes that follow a Trigger in a line are one rule, run in order. A Condition splits the line: its **Yes** output leads to a rule with the condition added, and its **No** output to a rule with the condition negated (`"negate": true`). Two edges out of one node split it too. So each action runs exactly when the drawing says, and the actions before a Condition run whether or not it holds. A Trigger that no action follows saves no rule.

Saving again updates the rules an earlier save made, keeps whether each is on, and deletes the ones the drawing no longer has. The drawing, and which rules it saved, are kept in your browser only, for each number. Rules saved by an earlier version of the Flow Builder are not tracked, so a save adds new rules next to them: delete the old ones on the Automation page.

A **regex** trigger (`triggerType: "regex"`, `triggerConfig: { "pattern": "…", "flags": "i" }`) runs on every incoming message. So that one pattern cannot stall every WhatsApp session of the server, the API refuses one that is longer than 200 characters or repeats a repetition, such as `(a+)+` or `(\w+\s?)+`, with `400` and the reason. Only the first 4,096 characters of a message are tested, and the `g` and `y` flags are ignored. A pattern saved before this check matches nothing until it is changed. The check cannot find every slow pattern: `^(\w|\d)*$` passes it, and backtracks for over a minute on 30 digits. So a pattern also runs for at most 50 ms on a message. One that runs longer is stopped and logged, and after three stops it matches nothing until the server restarts.

### Example Flow

```
[Keyword "order"] → [Private chat?] —Yes→ [Reply "Thanks, we got your order"] → [Add Tag "customer"]
```

This saves as one rule that does what the request below does.

### API

```bash
# Create a rule
POST   /api/v1/automation
{
  "profileId": "profile-123",
  "name": "Order replies",
  "triggerType": "keyword",
  "triggerConfig": { "keywords": ["order"], "matchMode": "contains" },
  "conditions": [{ "type": "is_private" }],
  "actions": [
    { "type": "reply", "message": "Thanks {{name}}, we got your order." },
    { "type": "add_tag", "tags": ["customer"] }
  ]
}

# List rules (filter by profile via query string)
GET    /api/v1/automation?profileId=xxx

# Get one
GET    /api/v1/automation/:id

# Update: the fields of a create except profileId, each optional, plus priority
PUT    /api/v1/automation/:id

# Delete
DELETE /api/v1/automation/:id

# Toggle active flag
PUT    /api/v1/automation/:id/toggle

# Try the rule's keyword or regex trigger on a text
POST   /api/v1/automation/:id/test
{ "message": "I want to order" }

# Read execution stats
GET    /api/v1/automation/:id/stats

# Reorder: rule ids of the profile in their new order; the first gets priority 1
POST   /api/v1/automation/reorder
{ "profileId": "profile-123", "order": ["rule-id-1", "rule-id-2"] }
```

The test answers `matches`, `matchDetails` and the actions that would run. It checks no condition and sends nothing. A regex that runs past 50 ms on the text answers an `error` instead. The triggers, conditions and actions, with their fields, are listed in [20 - Examples](<../guides/examples.md#triggers-conditions-and-actions>).

---

## Scheduled Messages

Scheduling is part of the messages module, not the automation module:

```bash
# Schedule
POST   /api/v1/messages/schedule
{
  "profileId": "profile-123",
  "to": "628123456789",
  "type": "text",
  "content": "Happy Birthday!",
  "scheduledAt": "2026-02-14T00:00:00Z"
}

# List scheduled messages for a profile
GET    /api/v1/messages/schedule/:profileId

# Cancel a scheduled message
DELETE /api/v1/messages/schedule/:id
```

---

[← Groups](<groups.md>) · [Documentation Index](<../intro.md>) · [Python SDK →](<../sdks/python-sdk.md>)
