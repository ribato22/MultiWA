# Contributing to MultiWA

Thank you for helping make MultiWA better. This guide covers how to set up the project, how a change gets from your branch to `main`, and the checks that keep it safe to ship.

**Contents**

- [Code of Conduct](#code-of-conduct)
- [Ways to contribute](#ways-to-contribute)
- [Development setup](#development-setup)
- [Making a change](#making-a-change)
- [Checks](#checks)
- [When you change an API route](#when-you-change-an-api-route)
- [Commit messages and attribution](#commit-messages-and-attribution)
- [Coding guidelines](#coding-guidelines)
- [Project structure](#project-structure)
- [License](#license)

## Code of Conduct

Everyone who takes part in MultiWA follows the [Code of Conduct](CODE_OF_CONDUCT.md). It also explains how to report unacceptable behavior.

## Ways to contribute

- **Report a bug** with the [bug report form](https://github.com/ribato22/MultiWA/issues/new?template=bug_report.yml). Search the [existing issues](https://github.com/ribato22/MultiWA/issues) first. Include the MultiWA version, how you run it (Docker or local), the steps that cause the problem, and logs with secrets and phone numbers removed.
- **Suggest a feature** with the [feature request form](https://github.com/ribato22/MultiWA/issues/new?template=feature_request.yml). Describe the problem it solves, not only the solution.
- **Ask a question** in [GitHub Discussions](https://github.com/ribato22/MultiWA/discussions) rather than in an issue.
- **Fix a bug or improve the docs** with a pull request. For a large change, open an issue or a discussion first, so that we agree on the approach before you write the code.
- **Report a security vulnerability** privately, as [SECURITY.md](SECURITY.md) explains. Never in a public issue.

## Development setup

You need:

- Node.js 24 or newer
- pnpm 9 (`corepack enable` installs the version in `package.json`)
- Docker, for PostgreSQL 16 and Redis 7

```bash
# Fork the repository on GitHub, then clone your fork
git clone https://github.com/<your-username>/MultiWA.git
cd MultiWA

# Install dependencies (this also turns on the commit-msg hook)
pnpm install

# Configure the environment
cp .env.example .env
cp .env packages/database/.env   # the database commands read DATABASE_URL from here

# Start PostgreSQL and Redis on the ports .env.example points at (5432 and 6379)
docker compose -f docker-compose.dev.yml up -d postgres redis

# Generate the Prisma client and apply the database migrations
pnpm --filter database db:generate
pnpm --filter database db:deploy

# Build the shared packages that the API and the worker import
pnpm --filter "@multiwa/api^..." --filter "@multiwa/worker^..." build

# Start the API, the dashboard and the worker in watch mode
pnpm dev
```

| What | Where |
| --- | --- |
| Dashboard | http://localhost:3001 |
| REST API | http://localhost:3000/api/v1 |
| API reference (Swagger UI) | http://localhost:3000/api/docs |

The [development guide](docs/17-development.md) has more: per-package tests, the SDKs, and the admin end-to-end tests.

## Making a change

Every change lands through a pull request, the maintainers' own included. A repository ruleset protects `main`, and nobody bypasses it, maintainers included: it rejects direct pushes, force pushes and deleting `main`, and lets a pull request merge only when these checks pass:

- `CI result`, which passes only when every job of [`ci.yml`](.github/workflows/ci.yml) passed
- `Analyze (javascript-typescript)` and `CodeQL`
- `Dependency audit (pnpm)` and `Secret scan (gitleaks)`
- `Commit and PR policy`
- `Public boundary and API contract checks`, the Release Gate

The ruleset requires no approval, but a maintainer still reviews each pull request and merges it.

A newer push to a pull request cancels the older run of its checks. A check that fails on `main` itself opens an issue titled `main is red: <workflow>` ([`main-red-alert.yml`](.github/workflows/main-red-alert.yml)), which closes when that workflow passes on `main` again. While one is open, merge nothing that touches the same package.

1. **Branch off `main`** with a prefix that says what the change is: `feat/`, `fix/`, `docs/`, `chore/`, `refactor/` or `test/`, followed by a short slug.
2. **Keep it focused.** One logical change per pull request is easier to review and to revert.
3. **Test what you change.** Add or update tests for the behavior you change.
4. **Update the docs** in [`docs/`](docs/) when behavior changes, then run `pnpm sync:docsite`. The documentation site mirrors `docs/`, and the Release Gate fails when the two drift.
5. **Add a changelog entry** under `Unreleased` in [CHANGELOG.md](CHANGELOG.md) for anything a user or an operator would notice.
6. **Run the [checks](#checks)** and review your own diff.
7. **Open the pull request** and fill in the template. Write `Closes #123` for each issue it resolves; GitHub closes them when the pull request merges.
8. **Review and merge.** A maintainer reviews and squash-merges. The title and description become the commit message on `main`, so write them for someone reading the history later.

> [!IMPORTANT]
> **Deploying a fix?** Deploy an image built from a commit on `main`, never from a working tree. An image built from uncommitted changes works, which is what makes it dangerous: nobody can reproduce it, and the next deploy from `main` silently reverts it, with a green build and a healthy container to hide it. If a fix is urgent enough to deploy by hand, open the pull request the same day. See [Air-gapped deploy](docs/22-air-gapped-deploy.md).

## Checks

Run these before you push. CI runs the same ones.

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm check:release
```

`pnpm check:release` runs the checks below. It needs no running server and no credentials. The Release Gate ([`release-gate.yml`](.github/workflows/release-gate.yml)) runs them all on every pull request:

| Check | What it catches |
| --- | --- |
| `git diff --check` | Whitespace errors and leftover conflict markers |
| `pnpm check:public-boundary` | Private keys, merge-conflict markers and private IP addresses in tracked files |
| `pnpm check:api-contract` | Routes in the controllers that are missing from the route snapshot or from the API specification |
| `pnpm check:docsite` | A documentation site that no longer matches `docs/` (fix it with `pnpm sync:docsite`) |

If you changed the dashboard, also run its end-to-end tests. They drive the real dashboard against a fake API, so they need no database:

```bash
pnpm --filter admin test:e2e
```

## When you change an API route

If you add, rename or remove a route, or change its method, in any `apps/api/src/**/*.controller.ts`, update all of these in the same pull request:

1. **The API specification.** Add or update the row in [`docs/07-api-specification.md`](docs/07-api-specification.md), in exactly this shape:

   ```markdown
   | `METHOD` | `/path` | Short description |
   ```

   Path parameters may be written as `:id` or `{id}`.

2. **The route snapshot.** Refresh [`scripts/api-routes.snapshot.json`](scripts/api-routes.snapshot.json) from the controller decorators:

   ```bash
   pnpm check:api-contract:update
   ```

3. **Who may call it.** Every route except a `GET` carries `@Roles(...)`, and a `GET` carries it too when not every role may read it. The role classes are in [`apps/api/src/modules/auth/roles.ts`](apps/api/src/modules/auth/roles.ts), and [`scripts/api-roles.snapshot.json`](scripts/api-roles.snapshot.json) records each route's class. Refresh it and review its diff:

   ```bash
   UPDATE_ROLE_SNAPSHOT=1 pnpm --filter api test:meta
   ```

4. **The OpenAPI document.** [`docs-site/static/openapi.json`](docs-site/static/openapi.json) is the document the docs site publishes. A change to a route or to a DTO changes it; the API's e2e tests fail until it is refreshed. Refreshing it needs no database:

   ```bash
   pnpm --filter api openapi:update
   ```

Controllers with `@ApiExcludeController()`, and methods with `@ApiExcludeEndpoint()`, are left out of the public API on purpose, so they are in neither the snapshot nor the docs.

When the gate fails, its output lists the routes that are missing from the snapshot or from the docs, and the command that fixes them.

## Commit messages and attribution

Write [Conventional Commits](https://www.conventionalcommits.org/): `type(scope): summary`, for example `fix(engine): resolve canonical group id before sending`. Common types are `feat`, `fix`, `docs`, `test`, `refactor` and `chore`. Mark a breaking change with `!`, as in `feat!: …`.

**Attribution names people.** Credit human contributors only. Do not add co-author trailers or "produced by" footers that name a code-generation tool, in commit messages or in the pull request description. `pnpm install` sets up a `commit-msg` hook that checks this, and CI checks the pull request description too, because the squash merge uses it as the commit message. Trailers for human co-authors are welcome and never blocked.

## Coding guidelines

- **Follow the code around you.** Write TypeScript, and reuse the patterns, helpers and components already in the app you are changing.
- **API:** keep the flow controller → service → database, engine or queue. Work that is slow or must survive a restart belongs in the worker's queues.
- **Tenants:** every query stays inside its organization and workspace. `pnpm --filter api test:meta` checks that each route is covered by the tenant and role guards.
- **WhatsApp:** go through the engine adapters in [`packages/engines`](packages/engines), never straight to whatsapp-web.js.
- **Dashboard:** use Next.js, Tailwind CSS, Radix UI and lucide icons, and the shared components in [`apps/admin/src/components`](apps/admin/src/components).
- **Configuration:** read settings and secrets from environment variables. Never commit `.env` files, credentials, real phone numbers, customer data, or screenshots of real chats. The README screenshots use made-up data from [`apps/admin/e2e/readme-screenshots.spec.ts`](apps/admin/e2e/readme-screenshots.spec.ts).
- **Logs:** remove line breaks from every value a user controls before you log it, with `.replace(/[\r\n]/g, '')`. CodeQL flags log lines that skip this.
- **Formatting:** `pnpm format` runs Prettier.

## Project structure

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
│   ├── engine-runtime/    # Shared engine helpers (ack status, media, send gate)
│   ├── sdk/               # TypeScript SDK (@multiwa/sdk)
│   ├── sdk-python/        # Python SDK (multiwa)
│   ├── sdk-php/           # PHP SDK (multiwa/multiwa-php)
│   ├── n8n-nodes-multiwa/ # n8n community node
│   ├── chatwoot-bridge/   # Chatwoot integration
│   └── wordpress-plugin/  # WordPress contact-form plugin
├── plugins/               # Plugins loaded at runtime
├── docker/                # Dockerfiles and the Nginx reverse-proxy config
├── docs/                  # Documentation, mirrored into docs-site/
├── docs-site/             # Docusaurus documentation site
└── scripts/               # Release Gate scripts and other tools
```

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
