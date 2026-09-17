'use strict';
// Run: npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const core = require('../authentik-session-core.js');

const EDITOR = 'https://n8n.example.com/';
const ALLOWED_UID = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
const OTHER_UID = 'a'.repeat(64);
const OWNER_EMAIL = 'owner@example.com';
const USERS = `${ALLOWED_UID}=${OWNER_EMAIL}`;
const N8N_COOKIE = 'authentik_proxy_1a2b3c4d';
const DOMAIN_COOKIE = 'authentik_proxy_9f8e7d6c';

function startStub(handler) {
  return new Promise((resolve) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url, headers: req.headers });
      handler(req, res);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, seen, url: `http://127.0.0.1:${port}` });
    });
  });
}

function configFor(outpostUrl, { timeoutMs = '500', users = USERS, cookieName = N8N_COOKIE } = {}) {
  return core.readConfig({
    N8N_AUTHENTIK_OUTPOST_URL: outpostUrl,
    N8N_EDITOR_BASE_URL: EDITOR,
    N8N_AUTHENTIK_TIMEOUT_MS: timeoutMs,
    N8N_AUTHENTIK_USERS: users,
    N8N_AUTHENTIK_COOKIE_NAME: cookieName,
  });
}

function recordingLogger() {
  const lines = [];
  const record = (level) => (message, meta) => lines.push({ level, message, meta });
  return { lines, debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') };
}

function fakeResponse() {
  const headers = {};
  return {
    getHeader: (name) => headers[name.toLowerCase()],
    setHeader: (name, value) => {
      headers[name.toLowerCase()] = value;
    },
  };
}

const owner = () => ({ id: 'u1', email: OWNER_EMAIL, disabled: false, mfaEnabled: false });
const allowListed = { uid: ALLOWED_UID, email: 'owner.identity@example.com', username: 'alex' };

function harness({ user = owner(), identity, validCookie = false, issueError, rejections } = {}) {
  const calls = { verify: 0, issue: 0, find: [], validate: 0 };
  const logger = recordingLogger();
  const middleware = core.buildMiddleware({
    config: configFor('http://127.0.0.1:9'),
    logger,
    rejections,
    userRepository: {
      findOne: async (query) => {
        calls.find.push(query);
        if (user instanceof Error) throw user;
        return user && query.where.email === user.email ? user : null;
      },
    },
    authService: {
      authenticateUserByCookie: async () => {
        calls.validate += 1;
        if (!validCookie) throw new Error('Unauthorized');
        return user;
      },
      issueCookie: (res, issuedUser, usedMfa, browserId) => {
        calls.issue += 1;
        if (issueError) throw issueError;
        Object.assign(calls, { issuedFor: issuedUser, usedMfa, browserId });
        res.setHeader('Set-Cookie', [`n8n-auth=token-for-${issuedUser.id}; Path=/; HttpOnly; Secure`]);
      },
    },
    verify: async (args) => {
      calls.verify += 1;
      calls.verifyArgs = args;
      return identity || { uid: null, reason: 'authentik-status-401' };
    },
  });
  return { middleware, calls, logger };
}

async function run(middleware, overrides = {}) {
  const req = {
    method: 'GET',
    headers: {},
    cookies: {},
    path: '/',
    originalUrl: '/',
    ...overrides,
  };
  const res = fakeResponse();
  let nextCalls = 0;
  await middleware(req, res, () => {
    nextCalls += 1;
  });
  return { req, res, nextCalls };
}

const page = (cookie, extra = {}) => ({ headers: { cookie, accept: 'text/html' }, ...extra });

test('the allowlist accepts only <64-hex uid>=<email> entries', () => {
  const users = core.parseUserMap(` ${ALLOWED_UID}=Owner@Example.com , ${OTHER_UID}=x@y.z`);
  assert.equal(users.get(ALLOWED_UID), OWNER_EMAIL);
  assert.equal(users.size, 2);
  assert.equal(core.parseUserMap('').size, 0);
  assert.throws(() => core.parseUserMap('alex=alex@example.com'), /64-hex uid/);
  assert.throws(() => core.parseUserMap(`${ALLOWED_UID}=`), /64-hex uid/);
});

test('the bridge stays off until the outpost, editor URL, allowlist, and cookie name are all set', () => {
  assert.equal(core.readConfig({}), null);
  assert.equal(configFor('http://authentik.lan:9000', { users: '' }), null);
  assert.equal(configFor('http://authentik.lan:9000', { cookieName: '' }), null);
  assert.throws(() => configFor('http://authentik.lan:9000', { cookieName: 'n8n-auth' }), /authentik_proxy_/);
  const config = configFor('http://authentik.lan:9000', { timeoutMs: '' });
  assert.equal(config.editorHost, 'n8n.example.com');
  assert.equal(config.editorOrigin, 'https://n8n.example.com');
  assert.equal(config.timeoutMs, 3000);
  assert.throws(() => configFor('ftp://nas:30140'), /http or https/);
});

test('webhooks, forms, API, health, assets, and non-path targets are never bridged; editor pages are', () => {
  for (const skipped of ['/healthz', '/metrics', '/webhook/abc', '/webhook-test/abc', '/form/x', '/api/v1/workflows', '/assets/index.js', '/schemas/x.json', '/rest/oauth2-credential/callback?code=1']) {
    assert.equal(core.shouldSkipPath(skipped), true, skipped);
  }
  for (const bridged of ['/', '/signin', '/home/workflows', '/rest/login', '/rest/settings', '/workflow/new']) {
    assert.equal(core.shouldSkipPath(bridged), false, bridged);
    assert.equal(core.isOriginFormPath(bridged), true, bridged);
  }
  for (const odd of ['http://evil/', '//evil/', '', undefined]) {
    assert.equal(core.isOriginFormPath(odd), false, String(odd));
  }
});

test('only n8n\'s own Authentik cookie is forwarded to Authentik; the domain-wide cookie is not', () => {
  assert.equal(core.authentikCookies(undefined, N8N_COOKIE), '');
  assert.equal(core.authentikCookies('n8n-auth=secret; other=1', N8N_COOKIE), '');
  assert.equal(core.authentikCookies(`${DOMAIN_COOKIE}=DOMAIN`, N8N_COOKIE), '');
  assert.equal(
    core.authentikCookies(`n8n-auth=secret; ${DOMAIN_COOKIE}=DOMAIN; ${N8N_COOKIE}=SESSION; theme=dark`, N8N_COOKIE),
    `${N8N_COOKIE}=SESSION`,
  );
  assert.equal(core.authentikCookies(`${N8N_COOKIE}=`, N8N_COOKIE), '');
});

test('an authenticated Authentik answer yields its uid, with the proxy contract headers sent', async (t) => {
  const stub = await startStub((req, res) => {
    res.writeHead(200, {
      'X-authentik-uid': ALLOWED_UID,
      'X-authentik-email': 'Owner.Identity@Example.com',
      'X-authentik-username': 'alex',
    });
    res.end();
  });
  t.after(() => stub.server.close());
  const identity = await core.verifyAuthentikSession({
    config: configFor(stub.url),
    cookies: 'authentik_proxy_80e2617e=SESSION',
    originalUrl: 'https://n8n.example.com/home/workflows',
  });
  assert.deepEqual(identity, allowListed);
  assert.equal(stub.seen[0].url, '/outpost.goauthentik.io/auth/nginx');
  assert.equal(stub.seen[0].headers.host, 'n8n.example.com');
  assert.equal(stub.seen[0].headers['x-original-url'], 'https://n8n.example.com/home/workflows');
  assert.equal(stub.seen[0].headers.cookie, 'authentik_proxy_80e2617e=SESSION');
});

test('a 401, a redirect, a 200 without uid, a refused connection, and a hang are all rejected', async (t) => {
  const answers = [
    [401, {}],
    [302, { Location: 'https://auth.example.com/' }],
    [200, { 'X-authentik-email': 'owner.identity@example.com' }],
  ];
  for (const [status, headers] of answers) {
    const stub = await startStub((req, res) => {
      res.writeHead(status, headers);
      res.end();
    });
    const identity = await core.verifyAuthentikSession({ config: configFor(stub.url), cookies: `${N8N_COOKIE}=b`, originalUrl: EDITOR });
    stub.server.close();
    assert.equal(identity.uid, null, `status ${status}`);
  }

  const refused = await core.verifyAuthentikSession({ config: configFor('http://127.0.0.1:9'), cookies: `${N8N_COOKIE}=b`, originalUrl: EDITOR });
  assert.equal(refused.uid, null);
  assert.match(refused.reason, /authentik-error/);

  const hanging = await startStub(() => {});
  t.after(() => hanging.server.close());
  const started = Date.now();
  const timedOut = await core.verifyAuthentikSession({ config: configFor(hanging.url, { timeoutMs: '200' }), cookies: `${N8N_COOKIE}=b`, originalUrl: EDITOR });
  assert.equal(timedOut.uid, null);
  assert.ok(Date.now() - started < 2000, 'timeout is honoured');
  hanging.server.closeAllConnections();

  const noCookie = await core.verifyAuthentikSession({ config: configFor(hanging.url), cookies: '', originalUrl: EDITOR });
  assert.equal(noCookie.reason, 'no-authentik-cookie');
});

test('a forged X-authentik header without an Authentik session grants nothing', async () => {
  const { middleware, calls } = harness({ identity: allowListed });
  const { nextCalls } = await run(middleware, {
    headers: { 'x-authentik-uid': ALLOWED_UID, 'x-authentik-email': OWNER_EMAIL, accept: 'text/html' },
  });
  assert.equal(nextCalls, 1);
  assert.equal(calls.verify, 0);
  assert.equal(calls.issue, 0);
});

test('the domain-wide internal Authentik cookie alone grants nothing and never reaches Authentik', async () => {
  const { middleware, calls } = harness({ identity: allowListed });
  const { nextCalls } = await run(middleware, page(`${DOMAIN_COOKIE}=valid-domain-session`));
  assert.equal(nextCalls, 1);
  assert.equal(calls.verify, 0);
  assert.equal(calls.issue, 0);
});

test('a session Authentik refuses grants nothing and is not re-checked within a minute', async () => {
  const { middleware, calls } = harness();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { nextCalls } = await run(middleware, page(`${N8N_COOKIE}=forged`));
    assert.equal(nextCalls, 1);
  }
  assert.equal(calls.verify, 1);
  assert.equal(calls.find.length, 0);
  assert.equal(calls.issue, 0);
});

test('a failure to reach Authentik is retried on the next request, not remembered', async () => {
  const { middleware, calls } = harness({ identity: { uid: null, reason: 'authentik-error-timeout' } });
  await run(middleware, page(`${N8N_COOKIE}=live`));
  await run(middleware, page(`${N8N_COOKIE}=live`));
  assert.equal(calls.verify, 2);
  assert.equal(calls.issue, 0);
});

test('an allow-listed Authentik user is signed in as the mapped n8n account, bound to the browser', async () => {
  const { middleware, calls, logger } = harness({ identity: allowListed });
  const { req, res, nextCalls } = await run(
    middleware,
    page(`${N8N_COOKIE}=live`, { originalUrl: '/home/workflows?x=1', path: '/home/workflows', browserId: 'browser-1' }),
  );
  assert.equal(nextCalls, 1);
  assert.equal(calls.issue, 1);
  assert.equal(calls.usedMfa, false);
  assert.equal(calls.browserId, 'browser-1');
  assert.deepEqual(calls.find[0], { where: { email: OWNER_EMAIL }, relations: ['role'] });
  assert.equal(calls.verifyArgs.originalUrl, 'https://n8n.example.com/home/workflows?x=1');
  assert.match(String(res.getHeader('set-cookie')), /^n8n-auth=token-for-u1/);
  assert.equal(req.cookies['n8n-auth'], 'token-for-u1', 'the same request carries the new session');
  assert.ok(logger.lines.some((line) => line.level === 'info' && line.meta.email === OWNER_EMAIL));
});

test('an Authentik user who is not allow-listed is refused even when the email matches the owner', async () => {
  const impostor = { uid: OTHER_UID, email: OWNER_EMAIL, username: 'someone' };
  const { middleware, calls, logger } = harness({ identity: impostor });
  await run(middleware, page(`${N8N_COOKIE}=other`));
  await run(middleware, page(`${N8N_COOKIE}=other`));
  assert.equal(calls.issue, 0);
  assert.equal(calls.find.length, 0);
  assert.equal(calls.verify, 1, 'refusal is cached');
  assert.equal(logger.lines.filter((line) => line.level === 'warn').length, 1, 'refusal is logged once');
});

test('an allow-listed user whose n8n account is missing or disabled is not signed in', async () => {
  for (const user of [null, { id: 'u2', email: OWNER_EMAIL, disabled: true }]) {
    const { middleware, calls, logger } = harness({ user, identity: allowListed });
    const { nextCalls } = await run(middleware, page(`${N8N_COOKIE}=live`));
    assert.equal(nextCalls, 1);
    assert.equal(calls.issue, 0);
    assert.ok(logger.lines.some((line) => line.level === 'warn'));
  }
});

test('background API calls with an n8n session do not call Authentik', async () => {
  const { middleware, calls } = harness({ identity: allowListed });
  await run(middleware, {
    originalUrl: '/rest/workflows',
    headers: { cookie: `${N8N_COOKIE}=live; n8n-auth=t`, accept: 'application/json' },
    cookies: { 'n8n-auth': 't' },
  });
  assert.equal(calls.validate, 0);
  assert.equal(calls.verify, 0);
  assert.equal(calls.issue, 0);
});

test('a page load keeps a valid n8n session and replaces a stale one from Authentik', async () => {
  const valid = harness({ validCookie: true, identity: allowListed });
  await run(valid.middleware, page(`${N8N_COOKIE}=live; n8n-auth=t`, { cookies: { 'n8n-auth': 't' } }));
  assert.equal(valid.calls.validate, 1);
  assert.equal(valid.calls.verify, 0);

  const stale = harness({ validCookie: false, identity: allowListed });
  await run(stale.middleware, page(`${N8N_COOKIE}=live; n8n-auth=old`, { cookies: { 'n8n-auth': 'old' } }));
  assert.equal(stale.calls.validate, 1);
  assert.equal(stale.calls.verify, 1);
  assert.equal(stale.calls.issue, 1);
});

test('webhook traffic and absolute-form targets are untouched even with an Authentik cookie', async () => {
  const { middleware, calls } = harness({ identity: allowListed });
  for (const originalUrl of ['/webhook/example', 'http://evil.example/', '//evil.example/']) {
    const { nextCalls } = await run(middleware, page(`${N8N_COOKIE}=live`, { originalUrl }));
    assert.equal(nextCalls, 1);
  }
  assert.equal(calls.verify, 0);
});

test('n8n refusing to issue a session, or a database failure, is logged and next() runs exactly once', async () => {
  const limit = harness({ identity: allowListed, issueError: new Error('Maximum number of users reached') });
  const first = await run(limit.middleware, page(`${N8N_COOKIE}=live`));
  assert.equal(first.nextCalls, 1);
  assert.ok(limit.logger.lines.some((line) => line.level === 'error' && /Maximum number/.test(line.meta.error)));
  assert.equal(first.req.cookies['n8n-auth'], undefined);

  const db = harness({ user: new Error('db down'), identity: allowListed });
  const second = await run(db.middleware, page(`${N8N_COOKIE}=live`));
  assert.equal(second.nextCalls, 1);
  assert.equal(db.calls.issue, 0);
  assert.ok(db.logger.lines.some((line) => line.level === 'error' && line.meta.error === 'db down'));
});

test('the refusal cache expires and stays bounded', () => {
  let clock = 0;
  const cache = core.createRejectionCache({ ttlMs: 1000, limit: 2, now: () => clock });
  cache.add(`${N8N_COOKIE}=1`);
  assert.equal(cache.has(`${N8N_COOKIE}=1`), true);
  clock = 1001;
  assert.equal(cache.has(`${N8N_COOKIE}=1`), false);
  cache.add(`${N8N_COOKIE}=2`);
  cache.add(`${N8N_COOKIE}=3`);
  cache.add(`${N8N_COOKIE}=4`);
  assert.equal(cache.has(`${N8N_COOKIE}=2`), false, 'cleared when full');
  assert.equal(cache.has(`${N8N_COOKIE}=4`), true);
});

function fakeServer(layerNames) {
  const stack = layerNames.map((name) => ({ name, handle: () => {} }));
  return {
    stack,
    server: {
      app: {
        router: { stack },
        use(fn) {
          stack.push({ name: fn.name, handle: fn });
        },
      },
    },
  };
}

const bridgeEnv = { N8N_AUTHENTIK_OUTPOST_URL: 'http://authentik.lan:9000', N8N_EDITOR_BASE_URL: EDITOR, N8N_AUTHENTIK_USERS: USERS, N8N_AUTHENTIK_COOKIE_NAME: N8N_COOKIE };
const services = () => ({ authService: {}, logger: recordingLogger() });
const context = { dbCollections: { User: {} } };

test('registration places the bridge directly after n8n\'s cookie parser, once', async () => {
  const { server, stack } = fakeServer(['query', 'browserId', 'cookieParser', 'pushHandler', 'router']);
  let loads = 0;
  const loadServices = () => {
    loads += 1;
    return services();
  };
  assert.equal(await core.register({ server, context, env: bridgeEnv, loadServices }), 'active');
  assert.deepEqual(stack.map((layer) => layer.name), ['query', 'browserId', 'cookieParser', core.MIDDLEWARE_NAME, 'pushHandler', 'router']);
  assert.equal(await core.register({ server, context, env: bridgeEnv, loadServices }), 'already-active');
  assert.equal(stack.filter((layer) => layer.name === core.MIDDLEWARE_NAME).length, 1);
  assert.equal(loads, 1);
});

test('registration leaves the webhook server and an unconfigured n8n untouched without loading n8n services', async () => {
  const silent = recordingLogger();
  const neverLoad = () => {
    throw new Error('services must not load here');
  };
  const webhook = fakeServer(['query', 'router']);
  assert.equal(await core.register({ server: webhook.server, context, env: bridgeEnv, loadServices: neverLoad, fallbackLogger: silent }), 'not-needed');
  assert.equal(webhook.stack.length, 2);

  const editor = fakeServer(['cookieParser']);
  assert.equal(await core.register({ server: editor.server, context, env: {}, loadServices: neverLoad, fallbackLogger: silent }), 'disabled');
  assert.equal(editor.stack.length, 1);
});

test('registration failures are logged and never thrown', async () => {
  const silent = recordingLogger();
  const editor = fakeServer(['cookieParser']);
  const broken = () => {
    throw new Error('cannot resolve @n8n/di');
  };
  assert.equal(await core.register({ server: editor.server, context, env: bridgeEnv, loadServices: broken, fallbackLogger: silent }), 'failed');
  assert.equal(await core.register({ server: editor.server, context, env: { ...bridgeEnv, N8N_AUTHENTIK_USERS: 'bad' }, loadServices: services, fallbackLogger: silent }), 'failed');
  assert.equal(await core.register({ server: {}, context, env: bridgeEnv, loadServices: services, fallbackLogger: silent }), 'inactive');
  assert.equal(editor.stack.length, 1);
  assert.equal(silent.lines.filter((line) => line.level === 'error').length, 3);
});

test('the hook file exposes only n8n.ready, so n8n can load it, and its ready hook never throws', async () => {
  const hook = require('../authentik-session.js');
  assert.deepEqual(Object.keys(hook), ['n8n']);
  assert.deepEqual(Object.keys(hook.n8n), ['ready']);
  assert.ok(Array.isArray(hook.n8n.ready) && hook.n8n.ready.every((fn) => typeof fn === 'function'));

  const infos = [];
  const original = console.info;
  console.info = (...args) => infos.push(args);
  try {
    const saved = process.env.N8N_AUTHENTIK_USERS;
    delete process.env.N8N_AUTHENTIK_USERS;
    await hook.n8n.ready[0].call(context, fakeServer(['cookieParser']).server);
    if (saved !== undefined) process.env.N8N_AUTHENTIK_USERS = saved;
  } finally {
    console.info = original;
  }
  assert.ok(infos.some((args) => /disabled/.test(String(args[0]))));
});
