# n8n-authentik-session

Sign users into [n8n](https://n8n.io) straight from their
[Authentik](https://goauthentik.io) session. When n8n sits behind Authentik
forward auth, people still meet n8n's own email-and-password page after
Authentik has already signed them in. This n8n backend hook closes that gap:
Authentik signs the person in, n8n opens the editor.

It never trusts identity headers. On a page load without an n8n session, it
takes the browser's Authentik session cookie, asks the Authentik outpost
whether that session is live (the same `auth/nginx` call your reverse proxy
makes), maps the returned Authentik user id through an explicit allowlist to
one n8n account, and issues n8n's own session cookie with n8n's own
`AuthService`.

## How it works

1. A request reaches n8n through a reverse proxy that already enforces Authentik
   forward auth for the n8n host.
2. If the request already has a valid n8n session, n8n handles it as usual.
3. Otherwise the hook forwards only the named Authentik session cookie to
   `<outpost>/outpost.goauthentik.io/auth/nginx` with the n8n `Host` and
   `X-Original-URL`.
4. On `200`, it reads `X-authentik-uid`, looks the uid up in
   `N8N_AUTHENTIK_USERS`, loads that n8n account, and issues the `n8n-auth`
   cookie for it, bound to the browser id. Anything else leaves n8n's own
   sign-in page in place.

Webhooks, forms, the public API, MCP endpoints, health, metrics, and static
assets are never touched.

## Security model

- **Headers are never trusted.** `X-authentik-*` request headers can be forged
  by anyone who can reach n8n without the proxy. Identity comes only from the
  outpost's answer.
- **An email address is never enough.** The n8n owner can run code on the n8n
  host. Only Authentik user ids you list are accepted, each mapped to exactly
  one n8n account. A different Authentik user with the same email is refused.
- **Use a single-application provider for n8n.** A domain-level provider's
  cookie is sent to every application under the domain. A single-application
  provider's cookie is host-only, and the hook forwards only that one cookie by
  name. Authentik's outpost matches an exact external host before any
  domain-level provider, so adding one for n8n changes nothing else.
- **Failures fail closed.** Timeouts, outpost errors, unknown users, disabled
  accounts, and hook errors all leave n8n's sign-in page in place, are logged,
  and never stop n8n from starting.
- Sign-out: signing out of n8n alone signs you straight back in, because your
  Authentik session is still live. Sign out at Authentik.

## Requirements

| Component | Verified with |
|---|---|
| n8n | 2.32.7 and 2.39.7 (self-hosted, regular and queue mode) |
| Authentik | 2026.5.6, proxy provider in **Forward auth (single application)** mode |
| Reverse proxy | nginx / NGINX Proxy Manager with Authentik's nginx forward-auth configuration |
| Node.js (tests only) | 20 or newer |

The n8n process must be able to reach the Authentik outpost over HTTP(S).

## Quickstart

### 1. Authentik: give n8n its own provider

In the Authentik admin interface:

1. **Applications → Providers → Create → Proxy Provider.** Mode **Forward auth
   (single application)**, external host `https://n8n.example.com`.
2. **Applications → Create** an application for that provider. Bind the group
   that may use n8n (Policy / Group / User Bindings).
3. **Outposts →** edit the outpost that serves your proxy (for example the
   embedded outpost) and add the provider.

### 2. Reverse proxy: standard Authentik forward auth for the n8n host

Use Authentik's nginx configuration for the n8n server block, with the sign-in
redirect on the n8n host itself. See
[`examples/nginx-forward-auth.conf`](examples/nginx-forward-auth.conf).

### 3. Collect two values

The provider's **session cookie name** is `authentik_proxy_` plus the first
eight hex characters of the SHA-256 of its client id:

```bash
CLIENT_ID='<the provider client id>'
printf 'authentik_proxy_%s\n' "$(printf '%s' "$CLIENT_ID" | shasum -a 256 | cut -c1-8)"
```

Each allowed user's **Authentik uid** is the `uid` field from the API:

```bash
curl -s -H "Authorization: Bearer $AUTHENTIK_TOKEN" \
  "https://auth.example.com/api/v3/core/users/?username=alex" | jq -r '.results[0].uid'
```

### 4. Install the hook where n8n can read it

The hook is two files with no dependencies. Put them in a folder n8n can read,
for example the n8n home volume:

```bash
mkdir -p ~/.n8n/hooks && cd ~/.n8n/hooks
for f in authentik-session.js authentik-session-core.js; do
  curl -fsSLO "https://raw.githubusercontent.com/Truth-Forge/n8n-authentik-session/v0.1.2/$f"
done
```

With npm, download the release tarball and install it as a local file (npm 12 refuses
`github:` and remote-URL sources by default: `allow-git` and `allow-remote` are `"none"`):

```bash
mkdir -p /tmp/n8n-authentik-session && cd /tmp/n8n-authentik-session
curl -fsSLO https://github.com/Truth-Forge/n8n-authentik-session/releases/download/v0.1.2/n8n-authentik-session-0.1.2.tgz
npm install ./n8n-authentik-session-0.1.2.tgz
cp node_modules/n8n-authentik-session/authentik-session*.js ~/.n8n/hooks/
```

In the official Docker image, `~/.n8n` is `/home/node/.n8n`.

### 5. Configure n8n

| Variable | Example | Meaning |
|---|---|---|
| `EXTERNAL_HOOK_FILES` | `/home/node/.n8n/hooks/authentik-session.js` | Loads the hook ([n8n external hooks](https://docs.n8n.io/deploy/host-n8n/configure-n8n/external-hooks)) |
| `N8N_AUTHENTIK_OUTPOST_URL` | `http://authentik-server:9000` | Where n8n reaches the Authentik outpost |
| `N8N_AUTHENTIK_USERS` | `<uid>=owner@example.com` | Comma-separated `<Authentik uid>=<n8n account email>` |
| `N8N_AUTHENTIK_COOKIE_NAME` | `authentik_proxy_1a2b3c4d` | The n8n provider's session cookie |
| `N8N_EDITOR_BASE_URL` | `https://n8n.example.com/` | Already required behind a proxy; supplies the host Authentik checks |
| `N8N_AUTHENTIK_TIMEOUT_MS` | `3000` (default) | Outpost call timeout |

The bridge stays off unless the first five are set. See
[`examples/n8n.env.example`](examples/n8n.env.example).

### 6. Restart n8n and confirm

```text
Authentik session bridge active
```

In queue mode the webhook process logs
`Authentik session bridge not needed in this process (no cookie parser)`, and
workers do not run the hook.

Open `https://n8n.example.com`: after Authentik you land in the editor, and n8n
logs `Signed in from Authentik session`.

## Troubleshooting

| Log line | Meaning | Fix |
|---|---|---|
| `Authentik session bridge disabled: set …` | A required variable is missing | Set all variables in step 5 |
| `Authentik session bridge failed to register; …` | A variable is malformed, or n8n's internals changed | Read the error text; check the compatibility list below |
| `Authentik user is not on the n8n allowlist` | Authentik accepted the session, the uid is not listed | Add `<uid>=<email>` to `N8N_AUTHENTIK_USERS` |
| `allow-listed n8n account is missing or disabled` | The mapped email has no enabled n8n account | Create or enable the n8n account |
| `session not accepted (authentik-status-401)` (debug) | The cookie is not a live session for the n8n provider | Check the cookie name and that the provider is on the outpost |
| `session not accepted (authentik-error-…)` (debug) | n8n cannot reach the outpost | Check `N8N_AUTHENTIK_OUTPOST_URL` from inside the n8n container |

Refusals are remembered for one minute per cookie, so a refused browser does not
call Authentik on every request.

## For AI agents

[`AGENTS.md`](AGENTS.md) is the operating contract: exact install check,
statuses, log lines, and what must be re-verified on an n8n upgrade.

## Compared with other approaches

| Approach | Where identity comes from | Safe when n8n is reachable without the proxy | Extra sign-in step |
|---|---|---|---|
| n8n's built-in SSO (OIDC/SAML), where enabled on your instance | n8n's own OIDC/SAML login | Yes | Click through n8n's SSO button |
| Header-trust hooks (for example the Authelia `Remote-Email` recipe) | A request header set by the proxy | No: anyone who reaches n8n directly can set the header | No |
| [`cweagans/n8n-oidc`](https://github.com/cweagans/n8n-oidc) | An OIDC flow added to n8n through hooks | Yes | Click through the added button |
| **n8n-authentik-session** | Authentik outpost verification of the session cookie, uid allowlist | Yes | No |

## Compatibility with n8n internals

The hook uses n8n internals that are not a public API. Re-verify after every n8n
upgrade:

- `dist/external-hooks.js`: every exported key is a hook group; `n8n.ready` runs
  with `this = { dbCollections }`, where `User` is the user repository.
- `dist/abstract-server.js`: `n8n.ready` is called with the server.
- `dist/server.js`: `cookieParser` is registered on `app.router.stack` before the
  authenticated routes.
- `dist/auth/auth.service.js`: `issueCookie(res, user, usedMfa, browserId)` and
  `authenticateUserByCookie(token)`.

## Performance

What the bridge adds to a request (`npm run bench`, 2,000 requests per row,
outpost stand-in on loopback, Node 22, Apple silicon):

| Request | p50 (ms) | p99 (ms) |
|---|---:|---:|
| Webhook request (skipped) | 0.000 | 0.002 |
| Editor API call with an n8n session | 0.001 | 0.003 |
| Sign-in: outpost check and session issued | 0.088 | 0.260 |

Real outpost round trip from an n8n container to Authentik on the same LAN
(200 checks): p50 1.02 ms, p99 3.53 ms. It happens only when a page load has no
valid n8n session.

## Tests

```bash
npm test
```

22 tests cover configuration, the outpost contract (200, 401, redirect, missing
uid, refused connection, timeout), forged headers, the domain-wide cookie, the
allowlist, disabled and missing accounts, stale sessions, skipped paths, failure
handling, the refusal cache, and registration placement.

## Reporting problems

Open an issue at
<https://github.com/Truth-Forge/n8n-authentik-session/issues>. For a security
issue, follow [`SECURITY.md`](SECURITY.md).
