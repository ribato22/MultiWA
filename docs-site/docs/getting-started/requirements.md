---
sidebar_position: 2
title: "Requirements"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/02-requirements.md
---

# Requirements

## System Requirements

### Minimum
| Component | Requirement |
|-----------|-------------|
| CPU | 2 cores |
| RAM | 2 GB |
| Storage | 10 GB SSD |
| OS | Ubuntu 20.04+, Debian 11+, macOS, Windows WSL2 |

### Recommended (Production)
| Component | Requirement |
|-----------|-------------|
| CPU | 4+ cores |
| RAM | 4+ GB |
| Storage | 50+ GB SSD |
| Network | Static IP, open ports 80/443 |

---

## Software Dependencies

### Runtime
- **Node.js** 20 LTS or higher
- **pnpm** 8.0+ (package manager)
- **PostgreSQL** 14+ (database)
- **Redis** 7+ (queues, and events from the worker)

### Development
- **Docker** 24+ (containerization)
- **Docker Compose** 2.24 or newer (orchestration): the compose files read `.env` with `env_file` and `required: false`, which older versions refuse
- **Git** (version control)

---

## Port Configuration

| Service | Port | Description |
|---------|------|-------------|
| API | 3001 | REST API + WebSocket |
| Admin | 3000 | Admin Dashboard |
| PostgreSQL | 5432 | Database |
| Redis | 6379 | Queues |

---

## Environment Variables

```bash
# Required
DATABASE_URL=postgresql://user:password@localhost:5432/multiwa
REDIS_URL=redis://localhost:6379
JWT_SECRET=your-32-char-jwt-secret-here

# Optional
OPENAI_API_KEY=sk-...           # For AI features
STORAGE_TYPE=local              # local | s3
S3_ENDPOINT=https://...         # If using S3: a store of your own
S3_BUCKET=multiwa-uploads
S3_REGION=ap-southeast-1
S3_ACCESS_KEY=...
S3_SECRET_KEY=...
```

---

[← Project Overview](<project-overview.md>) · [Documentation Index](<../intro.md>) · [Quick Start →](<quick-start.md>)
