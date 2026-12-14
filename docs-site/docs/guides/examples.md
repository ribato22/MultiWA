---
sidebar_position: 1
title: "Examples & Recipes"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/20-examples.md
---

# Examples & Recipes

Practical, copy-pasteable examples for the most common MultiWA integrations:
webhook receivers in three languages, advanced automation rules, and scheduling
a broadcast over the REST API.

All REST calls use the `/api/v1` prefix and authenticate with an API key header:

```
X-API-Key: <your-api-key>
```

(JWT works too — send `Authorization: Bearer <token>` instead.)

---

## 1. Webhook integration

MultiWA delivers events (`message.received`, `message.sent`, …) as `POST`
requests to your endpoint. When the webhook has a `secret`, each request carries
an HMAC-SHA256 signature header so you can verify it came from MultiWA:

```
X-MultiWA-Signature: sha256=<hex>
```

The signature is `HMAC_SHA256(raw_request_body, secret)`. **Always verify against
the raw body** (not a re-serialized object).

### Node.js (Express)

```js
const express = require('express');
const crypto = require('crypto');

const SECRET = process.env.MULTIWA_WEBHOOK_SECRET;
const app = express();

// Capture the raw body so the HMAC matches byte-for-byte.
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));

function verify(req) {
  const expected =
    'sha256=' + crypto.createHmac('sha256', SECRET).update(req.rawBody).digest('hex');
  const got = req.headers['x-multiwa-signature'] || '';
  return expected.length === got.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(got));
}

app.post('/webhook', (req, res) => {
  if (SECRET && !verify(req)) return res.status(401).send('bad signature');

  const { event, profileId, data } = req.body;
  if (event === 'message.received') {
    console.log(`[${profileId}] ${data.from}: ${data.body}`);
  }
  res.sendStatus(200); // ACK fast; do heavy work async
});

app.listen(3000, () => console.log('Webhook listening on :3000'));
```

### Python (Flask)

```python
import hmac, hashlib, os
from flask import Flask, request, abort

SECRET = os.environ["MULTIWA_WEBHOOK_SECRET"].encode()
app = Flask(__name__)

def verify(raw_body: bytes, signature: str) -> bool:
    expected = "sha256=" + hmac.new(SECRET, raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature or "")

@app.post("/webhook")
def webhook():
    if SECRET and not verify(request.get_data(), request.headers.get("X-MultiWA-Signature")):
        abort(401)

    payload = request.get_json()
    if payload.get("event") == "message.received":
        d = payload["data"]
        print(f'[{payload["profileId"]}] {d["from"]}: {d.get("body")}')
    return "", 200

if __name__ == "__main__":
    app.run(port=3000)
```

### PHP

```php
<?php
$secret = getenv('MULTIWA_WEBHOOK_SECRET');
$raw = file_get_contents('php://input');
$sig = $_SERVER['HTTP_X_MULTIWA_SIGNATURE'] ?? '';

if ($secret) {
    $expected = 'sha256=' . hash_hmac('sha256', $raw, $secret);
    if (!hash_equals($expected, $sig)) {
        http_response_code(401);
        exit('bad signature');
    }
}

$payload = json_decode($raw, true);
if (($payload['event'] ?? '') === 'message.received') {
    $d = $payload['data'];
    error_log("[{$payload['profileId']}] {$d['from']}: " . ($d['body'] ?? ''));
}
http_response_code(200);
```

### Register the endpoint

```bash
curl -X POST https://your-multiwa-host/api/v1/webhooks \
  -H "X-API-Key: $MULTIWA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "profileId": "profile-123",
    "url": "https://yourserver.com/webhook",
    "events": ["message.received", "connection.ready"]
  }'
```

MultiWA generates the signing secret and returns it in the response (`secret`); use it to
verify the `X-MultiWA-Signature` header. `events` lists event names — there is no wildcard.

> Reply `2xx` quickly. Do slow work (DB writes, outbound calls) in a queue —
> MultiWA retries on non-2xx responses.

---

## 2. Advanced automation rules

An automation rule pairs a **trigger** with a list of **actions**, and can add **conditions**. Create one with
`POST /api/v1/automation`, or in the dashboard's Flow Builder, which saves the same rules. Owners and admins create
them; an API key needs no scope list for these routes ([API-key scopes](<../api/api-specification.md#api-key-scopes>)).

The API refuses a condition or an action whose `type` the rules do not run, with `400`, and drops a field it does not
know without an error, so check the rule it returns. Every active rule whose trigger and conditions match runs, in
priority order. `cooldownSecs` is per contact: after a rule runs for a contact, it does not run for that contact again
until `cooldownSecs` have passed, and it still answers the others. `maxTriggersPerDay` counts the runs of the rule for
every contact together, in the server's day.

### Keyword → AI reply

```json
{
  "profileId": "profile-uuid",
  "name": "Pricing auto-responder",
  "triggerType": "keyword",
  "triggerConfig": { "keywords": ["price", "pricing", "harga"], "matchMode": "contains" },
  "actions": [
    { "type": "ai_reply", "systemPrompt": "You answer pricing questions for Example Store. Keep it short." }
  ]
}
```

The API answers `201` with the stored rule:

```json
{
  "id": "automation-uuid",
  "profileId": "profile-uuid",
  "name": "Pricing auto-responder",
  "isActive": true,
  "priority": 1,
  "triggerType": "keyword",
  "triggerConfig": { "keywords": ["price", "pricing", "harga"], "matchMode": "contains" },
  "conditions": [],
  "actions": [
    { "type": "ai_reply", "systemPrompt": "You answer pricing questions for Example Store. Keep it short." }
  ],
  "cooldownSecs": 0,
  "maxTriggersPerDay": null,
  "stats": { "triggerCount": 0, "lastTriggered": null, "todayCount": 0 },
  "createdAt": "2026-12-12T03:00:00.000Z",
  "updatedAt": "2026-12-12T03:00:00.000Z"
}
```

`ai_reply` answers with the server's OpenAI key ([`OPENAI_API_KEY`](<../operations/configuration-reference.md#openai_api_key>)).
When it sends nothing, the message goes on to the profile's reply webhook and AI hook
([12 - Automation](<../features/automation.md#one-answer-per-message>)).

### Regex trigger → tag + templated reply

```json
{
  "profileId": "profile-uuid",
  "name": "Order status",
  "triggerType": "regex",
  "triggerConfig": { "pattern": "#\\d{4,6}", "flags": "i" },
  "actions": [
    { "type": "add_tag", "tags": ["order-inquiry"] },
    { "type": "reply", "message": "Thanks {{name}}! We are checking your order now." }
  ]
}
```

A pattern longer than 200 characters, or one that repeats a repetition such as `(a+)+`, is refused with `400`
([12 - Automation](<../features/automation.md#visual-flow-builder>)). `add_tag` tags the sender's contact when the profile has
one; a private chat gets its contact with its first message.

### New-contact welcome with a delay

```json
{
  "profileId": "profile-uuid",
  "name": "Welcome new contacts",
  "triggerType": "new_contact",
  "triggerConfig": {},
  "conditions": [],
  "actions": [
    { "type": "delay", "seconds": 3 },
    { "type": "reply", "message": "Welcome to Example Store! Reply MENU to see options." }
  ]
}
```

`new_contact` matches a message whose sender is not yet a contact of the profile. No rule runs in a group, nor in a
chat that has an assignee.

### Triggers, conditions and actions

| Trigger (`triggerType`) | `triggerConfig` |
|-------------------------|-----------------|
| `keyword` | `keywords` (a list), `matchMode` (`contains`, the default, `exact`, `startsWith`, `endsWith` or `word`), `caseSensitive` |
| `regex` | `pattern`, `flags` (default `i`) |
| `new_contact` | `{}` |
| `message_type` | `types`, a list of message types: `text`, `image`, `video`, `audio` (voice notes too), `document`, `sticker`, `location` or `contact`, with either engine |
| `all` | `{}`: every incoming message |

Any other `triggerType`, such as `schedule` or `webhook`, is a `400`: nothing would run it. `all_messages` and `message.received`, older names of `all`, are taken too. `cooldownSecs` (for each contact; `0` for none), `maxTriggersPerDay` (for every contact together; `0` or none for no cap) and a `PUT`'s `priority` are whole numbers from `0`.

| Condition (`type`) | Fields |
|--------------------|--------|
| `match_text` | `operator` (`contains`, the default, `equals`, `not_equals`, `not_contains`, `startsWith` or `endsWith`) and `value`; case is ignored unless `caseSensitive` is `true`. `field` picks what it tests: `message.text`, the default, `sender.name` or `sender.phone` (the number, without `@…`) |
| `message_matches` | `value`: a regex the text matches, case ignored; `field` as for `match_text`. A pattern longer than 200 characters, or one that repeats a repetition, is refused with `400` |
| `message_type` | `types`, a list of message types, as for the trigger (`value` also takes one or a list) |
| `is_private`, `not_group` | none. No rule runs in a group, so these always hold |
| `is_group` | none; `value: false` means a chat that is not a group. No rule runs in a group, so without `value: false` it never holds |
| `time_range` | `startHour` and `endHour`: from the start hour up to, not including, the end hour, in the organization's time zone |
| `day_of_week` | `days`, with `0` for Sunday, in the organization's time zone |
| `contact_tag` | `tags`: the sender's contact has one of them |

Any condition takes `negate: true`: it must then not hold. The Flow Builder saves a condition's **No** output so. A condition of a type the engine does not know fails, negated or not.

| Action (`type`) | Fields |
|-----------------|--------|
| `reply` | `message`. `{{name}}`, `{{phone}}`, `{{message}}`, `{{time}}` and `{{date}}` are filled in, the time and date in the organization's time zone |
| `send_image`, `send_video`, `send_audio`, `send_document` | `url` or `base64`, and `mimetype`; `caption` (not for audio), `filename` (documents), `ptt` (audio as a voice note) |
| `send_poll` | `question`, `options` |
| `send_location` | `latitude`, `longitude`, `name`, `address` |
| `send_contact` | `contactName`, `contactPhone` |
| `add_tag`, `remove_tag` | `tags` |
| `webhook` | `url`, `method` (default `POST`). The JSON body's `message` is the incoming message, as the [reply webhook](<../features/automation.md#reply-webhook>) gets it. The URL passes the webhooks' address check |
| `assign_agent` | `assignedUserId`: an active owner, admin or member of the profile's organization. Anyone else fails the action and leaves the chat as it is. |
| `ai_reply` | `systemPrompt`; `model`, an OpenAI model instead of the server's default |
| `delay` | `seconds` |
| `stop_processing` | none: the rules after this one do not run |

Any action also takes `simulateTyping: true`, which shows "typing…" in the chat for `typingDuration` seconds (3 by
default) before it.

---

## 3. Schedule a broadcast via the API

A scheduled broadcast is a two-step flow: **create**, then **schedule**.

### Step 1 — Create the broadcast

```bash
curl -X POST https://your-multiwa-host/api/v1/broadcast \
  -H "X-API-Key: $MULTIWA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "profileId": "profile-uuid",
    "name": "February Promo",
    "message": { "type": "text", "text": "Hi {{name}}! 20% off this week: https://example.com/promo" },
    "recipients": { "type": "tags", "value": ["vip", "newsletter"] },
    "settings": { "delayMin": 3000, "delayMax": 10000, "batchSize": 50, "retryFailed": true, "retryAttempts": 3 }
  }'
# → { "id": "broadcast-uuid", "status": "draft", ... }
```

`recipients.type` can be `tags` (tag names), `contacts` (contact IDs), or `all`.
`{{name}}` and `{{phone}}` in the text are filled in for each recipient: the
contact's name (else its WhatsApp name, else the number) and the number.
The per-message `delayMin`/`delayMax` jitter helps stay within WhatsApp's
anti-spam limits.

### Step 2 — Schedule it

```bash
curl -X POST https://your-multiwa-host/api/v1/broadcast/broadcast-uuid/schedule \
  -H "X-API-Key: $MULTIWA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "scheduledAt": "2026-02-20T09:00:00.000Z" }'
# → status becomes "scheduled"; the worker sends it at that time
```

To send immediately instead, call `POST /api/v1/broadcast/{id}/start`.

### Track progress

```bash
curl https://your-multiwa-host/api/v1/broadcast/broadcast-uuid/stats \
  -H "X-API-Key: $MULTIWA_API_KEY"
# → { "total": 1240, "sent": 1240, "failed": 3, "status": "completed" }
```

You can `pause`, `resume`, or `cancel` a running broadcast with the matching
`POST /api/v1/broadcast/{id}/{action}` endpoints.

---

## See also

- [07 - API Specification](<../api/api-specification.md>)
- [09 - Webhook Events](<../api/webhook-events.md>)
- [12 - Automation](<../features/automation.md>)
- [13 - Python SDK](<../sdks/python-sdk.md>) · [14 - PHP SDK](<../sdks/php-sdk.md>)
