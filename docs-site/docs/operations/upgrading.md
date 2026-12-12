---
sidebar_position: 5
title: "Upgrading"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/25-upgrading.md
---

# Upgrading

This guide moves a Docker Compose install to a newer MultiWA release, checks it, and rolls it back if needed. The commands use the production stack, `docker-compose.production.yml` ([16 - Docker Deployment](<deployment-docker.md>)). With `docker-compose.yml`, leave out `-f docker-compose.production.yml` and `COMPOSE_FILE=...`.

## Before you start

- **Find the release you run.** Compose builds the images from your checkout, so the release is the tag it is on: `git describe --tags`.
- **Read the [changelog](https://github.com/ribato22/MultiWA/blob/main/CHANGELOG.md)** from that release up to the one you move to. A release that needs a step of its own says so in its entry. For example, 2.2.0 moved uploads to a volume, and asked you to copy the files uploaded so far.
- **Pick a quiet time.** The API, the worker and the dashboard restart. WhatsApp sessions reconnect by themselves after a minute or two. The worker runs the jobs queued meanwhile once it is back.

## 1. Back up

```bash
COMPOSE_FILE=docker-compose.production.yml scripts/backup.sh
```

The set holds the database, the WhatsApp sessions, the uploads, the call recordings and `.env` ([19 - Database Backup](<database-backup.md>)). Note its stamp, such as `20261212T020000Z`: a rollback restores it.

## 2. Get the release

```bash
git fetch --tags
git checkout v2.3.0   # the release you move to
```

## 3. Rebuild and restart

```bash
docker compose -f docker-compose.production.yml up -d --build
```

This rebuilds the api, worker and admin images from the checkout, and recreates their containers. PostgreSQL and Redis keep running on their volumes. The dashboard gets `API_URL` when its image is built, so a changed `API_URL` takes effect here too.

## 4. Check the database schema

When the API starts, it applies the release's database migrations (`prisma migrate deploy`). If a migration fails, the API does not start: the container stops, and Docker restarts it.

A database created by MultiWA 2.3.0 or older has no migration history: those versions kept the schema in sync with `prisma db push` on every start. The first start of a newer release baselines it once. The first migration, `0_init`, is the schema of 2.2.0 to 2.3.0: it is recorded as applied, and the later migrations then run. A database from before 2.2.0 also lacks part of `0_init`; `prisma db push` adds that part next, and refuses a change that would drop data, such as a removed column.

```bash
docker compose -f docker-compose.production.yml logs api | grep -E "migration|baselining|older than|P3005|migrate deploy failed|db push"
```

| The log says | Then |
|---|---|
| `All migrations have been successfully applied` or `No pending migrations to apply` | The schema is right. Go on to step 5. |
| `baselining it on 0_init`, `Migration 0_init marked as applied`, then `All migrations have been successfully applied` | A database from 2.3.0 or older was baselined. This happens once. Go on to step 5. |
| `prisma migrate deploy failed; the API does not start`, or an error after `baselining it on 0_init` | Stop. The release's changelog entry says what to do. If it says nothing, roll back (below) and open an issue with the lines above that message. Do not run `prisma db push --accept-data-loss` on a production database: it deletes what the warning names. |

## 5. Check that it works

```bash
docker compose -f docker-compose.production.yml ps             # every service running, api "healthy"
curl -s https://wa.example.com/health                          # {"status":"ok",...}
curl -s https://wa.example.com/api/v1/health/ready             # 200: the API reaches PostgreSQL and Redis
```

Then sign in to the dashboard. Check on the Profiles page that each profile is connected, and send yourself a test message. A profile that asks for its QR code again was signed out by WhatsApp: scan the code from the profile's page.

## Roll back

Go back to the release you came from, and restore the backup from step 1:

```bash
git checkout v2.2.0   # the release you came from
docker compose -f docker-compose.production.yml build
COMPOSE_FILE=docker-compose.production.yml scripts/restore.sh backups/db-20261212T020000Z.dump
```

The restore stops the stack, swaps in the backed-up database, writes the files back and starts the stack again, now on the old images. Everything written to the database since the backup is replaced, including messages received meanwhile. [19 - Database Backup](<database-backup.md#restore>) has the details.

If the newer release changed no schema (step 4 said `already in sync`), the database does not need restoring. Check out the old release and run `docker compose -f docker-compose.production.yml up -d --build` again.
