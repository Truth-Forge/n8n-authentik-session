# Changelog

## 0.1.2 — 2026-09-17

Documentation only; the hook is unchanged from 0.1.0.

- Install by downloading the two files, or by downloading the release tarball and installing it
  as a local file. npm 12 also refuses remote tarball URLs by default (`allow-remote = "none"`),
  so the 0.1.1 command failed on current npm. Both commands were run against this release.

## 0.1.1 — 2026-09-17

Documentation only; the hook is unchanged from 0.1.0.

- Install from the release tarball (or two `curl` downloads). npm 12 refuses `github:` sources by
  default (`allow-git = "none"`), so the 0.1.0 install command failed on current npm.

## 0.1.0 — 2026-09-17

First release.

- Signs allow-listed Authentik users into n8n by verifying the browser's session with the
  Authentik outpost (`/outpost.goauthentik.io/auth/nginx`); identity headers are never trusted.
- Allowlist by Authentik user uid (`N8N_AUTHENTIK_USERS`), one n8n account per uid.
- Forwards only the named single-application session cookie (`N8N_AUTHENTIK_COOKIE_NAME`).
- Issues n8n's own session cookie bound to the browser id; the same request is authenticated.
- Skips webhooks, forms, the public API, MCP, health, metrics, and static assets.
- One-minute refusal cache; network failures are retried, not cached.
- Registers directly after n8n's cookie parser; never throws during registration or requests.
- Verified against n8n 2.32.7 and 2.39.7 with Authentik 2026.5.6.
