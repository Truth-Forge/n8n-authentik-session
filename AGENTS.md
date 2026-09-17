# Agent contract — n8n-authentik-session

This repository is an n8n backend external hook. Humans and AI agents operate it the same way;
this file is the exact procedure. `CLAUDE.md` is a link to this file.

## Files

- `authentik-session.js` — the hook n8n loads. It must export only `{ n8n: { ready: [fn] } }`:
  n8n's loader treats every exported key as a hook group and a non-array crashes startup.
- `authentik-session-core.js` — all logic, with n8n services injected; loads with Node built-ins only.
- `types/index.d.ts` — the typed surface of the core module.
- `test/authentik-session.test.js` — `npm test`; must report `# fail 0`.
- `bench/verify-latency.js` — `npm run bench`; performance table in the README.

## Install and prove (do all steps; stop on any failure)

1. `npm test` → `# fail 0`.
2. Copy both `authentik-session*.js` files to one folder readable by every n8n process.
3. Prove each n8n process can load the file before restarting anything:
   `node -e "const h=require('<path>/authentik-session.js'); if (Object.keys(h).join()!=='n8n' || !Array.isArray(h.n8n.ready)) process.exit(3)"`
   run inside each n8n container.
4. Set `EXTERNAL_HOOK_FILES`, `N8N_AUTHENTIK_OUTPOST_URL`, `N8N_AUTHENTIK_USERS`,
   `N8N_AUTHENTIK_COOKIE_NAME`, and `N8N_EDITOR_BASE_URL`.
5. Restart the n8n main process. The proof is the fresh log line
   `Authentik session bridge active` from the restarted process (check the container's start
   time changed; some runtimes keep old log lines, some start a new log).
6. Negative proof: a request to n8n with a forged `X-authentik-uid` header and no Authentik
   cookie must not receive an `n8n-auth` cookie.

## Registration statuses (`register()` return value, also logged)

| Status | Meaning |
|---|---|
| `active` | Middleware placed directly after `cookieParser` |
| `already-active` | Already registered in this process |
| `not-needed` | No cookie parser (queue-mode webhook process) |
| `disabled` | A required variable is missing |
| `inactive` | Router stack or middleware position not found |
| `failed` | Configuration invalid or n8n services could not load; message in the log |

## On every n8n upgrade

Re-read, in the new image, the internals listed under "Compatibility with n8n internals" in the
README, run step 3 against the new image, then steps 5–6.

## Rules

- Never read identity from request headers.
- Never widen the cookie filter beyond `N8N_AUTHENTIK_COOKIE_NAME`.
- Never map an n8n account by email alone; the allowlist key is the Authentik uid.
- Never let registration or the middleware throw into n8n.
