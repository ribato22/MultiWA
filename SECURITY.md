# Security Policy

MultiWA holds WhatsApp sessions, messages and customer data, so security reports come first for us. Thank you for helping keep MultiWA and the people who run it safe.

**Contents**

- [Supported versions](#supported-versions)
- [Reporting a vulnerability](#reporting-a-vulnerability)
- [What happens next](#what-happens-next)
- [Scope](#scope)
- [Safe harbor](#safe-harbor)
- [Hardening a self-hosted server](#hardening-a-self-hosted-server)
- [How MultiWA protects your data](#how-multiwa-protects-your-data)

## Supported versions

Security fixes ship in a new release of the latest version. Upgrade to receive them.

| Version | Supported |
| --- | --- |
| 2.x | ✅ Yes |
| < 2.0 | ❌ No |

Published advisories are listed under [Security advisories](https://github.com/ribato22/MultiWA/security/advisories).

## Reporting a vulnerability

> [!CAUTION]
> Do not report a vulnerability in a public issue, discussion or pull request.

Report it privately on GitHub: **[Report a vulnerability](https://github.com/ribato22/MultiWA/security/advisories/new)**. Only the maintainers can read the report, and we can work on the fix together in a private fork.

Please include as much as you can:

- the affected version or commit, and how MultiWA runs (Docker or local)
- the kind of issue, for example an authentication bypass, access across organizations, injection or SSRF
- the steps to reproduce it, or a proof of concept
- the impact: what an attacker could read, change or do
- a fix, if you have one in mind

Leave real customer data, phone numbers and message content out of the report.

## What happens next

| Step | Target time |
| --- | --- |
| We acknowledge your report | Within 48 hours |
| We confirm the issue and rate its severity | Within 7 days |
| We release a fix, critical issues first | Within 30 days |

We keep you updated while we work on it. When the fix is out, we publish a GitHub security advisory and credit you by name, unless you prefer to stay anonymous.

Please keep the details private until the fix is released, or for 90 days after your report, whichever comes first. If a fix needs longer, we will tell you why and agree on a new date with you.

## Scope

**In scope:** the code in this repository. That is the API, the dashboard, the worker, the WhatsApp engine adapters, the SDKs, the n8n node, the WordPress plugin, the Chatwoot bridge, the container images, and the Docker and deployment templates.

**Out of scope:**

- Servers that other people run. Test only on an installation of your own.
- WhatsApp itself, and upstream projects such as whatsapp-web.js. Report those to their maintainers. We are glad to help coordinate when MultiWA is affected.
- WhatsApp blocking or logging out a number. This is a known risk of connecting through WhatsApp Web, as the [README](README.md) explains.
- Attacks that already need root on the server or the secrets in its `.env` file.
- A setting that the operator controls and the docs already cover, such as `/metrics` reachable without a firewall.
- Scanner output without a demonstrated impact, and outdated dependencies with no path that MultiWA reaches. Dependabot tracks those in the open.

## Safe harbor

We will not take legal action against you for security research on MultiWA that is done in good faith and follows this policy, which means that you:

- test only on an installation that you own, or have permission to test
- do not read, change or keep data that is not yours, and stop as soon as you reach any
- do not send spam or messages to numbers you do not own, and do not degrade a service
- report the issue privately and give us a reasonable time to fix it

## Hardening a self-hosted server

Before you go live:

- **Replace every default secret.** Start from `.env.production.example`. Generate `JWT_SECRET` and `JWT_REFRESH_SECRET` with `openssl rand -base64 32`, and `ENCRYPTION_KEY` with `openssl rand -hex 32`. Set strong values for `DB_PASSWORD` and `REDIS_PASSWORD`.
- **Back up `ENCRYPTION_KEY`.** It encrypts secrets stored in the settings. Without it, they cannot be read back.
- **Use HTTPS only,** through the bundled Nginx configuration or your own reverse proxy.
- **Limit who can reach what.** Set `CORS_ORIGINS` to your dashboard's address. Keep PostgreSQL, Redis and the `/metrics` endpoints on a private network or behind a firewall.
- **Keep sign-up closed.** With `ALLOW_REGISTRATION=false`, only the first account can sign itself up. After that, an owner or admin adds people.
- **Protect accounts.** Turn on two-factor sign-in for every owner and admin, and give each person the lowest role that lets them work: viewer, member, admin or owner.
- **Back up and test a restore** of PostgreSQL and the WhatsApp session data. See [Database backup](docs/19-database-backup.md).
- **Stay current.** Watch this repository's releases and advisories, and upgrade promptly.
- **Verify the images you deploy.** Release images are signed with cosign and carry build provenance:

  ```bash
  cosign verify ghcr.io/ribato22/multiwa-api:latest \
    --certificate-identity-regexp 'https://github.com/ribato22/MultiWA/.*' \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
  gh attestation verify oci://ghcr.io/ribato22/multiwa-api:latest --owner ribato22
  ```

## How MultiWA protects your data

- **Passwords** are hashed with bcrypt. **API keys** are stored only as SHA-256 hashes.
- **Secrets in the settings** (S3 and SMTP credentials, and the customer lookup's secret) are encrypted at rest with AES-256-GCM under `ENCRYPTION_KEY`.
- **Access control:** every route checks the caller's role (owner, admin, member or viewer) and keeps data inside its organization. A test in CI fails when a route is missing either check.
- **Webhooks** are signed with HMAC-SHA256 in the `X-MultiWA-Signature` header, so that your service can verify that a request came from your MultiWA server.
- **Call recordings** are private to owners and admins, and every play, download and delete is written to the audit log.
- **Error reports** go to Sentry only when you set `SENTRY_DSN`, and phone numbers, chat IDs and email addresses are replaced before they are sent.
- **The code and its dependencies** are checked in CI by CodeQL, gitleaks secret scanning, `pnpm audit` and Dependabot. Release images ship with an SBOM and build provenance.

### Advisories we accept

A high or critical `pnpm audit` advisory fails CI, except these. Each has no fixed version that MultiWA can use, and no path that takes input from outside. They are listed in `package.json` under `pnpm.auditConfig.ignoreGhsas`.

| Advisory | Package | Why it does not apply |
| --- | --- | --- |
| GHSA-jmr9-qjv8-65gv, GHSA-7pqw-9j4j-h8q3 | extract-zip 2.0.1, through puppeteer | It only unpacks the Chrome archive that puppeteer downloads from Google when it is installed, never a file a user sends. The images skip that download (`PUPPETEER_SKIP_DOWNLOAD=true`) and use the system Chromium. No version is fixed. |
| GHSA-mrhx-c7xc-m3w5 | zod 3.25.76, through puppeteer's chromium-bidi | chromium-bidi validates WebDriver BiDi messages. MultiWA drives Chromium over CDP, and the messages would come from that local browser anyway. Only zod 4 is fixed, and chromium-bidi needs zod 3. |
