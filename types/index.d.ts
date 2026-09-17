// Type surface for authentik-session-core.js. The hook entry (authentik-session.js) exports only
// `{ n8n: { ready: [fn] } }`, which n8n's external-hook loader requires.

export type RegistrationStatus = 'active' | 'already-active' | 'not-needed' | 'disabled' | 'inactive' | 'failed';

export interface BridgeConfig {
  outpost: URL;
  /** Authentik user uid (64 hex characters) -> n8n account email (lowercase). */
  users: Map<string, string>;
  cookieName: string;
  editorOrigin: string;
  editorHost: string;
  timeoutMs: number;
}

export type Identity =
  | { uid: string; email: string; username: string }
  | { uid: null; reason: string };

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export const AUTH_COOKIE_NAME: 'n8n-auth';
export const MIDDLEWARE_NAME: 'authentikSessionBridge';
export const AUTHENTIK_COOKIE_NAME_PATTERN: RegExp;

/** Parse `N8N_AUTHENTIK_USERS` (`<uid>=<email>[,<uid>=<email>]`). Throws on a malformed entry. */
export function parseUserMap(value: string | undefined): Map<string, string>;
/** Returns null (bridge disabled) unless every required variable is set. Throws on invalid values. */
export function readConfig(env: Record<string, string | undefined>): BridgeConfig | null;
export function shouldSkipPath(url: string | undefined): boolean;
export function isOriginFormPath(url: string | undefined): boolean;
/** Only the named Authentik cookie, formatted for a Cookie header; '' when absent. */
export function authentikCookies(cookieHeader: string | undefined, cookieName: string): string;
/** Never rejects; every failure resolves to `{ uid: null, reason }`. */
export function verifyAuthentikSession(args: { config: BridgeConfig; cookies: string; originalUrl: string }): Promise<Identity>;
export function cookieFromSetCookie(setCookie: string | string[] | undefined, name: string): string | null;
export function isNavigation(req: { method: string; headers: Record<string, unknown> }): boolean;
export function createRejectionCache(options?: { ttlMs?: number; limit?: number; now?: () => number }): {
  has(cookies: string): boolean;
  add(cookies: string): void;
};
export function buildMiddleware(options: {
  config: BridgeConfig;
  userRepository: { findOne(query: unknown): Promise<unknown> };
  authService: {
    authenticateUserByCookie(token: string): Promise<unknown>;
    issueCookie(res: unknown, user: unknown, usedMfa: boolean, browserId?: string): void;
  };
  logger: Logger;
  verify?: typeof verifyAuthentikSession;
  rejections?: ReturnType<typeof createRejectionCache>;
}): (req: unknown, res: unknown, next: () => void) => Promise<void>;
/** Never throws; the returned status is also logged. */
export function register(options: {
  server: unknown;
  context: { dbCollections: { User: unknown } };
  env: Record<string, string | undefined>;
  loadServices: () => { authService: unknown; logger: Logger };
  fallbackLogger?: Logger;
}): Promise<RegistrationStatus>;
