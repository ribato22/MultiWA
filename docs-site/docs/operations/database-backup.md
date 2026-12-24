---
sidebar_position: 4
title: "Database Backup"
custom_edit_url: https://github.com/ribato22/MultiWA/edit/main/docs/19-database-backup.md
---

# Backup and Restore

A MultiWA server keeps its data in four places. `scripts/backup.sh` copies all of them for a Docker Compose install, and `scripts/restore.sh` puts a copy back.

| What | Where it lives | In a backup set |
|---|---|---|
| The database: messages, contacts, settings, users | the `postgres` service's volume | `db-<stamp>.dump` |
| WhatsApp sessions, and the secrets the api generated on its first start | `/data/sessions` in the `api` container | `files-<stamp>.tar.gz` |
| Uploaded files (with `STORAGE_TYPE=local`, the default) | `/data/media` in the `api` container | `files-<stamp>.tar.gz` |
| Call recordings (with `CALL_RECORDINGS_STORAGE=local`) | `/data/call-recordings` in the `api` container | `files-<stamp>.tar.gz` |
| Your settings | `.env` | `env-<stamp>` |

Redis is not in the set. It holds the job queues and short-lived counters, and starts empty after a restore: jobs still waiting at that moment are not run.

Keep the files and the database together. Some values in the database are stored encrypted with `ENCRYPTION_KEY`: the S3 and SMTP passwords in the server settings, and the customer lookup's secret. The key comes from `.env`. If `.env` does not set it, it comes from `/data/sessions/.multiwa-secrets.env`, which the api generated on its first start. Without the same key, those values cannot be read and must be entered again.

## Back up

```bash
scripts/backup.sh
```

The script runs `docker compose` in the repository's folder, so you can start it from any folder. With another compose file, set `COMPOSE_FILE` the way `docker compose` reads it:

```bash
COMPOSE_FILE=docker-compose.production.yml scripts/backup.sh
```

| Setting | Default | |
|---|---|---|
| `BACKUP_DIR` | `backups/` in the repository | Where the sets go |
| `KEEP` | `7` | How many complete sets to keep, newest first |

What the script does:

- **It dumps the database under its real name.** It takes the user and database name from the `postgres` container's own settings. It does not assume `multiwa`, so a renamed database is backed up too.
- **It reads every file back before keeping it.** Each file is written as `.partial`. It gets its name only after `pg_restore` has read the whole dump and `tar` the whole archive.
- **A failed run changes nothing.** It exits non-zero, deletes what it wrote, and leaves the old sets in place. Old sets are deleted only after a new one is complete.
- **It checks for room first.** It stops before starting when the disk has less free space than twice the last set.
- **It leaves out Chrome's caches.** Most of a WhatsApp Web session's size is Chrome's caches, which Chrome rebuilds.
- **Only the owner can read a set.** It holds every message, the sessions and the keys, so the files are created with mode `600`.

### Every night

```bash
# crontab -e, as a user that can run docker
0 2 * * * /srv/multiwa/scripts/backup.sh >> /var/log/multiwa-backup.log 2>&1
```

A failed run exits non-zero, and cron mails its output when `MAILTO` is set.

Each complete set also writes its time to `.last-backup` in the api's sessions directory, and the API watches it. Once the newest set is over 26 hours old, the owners and admins of the server's oldest organization get a notification in the dashboard, and the numbers set for its profiles' [quiet-profile alarm](<configuration-reference.md#quiet-profile-alarm>) a WhatsApp message, once a day until a set completes. If you back up less often than every night, set [`BACKUP_ALERT_HOURS`](<configuration-reference.md#backup_alert_hours>).

The API also reports the time as `multiwa_backup_last_success_timestamp_seconds`, and the sample alert `MultiWABackupStale` fires when the newest set is over 26 hours old ([Monitoring](<monitoring.md>)).

### Off the server

A set on the server's disk is lost with that disk. Copy `BACKUP_DIR` to another machine after each run, for example with `rsync`, `restic` or `rclone`.

## Restore

```bash
scripts/restore.sh backups/db-20261210T020000Z.dump
```

It needs the set's `files-<stamp>.tar.gz` next to the dump. With another compose file, set `COMPOSE_FILE` as for the backup.

It runs these steps:

1. Stops the stack.
2. Restores the dump into a new database.
3. Swaps the new database in. The database it replaces is renamed `<name>_before_<time>`.
4. Writes the files back over the volumes.
5. Starts the stack.

If a step fails, it stops there and leaves the stack stopped. A database is swapped in only once its restore is complete.

- **Since the backup.** Everything written to the database since the backup is replaced. Files created since then stay: tar writes over the volumes and deletes nothing. For an exact copy, restore onto empty volumes, such as a new server.
- **The database it replaced** stays until you drop it, for example: `docker compose exec postgres dropdb -U multiwa multiwa_before_20261211093000`.
- **`.env`** is left as it is. On a new server, copy the set's `env-<stamp>` to `.env` before you restore.
- **WhatsApp may need its QR code again.** WhatsApp can sign out a linked device whose session went back in time. If a profile asks for its QR code, scan it again from the profile's page.

Try a restore now and then, on another machine or on a copy of the stack. A backup is only proven once it has been restored. `bash scripts/backup.test.sh` checks the scripts themselves against a throwaway stack.

## A database outside Docker

For a managed or separate PostgreSQL, use its own backups, or:

```bash
pg_dump -Fc -h db.example.com -U multiwa -d multiwa -f multiwa.dump
# Restore into a new, empty database:
pg_restore --no-owner -h db.example.com -U multiwa -d multiwa_restored multiwa.dump
```

Back up `/data` in the api container and `.env` with it, as in the table above.
