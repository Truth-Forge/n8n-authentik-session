'use strict';
/**
 * Logic for the n8n Authentik session bridge.
 *
 * Everything n8n-specific (AuthService, the user repository, the logger, the
 * Express router) is injected, so this file loads with Node built-ins only and
 * is tested with `node --test` without an n8n installation.
 */

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');

const AUTH_COOKIE_NAME = 'n8n-auth';
const MIDDLEWARE_NAME = 'authentikSessionBridge';

/**
 * Authentik names a proxy provider's session cookie `authentik_proxy_` plus the first eight
 * hex characters of SHA-256(client id). n8n has its own single-application provider, so only
 * that provider's host-only cookie is accepted; the domain-wide internal cookie is not.
 */
const AUTHENTIK_COOKIE_NAME_PATTERN = /^authentik_proxy_[0-9a-f]{8}$/;

/**
 * Paths that never belong to an interactive editor session. Webhooks, forms,
 * the public API, health, metrics, and static assets keep their own auth.
 */
const SKIP_PATH = new RegExp(
  '^/(?:' +
    [
      'healthz',
      'metrics',
      'webhook(?:-test|-waiting)?/',
      'form(?:-test|-waiting)?/',
      'mcp(?:-test)?/',
      'api/v\\d+/',
      'assets/',
      'static/',
      'icons/',
      'types/',
      'schemas/',
      'favicon',
      'rest/oauth[12]-credential/callback',
    ].join('|') +
    ')',
);

const DEFAULT_TIMEOUT_MS = 3000;
const REJECTION_TTL_MS = 60_000;
const REJECTION_CACHE_LIMIT = 1000;

/**
 * Parse `N8N_AUTHENTIK_USERS`: comma-separated `<authentik uid>=<n8n account email>`.
 * The Authentik uid is the user's immutable identifier; email is never trusted
 * on its own to choose an n8n account.
 */
function parseUserMap(value) {
  const users = new Map();
  for (const entry of String(value || '').split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf('=');
    const uid = separator > 0 ? trimmed.slice(0, separator).trim() : '';
    const email = separator > 0 ? trimmed.slice(separator + 1).trim().toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(uid) || !email.includes('@')) {
      throw new Error(`N8N_AUTHENTIK_USERS entry is not <64-hex uid>=<email>: ${JSON.stringify(trimmed)}`);
    }
    users.set(uid, email);
  }
  return users;
}

/**
 * Read bridge configuration from the environment.
 * Returns null when the bridge is not configured, which leaves n8n unchanged.
 */
function readConfig(env) {
  const outpostUrl = (env.N8N_AUTHENTIK_OUTPOST_URL || '').trim();
  const editorBaseUrl = (env.N8N_EDITOR_BASE_URL || '').trim();
  const users = parseUserMap(env.N8N_AUTHENTIK_USERS);
  const cookieName = (env.N8N_AUTHENTIK_COOKIE_NAME || '').trim();
  if (!outpostUrl || !editorBaseUrl || users.size === 0 || !cookieName) return null;
  if (!AUTHENTIK_COOKIE_NAME_PATTERN.test(cookieName)) {
    throw new Error(`N8N_AUTHENTIK_COOKIE_NAME must look like authentik_proxy_<8 hex>, got ${JSON.stringify(cookieName)}`);
  }
  const editor = new URL(editorBaseUrl);
  const outpost = new URL(outpostUrl);
  if (outpost.protocol !== 'http:' && outpost.protocol !== 'https:') {
    throw new Error(`N8N_AUTHENTIK_OUTPOST_URL must be http or https, got ${outpost.protocol}`);
  }
  const timeout = Number.parseInt(env.N8N_AUTHENTIK_TIMEOUT_MS || '', 10);
  return {
    outpost,
    users,
    cookieName,
    editorOrigin: editor.origin,
    editorHost: editor.host,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
  };
}

/** True when the request path is outside the interactive editor session. */
function shouldSkipPath(url) {
  return SKIP_PATH.test(typeof url === 'string' ? url : '');
}

/** Only origin-form targets ("/path") are bridged; absolute-form and "//" are not. */
function isOriginFormPath(url) {
  return typeof url === 'string' && url.startsWith('/') && !url.startsWith('//');
}

/**
 * Return only n8n's own Authentik session cookie from a Cookie header, so no n8n,
 * domain-wide, or unrelated cookie is ever sent to Authentik.
 */
function authentikCookies(cookieHeader, cookieName) {
  if (typeof cookieHeader !== 'string' || cookieHeader === '' || !cookieName) return '';
  return cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${cookieName}=`) && part.length > cookieName.length + 1)
    .join('; ');
}

/**
 * Ask the Authentik outpost whether these cookies are a live session, using
 * the nginx forward-auth contract the reverse proxy itself uses.
 *
 * Resolves to { uid, email, username } for an authenticated session, or
 * { uid: null, reason } for every other outcome (401, error, timeout).
 */
function verifyAuthentikSession({ config, cookies, originalUrl }) {
  return new Promise((resolve) => {
    if (!cookies) {
      resolve({ uid: null, reason: 'no-authentik-cookie' });
      return;
    }
    const target = new URL('/outpost.goauthentik.io/auth/nginx', config.outpost);
    const client = target.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const request = client.request(
      target,
      {
        method: 'GET',
        headers: {
          Host: config.editorHost,
          'X-Original-URL': originalUrl,
          Cookie: cookies,
          Accept: 'application/json',
        },
        timeout: config.timeoutMs,
      },
      (response) => {
        response.resume();
        if (response.statusCode !== 200) {
          finish({ uid: null, reason: `authentik-status-${response.statusCode}` });
          return;
        }
        const uid = String(response.headers['x-authentik-uid'] || '').trim();
        const email = String(response.headers['x-authentik-email'] || '').trim().toLowerCase();
        const username = String(response.headers['x-authentik-username'] || '').trim();
        if (!uid) {
          finish({ uid: null, reason: 'authentik-no-uid' });
          return;
        }
        finish({ uid, email, username });
      },
    );
    request.on('timeout', () => {
      request.destroy(new Error('timeout'));
    });
    request.on('error', (error) => {
      finish({ uid: null, reason: `authentik-error-${error.message}` });
    });
    request.end();
  });
}

/** Extract a named cookie value from a response's Set-Cookie header(s). */
function cookieFromSetCookie(setCookie, name) {
  const values = Array.isArray(setCookie) ? setCookie : setCookie ? [String(setCookie)] : [];
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const first = values[index].split(';')[0];
    const separator = first.indexOf('=');
    if (separator > 0 && first.slice(0, separator).trim() === name) {
      return decodeURIComponent(first.slice(separator + 1).trim());
    }
  }
  return null;
}

/** A top-level page load, as opposed to the editor's background API calls. */
function isNavigation(req) {
  return req.method === 'GET' && String(req.headers.accept || '').includes('text/html');
}

/**
 * Remembers recently refused Authentik sessions so a signed-out page does not
 * call Authentik and the database on every background request, and so each
 * refusal is logged once rather than on every request.
 */
function createRejectionCache({ ttlMs = REJECTION_TTL_MS, limit = REJECTION_CACHE_LIMIT, now = Date.now } = {}) {
  const entries = new Map();
  const keyFor = (cookies) => crypto.createHash('sha256').update(cookies).digest('hex');
  return {
    has(cookies) {
      const key = keyFor(cookies);
      const expiresAt = entries.get(key);
      if (expiresAt === undefined) return false;
      if (expiresAt <= now()) {
        entries.delete(key);
        return false;
      }
      return true;
    },
    add(cookies) {
      if (entries.size >= limit) entries.clear();
      entries.set(keyFor(cookies), now() + ttlMs);
    },
  };
}

/**
 * Express middleware that turns a verified, allow-listed Authentik session into
 * an n8n session. It always calls `next()` exactly once.
 */
function buildMiddleware({
  config,
  userRepository,
  authService,
  logger,
  verify = verifyAuthentikSession,
  rejections = createRejectionCache(),
}) {
  async function bridge(req, res) {
    const url = req.originalUrl || req.url;
    if (!isOriginFormPath(url) || shouldSkipPath(url)) return;
    const cookies = authentikCookies(req.headers.cookie, config.cookieName);
    if (!cookies) return;

    const existing = req.cookies && req.cookies[AUTH_COOKIE_NAME];
    if (existing) {
      // Background API calls with a session go straight to n8n's own checks.
      // Page loads re-check it, so a stale session is replaced from Authentik.
      if (!isNavigation(req)) return;
      try {
        await authService.authenticateUserByCookie(existing);
        return;
      } catch {
        // Stale or invalidated n8n session: fall through and re-issue.
      }
    }

    if (rejections.has(cookies)) return;
    const refuse = (message, meta) => {
      rejections.add(cookies);
      logger.warn(`Authentik session bridge: ${message}`, meta);
    };

    const identity = await verify({ config, cookies, originalUrl: `${config.editorOrigin}${url}` });
    if (!identity.uid) {
      // Remember Authentik's answers, not our failures to reach it: a timeout or
      // network error is retried on the next request.
      if (!String(identity.reason).startsWith('authentik-error')) rejections.add(cookies);
      logger.debug(`Authentik session bridge: session not accepted (${identity.reason})`);
      return;
    }

    const accountEmail = config.users.get(identity.uid);
    if (!accountEmail) {
      refuse('Authentik user is not on the n8n allowlist', {
        authentikUsername: identity.username,
        authentikUid: identity.uid,
      });
      return;
    }

    const user = await userRepository.findOne({
      where: { email: accountEmail },
      relations: ['role'],
    });
    if (!user || user.disabled) {
      refuse('allow-listed n8n account is missing or disabled', { email: accountEmail });
      return;
    }

    authService.issueCookie(res, user, Boolean(user.mfaEnabled), req.browserId);
    const token = cookieFromSetCookie(res.getHeader('set-cookie'), AUTH_COOKIE_NAME);
    if (token) {
      // Let this same request authenticate, not only the next one.
      req.cookies = { ...(req.cookies || {}), [AUTH_COOKIE_NAME]: token };
    }
    logger.info('Signed in from Authentik session', {
      email: accountEmail,
      authentikUsername: identity.username,
      path: req.path,
    });
  }

  const middleware = async function authentikSessionBridge(req, res, next) {
    try {
      await bridge(req, res);
    } catch (error) {
      logger.error('Authentik session bridge failed; continuing to n8n sign-in', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    next();
  };
  return middleware;
}

/**
 * Register the bridge on an n8n server, directly after n8n's cookie parser so
 * it runs before every authenticated route. Never throws.
 *
 * `loadServices()` returns { authService, logger } and is only called once the
 * process is known to be the editor server.
 */
async function register({ server, context, env, loadServices, fallbackLogger = console }) {
  let logger = fallbackLogger;
  try {
    const config = readConfig(env);
    if (!config) {
      logger.info(
        'Authentik session bridge disabled: set N8N_AUTHENTIK_OUTPOST_URL, N8N_EDITOR_BASE_URL, N8N_AUTHENTIK_USERS, and N8N_AUTHENTIK_COOKIE_NAME',
      );
      return 'disabled';
    }
    const app = server && server.app;
    const stack = app && app.router && app.router.stack;
    if (!Array.isArray(stack)) {
      logger.error('Authentik session bridge inactive: Express router stack not found');
      return 'inactive';
    }
    const parserIndex = stack.findIndex((layer) => layer.name === 'cookieParser');
    if (parserIndex < 0) {
      // The webhook-only server has no editor session; nothing to bridge.
      logger.info('Authentik session bridge not needed in this process (no cookie parser)');
      return 'not-needed';
    }
    if (stack.some((layer) => layer.name === MIDDLEWARE_NAME)) return 'already-active';

    const services = loadServices();
    logger = services.logger;
    const middleware = buildMiddleware({
      config,
      userRepository: context.dbCollections.User,
      authService: services.authService,
      logger,
    });
    app.use(middleware);
    const added = stack[stack.length - 1];
    if (!added || added.handle !== middleware) {
      logger.error('Authentik session bridge inactive: could not position middleware');
      return 'inactive';
    }
    stack.pop();
    stack.splice(parserIndex + 1, 0, added);
    logger.info('Authentik session bridge active', {
      outpost: config.outpost.origin,
      editor: config.editorOrigin,
      allowListedUsers: config.users.size,
    });
    return 'active';
  } catch (error) {
    logger.error('Authentik session bridge failed to register; n8n sign-in unchanged', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}

module.exports = {
  AUTH_COOKIE_NAME,
  AUTHENTIK_COOKIE_NAME_PATTERN,
  MIDDLEWARE_NAME,
  parseUserMap,
  readConfig,
  shouldSkipPath,
  isOriginFormPath,
  authentikCookies,
  verifyAuthentikSession,
  cookieFromSetCookie,
  isNavigation,
  createRejectionCache,
  buildMiddleware,
  register,
};
