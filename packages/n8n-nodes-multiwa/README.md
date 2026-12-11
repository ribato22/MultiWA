# n8n-nodes-multiwa

n8n community nodes for [MultiWA](https://github.com/ribato22/MultiWA), the self-hosted WhatsApp API gateway with a built-in team inbox.

## Nodes

### MultiWA (actions)

Sends a WhatsApp message from a MultiWA profile:

- **Send Text**
- **Send Image**, with an optional caption
- **Send Video**, with an optional caption
- **Send Document**
- **Send Location**
- **Send Contact** (a contact card)
- **Send Poll**

### MultiWA Trigger

Starts a workflow on an event of one MultiWA profile:

- messages: **Message Received**, **Message Sent**, **Message Delivered**, **Message Read**, **Message Failed**
- the connection: **QR Code Generated**, **Connected**, **Disconnected**
- calls: **Call Received**, **Call Answered**, **Call Rejected**, **Call Ended**, **Call Updated**, **Call Recording Ready**, **Call Recording Deleted**
- **All Events**

When the workflow is activated, the trigger registers its own webhook in MultiWA for that profile and event, and removes it when the workflow is deactivated. A webhook for the trigger's URL made before, by hand, is reused and not added twice. The trigger runs the workflow only for an event MultiWA signed (`X-MultiWA-Signature`) in the last 5 minutes, with that webhook's secret. An unsigned, wrongly signed or older event gets `401`.

## Installation

### Community Nodes (recommended)

1. Go to **Settings > Community Nodes**
2. Click **Install a community node**
3. Enter `n8n-nodes-multiwa`
4. Click **Install**

### Manual installation

```bash
cd ~/.n8n/custom
npm install n8n-nodes-multiwa
```

## Configuration

Create a credential of type **MultiWA API**:

| Field | Value |
| --- | --- |
| API URL | Your MultiWA API's base URL, which ends with `/api/v1`, for example `https://multiwa.example.com/api/v1` |
| API Key | A MultiWA API key, from the dashboard's **API Keys** page. Sending needs `messages:write`. The trigger needs `webhooks:read` and `webhooks:write`, and the key's user must be an owner or an admin. A key with no scope list may do everything its user may |
| Default Profile ID | Optional: the trigger's profile when the trigger names none |

n8n must be reachable from MultiWA at its webhook URL, for the trigger's events to arrive.

## Usage examples

### Send a welcome message

```json
{
  "nodes": [
    {
      "name": "MultiWA",
      "type": "n8n-nodes-multiwa.multiWA",
      "parameters": {
        "operation": "sendText",
        "profileId": "your-profile-id",
        "to": "6281234567890",
        "text": "Welcome to our service!"
      }
    }
  ]
}
```

### Reply to incoming messages

Use the **MultiWA Trigger** node with **Message Received** to start the workflow, then the **MultiWA** node to send the reply.

## License

MIT
