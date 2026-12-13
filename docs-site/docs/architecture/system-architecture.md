---
sidebar_position: 1
title: "System Architecture"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/04-system-architecture.md
---

# System Architecture

## Overview

MultiWA follows a modular, layered architecture designed for scalability and maintainability.

```mermaid
flowchart TB
    accTitle: MultiWA system architecture
    accDescr: Your apps call the API of the MultiWA server. Inside the server, the admin dashboard calls the API too, and the API runs the WhatsApp engines and queues jobs in Redis for the worker, which delivers the signed webhooks and runs queued sends and scheduled jobs. The API and the worker keep their data in PostgreSQL, Redis and media storage.

    apps["`Your apps
    _REST API, SDKs, n8n_`"]

    subgraph server["MultiWA server"]
        dashboard["`Admin dashboard
        _Next.js + shadcn/ui_`"]
        api["`API
        _NestJS + Fastify, REST and Socket.IO_`"]
        worker["`Worker
        _BullMQ: webhooks, queued sends, schedules_`"]
        engines["`WhatsApp engines
        _whatsapp-web.js, Baileys_`"]
    end

    subgraph data["Data"]
        postgres[("`PostgreSQL
        _Prisma_`")]
        redis[("`Redis
        _queues_`")]
        storage[("`Media storage
        _local disk or S3_`")]
    end

    whatsapp(["WhatsApp"])

    apps -->|REST, API key| api
    dashboard -->|REST, WebSocket| api
    api -->|queues jobs| worker
    api --> engines
    engines <-->|linked device| whatsapp
    api --- data
    worker --- data
    worker -.->|signed webhooks| apps
```

The engines run inside the API by default. With `ENGINE_HOST=worker` they run in the worker, and the API hands its engine work to it.

---

## Core Modules

| Module | Responsibility |
|--------|----------------|
| **AuthModule** | JWT authentication, API keys |
| **ProfilesModule** | WhatsApp sessions management |
| **MessagesModule** | Send/receive messages |
| **GroupsModule** | Group CRUD, participants |
| **BulkModule** | Bulk messaging with variables |
| **ContactsModule** | Contact management, tags |
| **BroadcastModule** | Campaign management |
| **WebhooksModule** | Event delivery |
| **AutomationModule** | Visual flow builder |
| **AutoreplyModule** | AI-powered auto-replies |

---

## Data Flow

A text message sent through the API, with the default settings:

```mermaid
sequenceDiagram
    accTitle: How a message is sent
    accDescr: Your app posts the message. The API checks the request, saves the message and sends it through the send gate. WhatsApp acknowledges it, the API updates the status, and the worker delivers the signed webhooks.

    autonumber
    participant App as Your app
    participant API as API and engine
    participant DB as PostgreSQL
    participant WA as WhatsApp
    participant Worker as Worker

    App->>API: POST /api/v1/messages/text
    API->>API: Check the API key or JWT, its scopes and the body
    API->>DB: Save the message
    API->>WA: Send through the send gate (pacing, daily limit)
    API-->>App: 201 Created, status "sent"
    WA-->>API: Acks: delivered, read
    API->>DB: Update the message status
    API->>Worker: Queue the webhook deliveries in Redis
    Worker-->>App: Signed webhooks: message.sent, message.delivered, message.read
```

With `ENGINE_HOST=worker` or `DURABLE_SEND=true`, the API saves the message, queues the send in Redis and answers `201` with status `"queued"` at once; the engine sends it from the queue. The dashboard gets the same events over Socket.IO.

An incoming message takes the other way: the process that runs the engine saves it, once per profile, then announces it to the dashboard, the webhooks and the automation rules. A copy waits in Redis for 30 seconds first, and the message is saved from it when the save failed ([Incoming Messages](<../features/messaging.md#incoming-messages>)).

---

## Multi-Tenant Architecture

```mermaid
flowchart TB
    accTitle: Tenancy in MultiWA
    accDescr: An organization is the tenant. It has users, each with a role, and workspaces. A workspace has settings and profiles, and each profile has its own contacts, conversations and messages.

    org["`Organization
    _the tenant_`"]
    users["`Users
    _owner, admin, member or viewer_`"]
    workspaces["Workspaces"]
    settings["Settings"]
    profiles["`Profiles
    _one per WhatsApp number_`"]
    contacts["Contacts"]
    conversations["Conversations"]
    messages["Messages"]

    org --> users
    org --> workspaces
    workspaces --> settings
    workspaces --> profiles
    profiles --> contacts
    profiles --> conversations
    profiles --> messages
```

---

[← Quick Start](<../getting-started/quick-start.md>) · [Documentation Index](<../intro.md>) · [Database Design →](<database-design.md>)
