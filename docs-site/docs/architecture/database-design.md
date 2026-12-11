---
sidebar_position: 2
title: "Database Design"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/05-database-design.md
---

# Database Design

## Overview

MultiWA uses PostgreSQL with Prisma ORM for type-safe database access.

---

## Entity Relationship Diagram

```mermaid
erDiagram
    accTitle: The main models and how they relate
    accDescr: An organization has workspaces and users. A workspace has accounts and profiles. A profile has contacts, conversations, broadcasts and automations, and each of its messages sits in a conversation. A conversation holds messages, may belong to a contact and may be assigned to a user.

    Organization ||--o{ Workspace : has
    Organization ||--o{ User : has
    Workspace ||--o{ Account : has
    Workspace |o--o{ Profile : groups
    Account |o--o{ Profile : owns
    Profile ||--o{ Broadcast : sends
    Profile ||--o{ Automation : runs
    Profile ||--o{ Contact : has
    Profile ||--o{ Conversation : has
    Contact |o--o{ Conversation : "talks in"
    User |o--o{ Conversation : "is assigned"
    Conversation ||--o{ Message : holds
```

On each line, two bars mean exactly one, a bar and a circle mean at most one, and a fork means many. So a profile can exist without a workspace or an account.

---

## Core Models

Trimmed from [`packages/database/prisma/schema.prisma`](https://github.com/ribato22/MultiWA/blob/main/packages/database/prisma/schema.prisma), which is the source of truth and holds every field.

### Profile (one linked WhatsApp number)
```prisma
model Profile {
  id                String   @id @default(uuid())
  workspaceId       String?
  accountId         String?
  displayName       String?
  phoneNumber       String?
  status            String   @default("disconnected")
  engine            String   @default("whatsapp-web-js")
  webhookUrl        String?
  messageDelayMs    Int      @default(1500)
  dailyMessageLimit Int?
  createdAt         DateTime @default(now())

  contacts      Contact[]
  conversations Conversation[]
  messages      Message[]
  broadcasts    Broadcast[]
  automations   Automation[]
}
```

### Contact
```prisma
model Contact {
  id            String    @id @default(uuid())
  profileId     String
  phone         String
  name          String?
  tags          String[]  @default([])
  metadata      Json      @default("{}")
  lastMessageAt DateTime?

  @@unique([profileId, phone])
}
```

### Message
```prisma
model Message {
  id             String   @id @default(uuid())
  profileId      String
  conversationId String
  messageId      String   // WhatsApp message ID
  direction      String
  type           String   // text, image, video, audio, document, location, contact
  content        Json
  status         String   @default("pending")
  timestamp      DateTime

  @@index([profileId, timestamp])
  @@index([conversationId, timestamp])
}
```

---

## Status and type values

The schema has no Prisma enums. Statuses, types and the engine are plain strings, and the application checks their values.

| Field | Values |
|---|---|
| `Profile.status` | `disconnected` (default), `connecting`, `connected`, `failed` |
| `Profile.engine` | `whatsapp-web-js` (default), `baileys` (experimental), `mock` (tests) |
| `Message.direction` | `incoming`, `outgoing` |
| `Message.status` | `pending` (default), `sent`, `delivered`, `read`, `failed`, `unknown` |

---

[← System Architecture](<system-architecture.md>) · [Documentation Index](<../intro.md>) · [Engine Abstraction →](<engine-abstraction.md>)
