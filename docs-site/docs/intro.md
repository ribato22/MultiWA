---
sidebar_position: 0
title: "Documentation Index"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/README.md
---

# MultiWA Documentation

Welcome to the MultiWA documentation. MultiWA is a free, open-source, self-hosted WhatsApp API gateway with a built-in team inbox, designed for developers who need full control over their messaging infrastructure.

:::warning

MultiWA is not affiliated with WhatsApp or Meta. It connects through WhatsApp Web, and WhatsApp can block or log out numbers that break its terms. Use a number you can afford to lose, and follow [WhatsApp's policies](https://www.whatsapp.com/legal).

:::

## 📚 Documentation Index

### Getting Started
- [01 - Project Overview](<getting-started/project-overview.md>) - Vision, mission, and architecture
- [02 - Requirements](<getting-started/requirements.md>) - System requirements and dependencies
- [03 - Quick Start](<getting-started/quick-start.md>) - Get up and running in 5 minutes

### Architecture
- [04 - System Architecture](<architecture/system-architecture.md>) - Technical design and components
- [05 - Database Design](<architecture/database-design.md>) - Prisma schema and relationships
- [06 - Engine Abstraction](<architecture/engine-abstraction.md>) - Baileys and WhatsApp-Web.js adapters

### API Reference
- [07 - API Specification](<api/api-specification.md>) - REST API endpoints
- [08 - WebSocket API](<api/websocket-api.md>) - Real-time events
- [09 - Webhook Events](<api/webhook-events.md>) - Event payloads

### Features
- [10 - Messaging](<features/messaging.md>) - Sending messages, media, polls
- [11 - Groups](<features/groups.md>) - Group management API
- [12 - Automation](<features/automation.md>) - Auto-reply and flow builder
- [23 - Calls answered in the dashboard](<features/calls.md>) - Agents answer WhatsApp calls in the browser; recordings and their announcement
- [24 - Customers](<features/customers.md>) - The customer behind a number: IDs linked to numbers, live data from your system, notes and tags

### SDKs & Integrations
- [13 - Python SDK](<sdks/python-sdk.md>) - Installation and usage
- [14 - PHP SDK](<sdks/php-sdk.md>) - Installation and usage
- [15 - n8n Integration](<sdks/n8n-integration.md>) - Workflow automation

### Deployment
- [16 - Docker Deployment](<operations/deployment-docker.md>) - Production setup
- [17 - Development Guide](<operations/development.md>) - Contributing to MultiWA

### Operations
- [18 - Configuration Reference](<operations/configuration-reference.md>) - Environment variables
- [19 - Database Backup](<operations/database-backup.md>) - Backup & restore guide
- [25 - Upgrading](<operations/upgrading.md>) - Moving to a newer release, checking it, and rolling back
- [Monitoring](<operations/monitoring.md>) - Prometheus metrics, alert rules and a Grafana dashboard

### Guides & Examples
- [20 - Examples](<guides/examples.md>) - End-to-end usage examples

### Releasing
- [21 - Releasing & Distribution](<operations/releasing-and-distribution.md>) - Release flow, publishing SDKs and Docker images
- [22 - Air-gapped Deploy](<operations/air-gapped-deploy.md>) - Deploying to a host with no registry access: build, verify, transfer, gate, roll back

---

## 🚀 Quick Links

- **GitHub**: [github.com/ribato22/MultiWA](https://github.com/ribato22/MultiWA)
- **Docker image (API)**: [hub.docker.com/r/ribato/multiwa-api](https://hub.docker.com/r/ribato/multiwa-api)
- **TypeScript SDK source**: [`packages/sdk`](https://github.com/ribato22/MultiWA/blob/main/packages/sdk)
- **Python SDK source**: [`packages/sdk-python`](https://github.com/ribato22/MultiWA/blob/main/packages/sdk-python)
- **PHP SDK source**: [`packages/sdk-php`](https://github.com/ribato22/MultiWA/blob/main/packages/sdk-php)

> The TypeScript SDK is live on npm (`npm install @multiwa/sdk`), the Python SDK on PyPI (`pip install multiwa`), the PHP SDK on Packagist (`composer require multiwa/multiwa-php`), and the n8n community node on npm (`npm install n8n-nodes-multiwa`).

---

## 🆘 Support

- [Issue Tracker](https://github.com/ribato22/MultiWA/issues)
- [Discussions](https://github.com/ribato22/MultiWA/discussions)
- [Security Policy](https://github.com/ribato22/MultiWA/blob/main/SECURITY.md)

---

Made with ❤️ by the MultiWA Community
