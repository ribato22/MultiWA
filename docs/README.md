# MultiWA Documentation

Welcome to the MultiWA documentation. MultiWA is a free, open-source, self-hosted WhatsApp API gateway with a built-in team inbox, designed for developers who need full control over their messaging infrastructure.

> [!WARNING]
> MultiWA is not affiliated with WhatsApp or Meta. It connects through WhatsApp Web, and WhatsApp can block or log out numbers that break its terms. Use a number you can afford to lose, and follow [WhatsApp's policies](https://www.whatsapp.com/legal).

## 📚 Documentation Index

### Getting Started
- [01 - Project Overview](./01-project-overview.md) - Vision, mission, and architecture
- [02 - Requirements](./02-requirements.md) - System requirements and dependencies
- [03 - Quick Start](./03-quick-start.md) - Get up and running in 5 minutes

### Architecture
- [04 - System Architecture](./04-system-architecture.md) - Technical design and components
- [05 - Database Design](./05-database-design.md) - Prisma schema and relationships
- [06 - Engine Abstraction](./06-engine-abstraction.md) - Baileys and WhatsApp-Web.js adapters

### API Reference
- [07 - API Specification](./07-api-specification.md) - REST API endpoints
- [08 - WebSocket API](./08-websocket-api.md) - Real-time events
- [09 - Webhook Events](./09-webhook-events.md) - Event payloads

### Features
- [10 - Messaging](./10-messaging.md) - Sending messages, media, polls
- [11 - Groups](./11-groups.md) - Group management API
- [12 - Automation](./12-automation.md) - Auto-reply and flow builder
- [23 - Calls answered in the dashboard](./23-calls.md) - Agents answer WhatsApp calls in the browser; recordings and their announcement
- [24 - Customers](./24-customers.md) - The customer behind a number: IDs linked to numbers, live data from your system, notes and tags

### SDKs & Integrations
- [13 - Python SDK](./13-sdk-python.md) - Installation and usage
- [14 - PHP SDK](./14-sdk-php.md) - Installation and usage
- [15 - n8n Integration](./15-n8n-integration.md) - Workflow automation

### Deployment
- [16 - Docker Deployment](./16-deployment-docker.md) - Production setup
- [17 - Development Guide](./17-development.md) - Contributing to MultiWA

### Operations
- [18 - Configuration Reference](./18-configuration-reference.md) - Environment variables
- [19 - Database Backup](./19-database-backup.md) - Backup & restore guide
- [25 - Upgrading](./25-upgrading.md) - Moving to a newer release, checking it, and rolling back
- [Monitoring](./monitoring/README.md) - Prometheus metrics, alert rules and a Grafana dashboard

### Guides & Examples
- [20 - Examples](./20-examples.md) - End-to-end usage examples

### Releasing
- [21 - Releasing & Distribution](./21-releasing-and-distribution.md) - Release flow, publishing SDKs and Docker images
- [22 - Air-gapped Deploy](./22-air-gapped-deploy.md) - Deploying to a host with no registry access: build, verify, transfer, gate, roll back

---

## 🚀 Quick Links

- **GitHub**: [github.com/ribato22/MultiWA](https://github.com/ribato22/MultiWA)
- **Docker image (API)**: [hub.docker.com/r/ribato/multiwa-api](https://hub.docker.com/r/ribato/multiwa-api)
- **TypeScript SDK source**: [`packages/sdk`](../packages/sdk)
- **Python SDK source**: [`packages/sdk-python`](../packages/sdk-python)
- **PHP SDK source**: [`packages/sdk-php`](../packages/sdk-php)

> The TypeScript SDK is live on npm (`npm install @multiwa/sdk`), the Python SDK on PyPI (`pip install multiwa`), the PHP SDK on Packagist (`composer require multiwa/multiwa-php`), and the n8n community node on npm (`npm install n8n-nodes-multiwa`).

---

## 🆘 Support

- [Issue Tracker](https://github.com/ribato22/MultiWA/issues)
- [Discussions](https://github.com/ribato22/MultiWA/discussions)
- [Security Policy](../SECURITY.md)

---

Made with ❤️ by the MultiWA Community
