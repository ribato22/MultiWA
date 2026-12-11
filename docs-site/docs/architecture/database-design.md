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
    accDescr: An organization has workspaces and users. A workspace has accounts and profiles. A profile has contacts, conversations, messages, broadcasts and automations. A conversation holds messages, may belong to a contact and may be assigned to a user.

    Organization ||--o{ Workspace : has
    Organization ||--o{ User : has
    Workspace ||--o{ Account : has
    Workspace |o--o{ Profile : groups
    Account |o--o{ Profile : owns
    Profile ||--o{ Contact : has
    Profile ||--o{ Conversation : has
    Profile ||--o{ Message : has
    Profile ||--o{ Broadcast : sends
    Profile ||--o{ Automation : runs
    Contact |o--o{ Conversation : "talks in"
    Conversation ||--o{ Message : holds
    User |o--o{ Conversation : "is assigned"
```

On each line, two bars mean exactly one, a bar and a circle mean at most one, and a fork means many. So a profile can exist without a workspace or an account.

---

## Core Models

### Profile (WhatsApp Session)
```prisma
model Profile {
  id          String    @id @default(cuid())
  name        String
  phone       String?
  status      String        @default("disconnected")
  engine      String        @default("whatsapp-web-js") // whatsapp-web-js | baileys | mock
  webhookUrl  String?
  createdAt   DateTime  @default(now())
  
  contacts    Contact[]
  messages    Message[]
  broadcasts  Broadcast[]
}
```

### Contact
```prisma
model Contact {
  id        String   @id @default(cuid())
  phone     String
  name      String?
  email     String?
  tags      String[] @default([])
  metadata  Json?
  
  profileId String
  profile   Profile  @relation(...)
}
```

### Message
```prisma
model Message {
  id          String      @id @default(cuid())
  waMessageId String?     @unique
  fromMe      Boolean
  type        MessageType
  content     String
  status      MessageStatus
  timestamp   DateTime    @default(now())
  
  profileId   String
  contactId   String?
}
```

---

## Enums

```prisma
enum SessionStatus {
  DISCONNECTED
  CONNECTING
  QR_READY
  CONNECTED
}

// Engine is stored as a plain String on Profile (not a DB enum). Valid values are
// validated at the application layer: whatsapp-web-js (default) | baileys | mock.

enum MessageType {
  TEXT
  IMAGE
  VIDEO
  AUDIO
  DOCUMENT
  LOCATION
  CONTACT
  POLL
}
```

---

## Indexes

```prisma
@@index([profileId])
@@index([phone])
@@index([createdAt])
@@index([status])
```

---

[← System Architecture](<system-architecture.md>) · [Documentation Index](<../intro.md>) · [Engine Abstraction →](<engine-abstraction.md>)
