---
sidebar_position: 2
title: "Development"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/17-development.md
---

# Development Guide

## Setup Development Environment

```bash
# Clone repository
git clone https://github.com/ribato22/multiwa.git
cd multiwa

# Install dependencies
pnpm install

# Setup environment
cp .env.example .env
# The database commands run in packages/database and read DATABASE_URL from the .env there
cp .env packages/database/.env

# Start PostgreSQL and Redis on the ports .env.example points at (5432 and 6379)
docker compose -f docker-compose.dev.yml up -d postgres redis

# Generate the Prisma client, then apply the database migrations
pnpm --filter database db:generate
pnpm --filter database db:deploy

# Build the shared packages that the API and the worker import
pnpm --filter "@multiwa/api^..." --filter "@multiwa/worker^..." build

# Start development servers
pnpm dev
```

---

## Project Structure

```text
MultiWA/
├── apps/
│   ├── api/               # NestJS + Fastify REST API, Socket.IO, WhatsApp engine host
│   ├── admin/             # Next.js dashboard
│   └── worker/            # BullMQ worker: webhooks, queued sends, scheduled jobs
├── packages/
│   ├── core/              # Shared types and utilities
│   ├── database/          # Prisma schema and client
│   ├── engines/           # WhatsApp engine adapters (whatsapp-web.js, Baileys, mock)
│   ├── engine-runtime/    # The engine manager and its helpers, shared by the API and the worker
│   ├── sdk/               # TypeScript SDK (@multiwa/sdk)
│   ├── sdk-python/        # Python SDK (multiwa)
│   ├── sdk-php/           # PHP SDK (multiwa/multiwa-php)
│   ├── n8n-nodes-multiwa/ # n8n community node
│   ├── chatwoot-bridge/   # Chatwoot integration
│   └── wordpress-plugin/  # WordPress contact-form plugin
├── plugins/               # Plugins loaded at runtime
├── docker/                # Dockerfiles, and the Caddy and nginx reverse-proxy configs
├── docs/                  # Documentation, mirrored into docs-site/
├── docs-site/             # Docusaurus documentation site
└── scripts/               # Release Gate scripts and other tools
```

---

## Changing the Database Schema

`packages/database/prisma/schema.prisma` is the source of truth, and each change to it ships as a migration in `packages/database/prisma/migrations`. After editing the schema, write the migration against your development database:

```bash
pnpm --filter database db:migrate --name add_reply_templates
```

This writes `prisma/migrations/<timestamp>_add_reply_templates/migration.sql` and applies it. Commit it with the schema change. CI applies the migrations to an empty database and fails when the result differs from `schema.prisma`, so a schema change without its migration does not merge. The API applies pending migrations when it starts.

A database that MultiWA 2.3.0 or older created with `prisma db push` is baselined on its first start ([25 - Upgrading](<upgrading.md>)): `0_init` is recorded as applied without running, and every later migration runs, data changes included. `0_init` stands for the schema those databases already have, so never change it: a change goes in a new migration.

## Adding a New Module

1. Create module directory:
```bash
mkdir -p apps/api/src/modules/myfeature
```

2. Create files:
```
myfeature/
├── dto/
│   └── index.ts
├── myfeature.controller.ts
├── myfeature.service.ts
└── myfeature.module.ts
```

3. Register in `app.module.ts`:
```typescript
import { MyFeatureModule } from './modules/myfeature/myfeature.module';

@Module({
  imports: [..., MyFeatureModule],
})
```

---

## Testing

The tests need the Prisma client generated, and the workspace packages the API and the worker use built, as CI does:

```bash
pnpm --filter database exec prisma generate
pnpm --filter "api^..." build
```

`pnpm test` runs the unit tests of every package, through Turbo. Each package has its own checks too:

```bash
# API: the unit tests with the coverage gate CI enforces, which also measures engine-runtime and the built
# engines (build them first, as above), and the tenant and role route-coverage checks
pnpm --filter api run test:cov
pnpm --filter api run test:meta

# Worker
pnpm --filter @multiwa/worker run test:cov

# TypeScript SDK
pnpm --filter @multiwa/sdk test
pnpm --filter @multiwa/sdk typecheck
```

The API's integration (e2e) suite boots the real app against PostgreSQL and Redis, and writes to both: it adds jobs to the queues and runs some of them. Give it a database and a Redis of its own.

```bash
export DATABASE_URL=postgresql://test:test@localhost:5432/multiwa_test REDIS_URL=redis://localhost:6379
pnpm --filter database exec prisma migrate deploy
JWT_SECRET=test JWT_REFRESH_SECRET=test ENCRYPTION_KEY=$(openssl rand -hex 32) NODE_ENV=test ENGINE_HOST=worker \
  pnpm --filter api test:e2e
```

The Python and PHP SDKs are tested with their own tools, each from its own directory:

```bash
# packages/sdk-python (Python 3.9 or newer)
python3 -m venv .venv && .venv/bin/pip install -e '.[dev]'
.venv/bin/ruff check . && .venv/bin/mypy multiwa tests && .venv/bin/pytest -q -W error

# packages/sdk-php (PHP 8.1 or newer, Composer)
composer update
vendor/bin/phpstan analyse && vendor/bin/phpunit
```

CI runs both on every pull request, on Python 3.12 and PHP 8.4, as part of the required `CI result`. Their own workflows run every supported version (Python 3.9 to 3.13, PHP 8.1 to 8.4) when the SDK or the route snapshot changes.

### Admin end-to-end tests

The admin's tests run its real pages in your installed Google Chrome (Playwright's `chrome` channel, so nothing is downloaded) against a fake backend: REST is answered inside the browser, and realtime comes from a socket.io server the tests start. No API, database or WhatsApp runs.

```bash
pnpm --filter admin typecheck   # the app, and the tests in e2e/
pnpm --filter admin test:e2e    # every test; Playwright starts `next dev` on port 3901, and stops it after
pnpm --filter admin exec playwright test e2e/in-call.spec.ts -g "Mute silences"   # one file, one test
pnpm --filter admin exec playwright test e2e/unit                                 # the unit tests
```

- The fake API listens on `E2E_API_PORT`: 3900 by default on your machine, 3000 in CI, where the admin is built for `http://localhost:3000`. A port already in use fails the tests at once, naming the port: pick another, e.g. `E2E_API_PORT=3910 pnpm --filter admin test:e2e`.
- Pure modules (most of them in `apps/admin/src/lib/`) are tested in `apps/admin/e2e/unit/`, by the same runner, without a browser.
- `DOCS_SCREENSHOTS=1 pnpm --filter admin test:e2e e2e/docs-screenshots.spec.ts` takes the pictures of the [calls guide](<../features/calls.md>) again, into `docs/screenshots/calls/`. Look at each one, then run `pnpm sync:docsite`.
- `DOCS_SCREENSHOTS=1 pnpm --filter admin test:e2e e2e/readme-screenshots.spec.ts` takes the README pictures again, into `docs/screenshots/`, from made-up data. Look at each one before you commit it.

---

## Code Style

- **ESLint** + **Prettier** for formatting
- **Conventional Commits** for commit messages

```bash
# Lint
pnpm lint

# Format
pnpm format
```

---

## Pull Request Checklist

- [ ] Tests pass (`pnpm test`)
- [ ] Lint passes (`pnpm lint`)
- [ ] Docs updated if needed
- [ ] Conventional commit message

---

## Useful Commands

| Command | Description |
|---------|-------------|
| `pnpm dev` | Start dev servers |
| `pnpm build` | Build production |
| `pnpm --filter database db:studio` | Open Prisma Studio |
| `pnpm --filter database db:deploy` | Apply the migrations to the database |
| `pnpm --filter database db:migrate --name <change>` | After editing `schema.prisma`: write the change's migration and apply it |
| `pnpm test` | Run tests |

The `database` commands read `DATABASE_URL` from `packages/database/.env` (see the setup above), or from the environment.

---

[← Docker Deployment](<deployment-docker.md>) · [Documentation Index](<../intro.md>)
