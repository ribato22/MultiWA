<div align="center">

<img src="apps/admin/public/logo.png" alt="MultiWA logo" width="96" />

# MultiWA

**Self-hosted WhatsApp API gateway with a built-in team inbox**

Connect your WhatsApp numbers to your apps through one API,<br />
and answer every chat and call with your team from one dashboard.

[![Release](https://img.shields.io/github/v/release/ribato22/MultiWA?color=25D366&label=release)](https://github.com/ribato22/MultiWA/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/ribato22/MultiWA/ci.yml?branch=main&label=CI)](https://github.com/ribato22/MultiWA/actions/workflows/ci.yml)
[![Docker pulls](https://img.shields.io/docker/pulls/ribato/multiwa-api?color=2496ED)](https://hub.docker.com/r/ribato/multiwa-api)
[![License: MIT](https://img.shields.io/github/license/ribato22/MultiWA?color=blue)](LICENSE)

[Website](https://ribato22.github.io/MultiWA/) ·
[Documentation](https://ribato22.github.io/MultiWA/docs/) ·
[Quick start](#quick-start) ·
[API reference](docs/07-api-specification.md) ·
[Discussions](https://github.com/ribato22/MultiWA/discussions)

</div>

<br />

![The MultiWA team inbox: a customer's chat, their customer profile beside it, and an incoming WhatsApp call](docs/screenshots/hero.png)

> [!WARNING]
> MultiWA is not affiliated with WhatsApp or Meta. It connects through WhatsApp Web, and WhatsApp can block or log out numbers that break its terms. Use a number you can afford to lose, and follow [WhatsApp's policies](https://www.whatsapp.com/legal).

## Why MultiWA

MultiWA links your WhatsApp numbers as WhatsApp Web devices and puts them behind one REST API. The same server runs a dashboard where your team reads and answers every conversation.

- **Your server, your data.** Messages, contacts and media stay in your own PostgreSQL and storage. There are no per-message fees.
- **One API for every number.** Send and receive on many numbers through REST, signed webhooks, realtime Socket.IO events, and SDKs for TypeScript, Python and PHP.
- **An inbox your whole team can use.** Agents answer chats, see the customer behind each number, and pick up voice and video calls in the browser.
- **Built for production.** Durable queues, send pacing per number, four roles, an audit log, Prometheus metrics and signed container images.

## Screenshots

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/overview.png" alt="Overview page with connected numbers, today's message count and a seven-day message chart" />
      <p align="center"><b>Overview</b><br /><sub>Numbers, message volume and activity at a glance</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/calls.png" alt="Calls page with answered, missed and rejected calls, and the banner of an incoming call" />
      <p align="center"><b>Calls</b><br /><sub>Answer in the browser, record, and follow up on missed calls</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/profiles.png" alt="Profiles page with five WhatsApp numbers and their connection status" />
      <p align="center"><b>Numbers</b><br /><sub>Every linked WhatsApp number and its status</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/automation.png" alt="Flow builder with a trigger, a condition, a webhook call, a reply, a tag and an AI reply" />
      <p align="center"><b>Flow builder</b><br /><sub>Automate replies without writing code</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/contacts.png" alt="Contacts page with tags, a search box and Sync from WhatsApp" />
      <p align="center"><b>Contacts</b><br /><sub>Tags, search and sync from WhatsApp</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/settings.png" alt="Team settings with members and their roles" />
      <p align="center"><b>Team</b><br /><sub>Owners, admins, members and viewers</sub></p>
    </td>
  </tr>
</table>

## Features

### API gateway

- Many WhatsApp numbers behind one REST API (`/api/v1`), with an OpenAPI (Swagger) reference
- Text, images, video, audio, documents, locations, contacts, polls, reactions and replies, sent now or scheduled
- Webhooks signed with HMAC-SHA256 and retried from a durable queue
- Realtime events over Socket.IO
- JWT sign-in for people, scoped API keys for your services
- SDKs for TypeScript, Python and PHP, and an n8n node

### Team inbox

- Live chat for every number, with history, media and unread counts
- Chats assigned to agents and kept open, pending, snoozed or resolved; a customer's message opens a chat again
- A customer profile beside each chat: your customer ID, live data from your own system, notes and tags
- Voice and video calls answered in the browser (opt-in), with optional recording that the caller is told about, and audited playback
- Call history with a follow-up queue, auto-reject with a reply, and missed-call alerts
- Contacts with tags
- Four roles (owner, admin, member, viewer) and two-factor sign-in

### Automation and AI

- A visual flow builder with triggers, conditions, webhooks, replies and tags
- AI replies from your knowledge base, through any OpenAI-compatible API
- Broadcasts to a list of numbers, paced between messages
- Auto-replies and message templates

### Operations and security

- One `docker compose up` stack with health checks, and an install path for servers without internet access
- Send pacing and daily limits per number
- An alarm when a connected number stops receiving messages
- An audit log, and GDPR export and deletion
- Prometheus metrics, and optional Sentry error reports with personal data removed
- Secrets in the settings encrypted at rest with AES-256-GCM
- Container images signed with cosign, with an SBOM and build provenance

## Quick start

You need Docker with Docker Compose 2.24 or newer.

```bash
git clone https://github.com/ribato22/MultiWA.git
cd MultiWA
cp .env.docker .env
docker compose up -d
```

When the containers are up, open:

| What | Where |
| --- | --- |
| Dashboard | http://localhost:3001 |
| REST API | http://localhost:3333/api/v1 |
| API reference (Swagger UI) | http://localhost:3333/api/docs |

Then:

1. **Create your account** in the dashboard. The first account becomes the owner. After that, an owner or admin adds people.
2. **Link a number.** On **Profiles**, add a number, open it, and scan the QR code with WhatsApp on your phone (**Linked devices → Link a device**).
3. **Send a message.** Create a key on the **API Keys** page, then call the API:

   ```bash
   curl -X POST http://localhost:3333/api/v1/messages/text \
     -H "x-api-key: YOUR_API_KEY" \
     -H "Content-Type: application/json" \
     -d '{"profileId": "YOUR_PROFILE_ID", "to": "6281234567890", "text": "Hello from MultiWA!"}'
   ```

   `GET /api/v1/profiles` lists your numbers and their IDs.

To work on MultiWA itself, see the [development setup](CONTRIBUTING.md#development-setup).

## SDKs and integrations

| Package | Install | Latest |
| --- | --- | --- |
| TypeScript / Node.js · [`packages/sdk`](packages/sdk) | `npm install @multiwa/sdk` | [![npm](https://img.shields.io/npm/v/@multiwa/sdk?label=npm)](https://www.npmjs.com/package/@multiwa/sdk) |
| Python · [`packages/sdk-python`](packages/sdk-python) | `pip install multiwa` | [![PyPI](https://img.shields.io/pypi/v/multiwa?label=pypi)](https://pypi.org/project/multiwa/) |
| PHP · [`packages/sdk-php`](packages/sdk-php) | `composer require multiwa/multiwa-php` | [![Packagist](https://img.shields.io/packagist/v/multiwa/multiwa-php?label=packagist)](https://packagist.org/packages/multiwa/multiwa-php) |
| n8n community node · [`packages/n8n-nodes-multiwa`](packages/n8n-nodes-multiwa) | `npm install n8n-nodes-multiwa` | [![npm](https://img.shields.io/npm/v/n8n-nodes-multiwa?label=npm)](https://www.npmjs.com/package/n8n-nodes-multiwa) |

<details open>
<summary><b>TypeScript</b></summary>

```typescript
import { MultiWAClient } from '@multiwa/sdk';

const client = new MultiWAClient({
  baseUrl: 'http://localhost:3333/api/v1', // local development: http://localhost:3000/api/v1
  apiKey: 'your-api-key',
});

await client.messages.sendText({
  profileId: 'your-profile-id',
  to: '6281234567890',
  text: 'Hello from MultiWA!',
});
```

</details>

<details>
<summary><b>Python</b></summary>

```python
from multiwa import MultiWA

client = MultiWA(
    base_url="http://localhost:3333/api/v1",
    api_key="your-api-key",
)

result = client.messages.send_text(
    profile_id="your-profile-id",
    to="6281234567890",
    text="Hello from MultiWA!",
)
print(result.status, result.message_id)
```

</details>

<details>
<summary><b>PHP</b></summary>

```php
<?php

use MultiWA\MultiWA;

$client = new MultiWA(
    baseUrl: 'http://localhost:3333/api/v1',
    apiKey: 'your-api-key',
);

$result = $client->messages()->sendText(
    profileId: 'your-profile-id',
    to: '6281234567890',
    text: 'Hello from MultiWA!',
);

echo $result->messageId;
```

</details>

The repository also has a [Chatwoot bridge](packages/chatwoot-bridge) and a [WordPress plugin](packages/wordpress-plugin).

## Architecture

```mermaid
flowchart LR
    subgraph you["Your side"]
        direction LR
        apps["Your apps<br/>REST · SDKs · n8n"]
        team["Your team<br/>in the browser"]
    end

    subgraph server["MultiWA on your server"]
        direction TB
        admin["Dashboard<br/>Next.js"]
        api["API + WhatsApp engine<br/>NestJS · Fastify"]
        worker["Worker<br/>BullMQ"]
        subgraph data["Data"]
            direction TB
            db[("PostgreSQL")]
            redis[("Redis")]
        end
        api --> data
        worker --> data
        admin ~~~ data
    end

    wa(("WhatsApp"))

    you <-->|"REST · Socket.IO<br/>webhooks · calls"| server
    server <-->|WhatsApp Web| wa
```

The worker delivers webhooks, signed and retried until they land. The WhatsApp engine runs inside the API by default; `ENGINE_HOST=worker` moves it to the worker, together with a durable queue for outgoing messages. See [System architecture](docs/04-system-architecture.md).

| Layer | Built with |
| --- | --- |
| API | NestJS 11, Fastify 5, Socket.IO 4 |
| Dashboard | Next.js 15, React 18, Tailwind CSS, Radix UI |
| Background jobs | BullMQ 6 on Redis 7 |
| Database | PostgreSQL 16 with Prisma 7 |
| WhatsApp | whatsapp-web.js (a Baileys adapter is experimental) |
| Calls | mediasoup (WebRTC) |
| Runtime | Node.js 24, Docker Compose |

## Is MultiWA right for you?

MultiWA fits when you want your own server, your own numbers and a shared inbox, without per-message fees. It connects the way a linked device does, so WhatsApp can log out or block a number that breaks its rules.

If you need verified business messaging at scale, approved message templates or support from Meta, use the official [WhatsApp Business Platform](https://business.whatsapp.com/products/business-platform) instead.

## Deploy to production

Start from the production template and set its secrets (`JWT_SECRET`, `JWT_REFRESH_SECRET`, `ENCRYPTION_KEY`, `DB_PASSWORD`, `REDIS_PASSWORD`) and `MULTIWA_DOMAIN`, the name people open. Then start the production stack: Caddy serves it over HTTPS on that name, only Caddy publishes ports, and every container's logs are rotated:

```bash
cp .env.production.example .env
docker compose -f docker-compose.production.yml up -d
```

The [Docker deployment guide](docs/16-deployment-docker.md) covers the certificate, another reverse proxy, building the images yourself, and updates. Before you go live, read the [hardening checklist](SECURITY.md#hardening-a-self-hosted-server).

## Documentation

The full guide is at **[ribato22.github.io/MultiWA](https://ribato22.github.io/MultiWA/docs/)**, built from [`docs/`](docs/).

| Topic | Guides |
| --- | --- |
| Getting started | [Quick start](docs/03-quick-start.md) · [Configuration](docs/18-configuration-reference.md) |
| Sending and receiving | [Messaging](docs/10-messaging.md) · [Groups](docs/11-groups.md) · [Webhook events](docs/09-webhook-events.md) · [WebSocket API](docs/08-websocket-api.md) |
| API | [API specification](docs/07-api-specification.md) · [Examples](docs/20-examples.md) |
| Team inbox | [Calls](docs/23-calls.md) · [Customers](docs/24-customers.md) · [Automation](docs/12-automation.md) |
| Running it | [Docker deployment](docs/16-deployment-docker.md) · [Backups](docs/19-database-backup.md) · [Air-gapped deploy](docs/22-air-gapped-deploy.md) · [Signed images](docs/21-releasing-and-distribution.md) |

## Contributing

Bug reports, fixes and docs improvements are welcome. The [contributing guide](CONTRIBUTING.md) covers the development setup, the checks to run, and how pull requests are reviewed.

## Community and support

- **Questions and ideas:** [GitHub Discussions](https://github.com/ribato22/MultiWA/discussions)
- **Bugs:** [report a bug](https://github.com/ribato22/MultiWA/issues/new?template=bug_report.yml)
- **Feature requests:** [request a feature](https://github.com/ribato22/MultiWA/issues/new?template=feature_request.yml)
- **Security issues:** report them privately, as [SECURITY.md](SECURITY.md) explains
- [Support](SUPPORT.md) · [Code of Conduct](CODE_OF_CONDUCT.md) · [Changelog](CHANGELOG.md) · [Privacy](PRIVACY.md)

If MultiWA saves you time, a star helps others find it. You can also support development through [GitHub Sponsors](https://github.com/sponsors/ribato22) or [Buy Me a Coffee](https://buymeacoffee.com/ribato).

## License

MultiWA is open source under the [MIT License](LICENSE).
