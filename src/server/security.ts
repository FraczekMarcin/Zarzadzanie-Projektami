import express from 'express';
import compression from 'compression';
import crypto from 'crypto';
import { isSameOrigin } from '../utils/access.js';
import { createRateLimiter, RateLimiter } from '../utils/rateLimit.js';
import { SecurityLog } from '../utils/securityLog.js';
import {
  DEV_EMBED_FRAME_ANCESTORS,
  DUMMY_SCRYPT_HASH,
  isOriginAllowedByEmbedList,
  ServerConfig,
} from './config.js';
import { StateStore } from './state.js';
import { logger } from './logger.js';

export interface FailedLoginRec {
  attempts: number;
  blockedUntil: number;
  updatedAt: number;
}

export interface PasswordResetToken {
  email: string;
  userId: string;
  codeHash: string;
  expiresAt: number;
  attempts: number;
  verifiedTicket?: string;
}

export interface EmailResetAttempts {
  attempts: number;
  windowExpiresAt: number;
}

export interface SecurityContext {
  passwordResetRequestEmailLimiter: RateLimiter;
  passwordResetRequestIpLimiter: RateLimiter;
  passwordResetVerifyIpLimiter: RateLimiter;
  registerIpLimiter: RateLimiter;
  setupAdminIpLimiter: RateLimiter;
  adminSettingsLimiter: RateLimiter;
  smtpTestLimiter: RateLimiter;
  backupActionLimiter: RateLimiter;
  remindersPreviewLimiter: RateLimiter;
  weeklySummaryPreviewLimiter: RateLimiter;
  deviceLoginIpLimiter: RateLimiter;
  tenderWriteLimiter: RateLimiter;
  calendarFeedIpLimiter: RateLimiter;
  stateImportLimiter: RateLimiter;
  directoryBulkOpLimiter: RateLimiter;
  passwordResetTokens: Map<string, PasswordResetToken>;
  passwordResetEmailAttempts: Map<string, EmailResetAttempts>;
  isRateLimited: (account: string, clientIp: string) => boolean;
  registerFailedLogin: (account: string, clientIp: string) => void;
  resetFailedLogin: (account: string, clientIp: string) => void;
  destroy: () => void;
}

const CSRF_MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_FAILED_LOGIN_KEYS = 10000;

export function parseCookies(header?: string): Record<string, string> {
  if (!header) return {};
  const res: Record<string, string> = {};
  const items = header.split(';');
  for (const item of items) {
    const idx = item.indexOf('=');
    if (idx !== -1) {
      const k = item.slice(0, idx).trim();
      const v = item.slice(idx + 1).trim();
      try {
        res[k] = decodeURIComponent(v);
      } catch {
        res[k] = v;
      }
    }
  }
  return res;
}

export function isRequestHttps(req: express.Request): boolean {
  if (req.app.get('trust proxy')) {
    const xfp = req.headers['x-forwarded-proto'];
    const proto = Array.isArray(xfp)
      ? xfp[0]?.toLowerCase().trim()
      : typeof xfp === 'string'
      ? xfp.split(',')[0].toLowerCase().trim()
      : '';
    return Boolean(req.secure || proto === 'https');
  }
  return Boolean(req.secure);
}

function extractRequestSourceOrigin(req: express.Request): string {
  const originHeader = req.headers.origin;
  const rawOrigin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (typeof rawOrigin === 'string' && rawOrigin.trim() && rawOrigin.trim() !== 'null') {
    return rawOrigin.trim();
  }
  const refererHeader = req.headers.referer;
  const rawReferer = Array.isArray(refererHeader) ? refererHeader[0] : refererHeader;
  if (typeof rawReferer === 'string' && rawReferer.trim()) {
    try {
      return new URL(rawReferer.trim()).origin;
    } catch {
      return '';
    }
  }
  return '';
}

export function isCrossSiteHttpsRequest(
  req: express.Request,
  config?: Pick<ServerConfig, 'isProduction' | 'embedAllowedOrigins'>
): boolean {
  const xfp = req.headers['x-forwarded-proto'];
  const proto = Array.isArray(xfp)
    ? xfp[0]?.toLowerCase().trim()
    : typeof xfp === 'string'
    ? xfp.split(',')[0].toLowerCase().trim()
    : '';
  const isHttpsOrForwarded = Boolean(isRequestHttps(req) || proto === 'https');
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase().trim();
  const secFetchDest = String(req.headers['sec-fetch-dest'] || '').toLowerCase().trim();
  const looksCrossSiteOrIframe =
    isHttpsOrForwarded && (secFetchSite === 'cross-site' || secFetchDest === 'iframe');
  if (!looksCrossSiteOrIframe) {
    return false;
  }

  // W trybie deweloperskim zachowujemy dotychczasowe działanie podglądu w AI Studio bez konfiguracji.
  if (config && !config.isProduction && config.embedAllowedOrigins.length === 0) {
    return true;
  }
  if (!config || config.embedAllowedOrigins.length === 0) {
    return false;
  }

  const sourceOrigin = extractRequestSourceOrigin(req);
  return isOriginAllowedByEmbedList(sourceOrigin, config.embedAllowedOrigins);
}

export function getClientIp(req: express.Request): string {
  if (req.app.get('trust proxy')) {
    return req.ip || req.socket.remoteAddress || '127.0.0.1';
  }
  return req.socket.remoteAddress || req.ip || '127.0.0.1';
}

export const SCRYPT_CURRENT_N = 65536;
export const SCRYPT_CURRENT_R = 8;
export const SCRYPT_CURRENT_P = 2;
export const SCRYPT_KEY_LEN = 64;

export const SCRYPT_MIN_N = 1024;
export const SCRYPT_MAX_N = 131072; // 2^17
export const SCRYPT_MIN_R = 1;
export const SCRYPT_MAX_R = 32;
export const SCRYPT_MIN_P = 1;
export const SCRYPT_MAX_P = 8;
export const SCRYPT_MAX_ESTIMATED_MEM = 128 * 1024 * 1024; // 128 MiB na operację

export const SCRYPT_MAX_CONCURRENT = 2;
export const SCRYPT_QUEUE_TIMEOUT_MS = 15_000;

export function getScryptMaxmem(N: number, r: number): number {
  return 128 * N * r * 2;
}

class AsyncSemaphore {
  private active = 0;
  private readonly queue: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly timeoutMs: number
  ) {}

  acquire(): Promise<() => void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve(this.createRelease());
    }
    return new Promise((resolve, reject) => {
      const entry = {
        resolve: () => {
          clearTimeout(entry.timer);
          this.active += 1;
          resolve(this.createRelease());
        },
        reject,
        timer: setTimeout(() => {
          const idx = this.queue.indexOf(entry);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          reject(new Error('Przekroczono czas oczekiwania w kolejce operacji scrypt'));
        }, this.timeoutMs),
      };
      if (typeof entry.timer.unref === 'function') {
        entry.timer.unref();
      }
      this.queue.push(entry);
    });
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.queue.shift();
      if (next) {
        next.resolve();
      }
    };
  }
}

export function createScryptSemaphore(
  maxConcurrent: number = SCRYPT_MAX_CONCURRENT,
  timeoutMs: number = SCRYPT_QUEUE_TIMEOUT_MS
): AsyncSemaphore {
  return new AsyncSemaphore(maxConcurrent, timeoutMs);
}

const scryptSemaphore = createScryptSemaphore();

async function runWithScryptLimit<T>(fn: () => Promise<T>): Promise<T> {
  const release = await scryptSemaphore.acquire();
  try {
    return await fn();
  } finally {
    release();
  }
}

export interface ParsedScryptHash {
  isSixPart: boolean;
  N: number;
  r: number;
  p: number;
  salt: string;
  expectedBuf: Buffer;
}

function parseStrictPositiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const val = Number(raw);
  if (!Number.isSafeInteger(val) || val <= 0) return null;
  return val;
}

function isPowerOfTwo(n: number): boolean {
  return n > 0 && (n & (n - 1)) === 0;
}

export function parseScryptHash(storedHash: string): ParsedScryptHash | null {
  if (typeof storedHash !== 'string') return null;
  const parts = storedHash.split('$');
  let isSixPart = false;
  let N: number | null = null;
  let r: number | null = null;
  let p: number | null = null;
  let salt = '';
  let expectedHash = '';

  if (parts.length === 6 && parts[0] === 'scrypt') {
    isSixPart = true;
    N = parseStrictPositiveInt(parts[1]);
    r = parseStrictPositiveInt(parts[2]);
    p = parseStrictPositiveInt(parts[3]);
    salt = parts[4];
    expectedHash = parts[5];
  } else if (parts.length === 4 && parts[0] === 'scrypt') {
    isSixPart = false;
    N = parseStrictPositiveInt(parts[1]);
    r = 8;
    p = 1;
    salt = parts[2];
    expectedHash = parts[3];
  } else {
    return null;
  }

  if (N === null || r === null || p === null) return null;
  if (!isPowerOfTwo(N) || N < SCRYPT_MIN_N || N > SCRYPT_MAX_N) return null;
  if (r < SCRYPT_MIN_R || r > SCRYPT_MAX_R) return null;
  if (p < SCRYPT_MIN_P || p > SCRYPT_MAX_P) return null;
  if (128 * N * r > SCRYPT_MAX_ESTIMATED_MEM) return null;
  if (!salt) return null;
  if (!/^[0-9a-f]+$/i.test(expectedHash) || expectedHash.length !== SCRYPT_KEY_LEN * 2) {
    return null;
  }

  return {
    isSixPart,
    N,
    r,
    p,
    salt,
    expectedBuf: Buffer.from(expectedHash, 'hex'),
  };
}

export function isScryptHashCurrent(storedHash: string): boolean {
  const parsed = parseScryptHash(storedHash);
  if (!parsed) return false;
  return (
    parsed.isSixPart &&
    parsed.N >= SCRYPT_CURRENT_N &&
    parsed.r >= SCRYPT_CURRENT_R &&
    parsed.p >= SCRYPT_CURRENT_P
  );
}

export function hashPasswordScrypt(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const N = SCRYPT_CURRENT_N;
  const r = SCRYPT_CURRENT_R;
  const p = SCRYPT_CURRENT_P;
  const maxmem = getScryptMaxmem(N, r);

  return runWithScryptLimit(
    () =>
      new Promise<string>((resolve, reject) => {
        crypto.scrypt(password, salt, SCRYPT_KEY_LEN, { N, r, p, maxmem }, (err, derivedKey) => {
          if (err) return reject(err);
          resolve(`scrypt$${N}$${r}$${p}$${salt}$${derivedKey.toString('hex')}`);
        });
      })
  );
}

export async function verifyPasswordScrypt(password: string, storedHash: string): Promise<boolean> {
  const parsed = parseScryptHash(storedHash);
  if (!parsed) {
    return false;
  }
  const maxmem = getScryptMaxmem(parsed.N, parsed.r);
  try {
    return await runWithScryptLimit(
      () =>
        new Promise<boolean>((resolve) => {
          crypto.scrypt(
            password,
            parsed.salt,
            SCRYPT_KEY_LEN,
            { N: parsed.N, r: parsed.r, p: parsed.p, maxmem },
            (err, derivedKey) => {
              if (err) return resolve(false);
              if (parsed.expectedBuf.length !== derivedKey.length) {
                return resolve(false);
              }
              const matches = crypto.timingSafeEqual(parsed.expectedBuf, derivedKey);
              resolve(matches);
            }
          );
        })
    );
  } catch {
    return false;
  }
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function countLegacyPasswordUsers(users: unknown): number {
  if (!Array.isArray(users)) return 0;
  let count = 0;
  for (const user of users) {
    if (!user || typeof user !== 'object') continue;
    const rec = user as { passwordHash?: unknown; password?: unknown };
    const stored = rec.passwordHash || rec.password;
    if (typeof stored === 'string' && stored.length > 0 && !stored.startsWith('scrypt$')) {
      count += 1;
    }
  }
  return count;
}

export async function verifyAndMigratePassword(
  user: any,
  password: string,
  stateStore: StateStore
): Promise<boolean> {
  if (!user) return false;
  const stored = user.passwordHash || user.password;
  if (typeof stored !== 'string' || !stored || !parseScryptHash(stored)) {
    await verifyPasswordScrypt(password, DUMMY_SCRYPT_HASH);
    return false;
  }

  const isValid = await verifyPasswordScrypt(password, stored);
  if (!isValid) return false;
  if (!isScryptHashCurrent(stored)) {
    try {
      const newHash = await hashPasswordScrypt(password);
      user.passwordHash = newHash;
      delete user.password;
      stateStore.saveStateAtomicAsync();
      logger.info(`[Server Auth] Podniesiono parametry hasha hasła użytkownika (${user.id}) do bieżącego scrypt.`);
    } catch (migErr) {
      logger.error('[Server Auth] Błąd podnoszenia parametrów hasha scrypt:', migErr);
    }
  }
  return true;
}

export function maskCalendarTokenInPath(rawPath: string): string {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const queryIdx = rawPath.indexOf('?');
  const pathPart = queryIdx === -1 ? rawPath : rawPath.slice(0, queryIdx);
  return pathPart.replace(
    /^(\/api\/calendar\/)(?!token(?:\/|$)|all\.ics$|user\/)[^/]+(\/.*|$)/i,
    (_match, prefix: string, rest: string) => `${prefix}***${rest}`
  );
}

export function applyCoreMiddleware(
  app: express.Express,
  config: ServerConfig,
  securityLogger: SecurityLog
): void {
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  // Lekkie logowanie żądań API bez zewnętrznych zależności
  app.use((req, res, next) => {
    const reqPath = req.path;
    if (!reqPath.startsWith('/api/') && reqPath !== '/api') {
      return next();
    }
    if (reqPath === '/api/health' || reqPath === '/api/state/revision' || reqPath === '/api/events') {
      return next();
    }

    const startTime = Date.now();

    res.on('finish', () => {
      const durationMs = Date.now() - startTime;
      const status = res.statusCode;
      if (status >= 400 || durationMs > 500) {
        logger.info(`[API] ${req.method} ${maskCalendarTokenInPath(reqPath)} ${status} ${durationMs}ms`);
      }
    });

    next();
  });

  // Kompresja odpowiedzi HTTP
  if (!config.isReverseProxyHandlingCompression) {
    app.use(
      compression({
        filter: (req, res) => {
          const cleanPath = (req.originalUrl || req.path || '').split('?')[0];
          if (req.path === '/api/events' || cleanPath === '/api/events') {
            return false;
          }
          if (req.headers['x-no-compression']) {
            return false;
          }
          return compression.filter(req, res);
        },
        threshold: 1024,
      })
    );
  }

  // Nagłówki bezpieczeństwa HTTP
  const scriptSrc = config.isProduction
    ? "script-src 'self'"
    : "script-src 'self' 'unsafe-inline' 'unsafe-eval'";
  const connectSrc = config.isProduction
    ? "connect-src 'self' https://api.github.com"
    : "connect-src 'self' ws: wss: https://api.github.com";
  const frameAncestorsList =
    config.embedAllowedOrigins.length > 0
      ? config.embedAllowedOrigins
      : config.isProduction
      ? []
      : DEV_EMBED_FRAME_ANCESTORS;
  const frameAncestorsDirective =
    frameAncestorsList.length > 0
      ? `frame-ancestors 'self' ${frameAncestorsList.join(' ')}`
      : "frame-ancestors 'self'";
  const cspHeader = [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob:",
    connectSrc,
    "object-src 'none'",
    "base-uri 'self'",
    frameAncestorsDirective,
    "form-action 'self'",
  ].join('; ') + ';';

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Content-Security-Policy', cspHeader);
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (isRequestHttps(req)) {
      res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    }
    if (req.path.startsWith('/api')) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });

  // Wszystkie odpowiedzi /api/* dostają Cache-Control: no-store
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Ograniczenie rozmiaru JSON: domyślnie 100kb; dla POST /api/state parser 10mb uruchamiany jest dopiero po autoryzacji admina
  const json100kb = express.json({ limit: '100kb' });

  app.use((req, res, next) => {
    if (req.method === 'POST' && req.path === '/api/state') {
      return next();
    }
    return json100kb(req, res, next);
  });

  // Ochrona CSRF oparta na nagłówkach Sec-Fetch-Site i Origin dla metod zmieniających stan
  app.use('/api', (req, res, next) => {
    if (!CSRF_MUTATING_METHODS.has(req.method.toUpperCase())) {
      return next();
    }

    const authHeader = req.headers.authorization;
    const isBearer = Boolean(
      authHeader &&
      typeof authHeader === 'string' &&
      authHeader.trim().toLowerCase().startsWith('bearer ')
    );
    if (isBearer) {
      return next();
    }

    const cookies = parseCookies(req.headers.cookie);
    const hasSessionCookie = Boolean(cookies['__Host-zp_session'] || cookies['zp_session']);
    const hasDeviceCookie = Boolean(cookies['__Host-zp_device'] || cookies['zp_device']);
    const isDeviceLoginEndpoint = req.path === '/api/auth/device-login' || req.path === '/auth/device-login';
    if (!hasSessionCookie && !hasDeviceCookie && !isDeviceLoginEndpoint) {
      return next();
    }

    let effectiveHost = '';
    if (req.app.get('trust proxy')) {
      const xfh = req.headers['x-forwarded-host'];
      if (xfh) {
        const rawXfh = Array.isArray(xfh) ? xfh[0] : xfh;
        if (typeof rawXfh === 'string' && rawXfh.trim()) {
          effectiveHost = rawXfh.split(',')[0].trim();
        }
      }
    }
    if (!effectiveHost) {
      const h = req.headers.host;
      const rawH = Array.isArray(h) ? h[0] : h;
      if (typeof rawH === 'string') {
        effectiveHost = rawH.trim();
      }
    }

    const originHeader = req.headers.origin;
    const rawOrigin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    const hasOrigin = typeof rawOrigin === 'string' && rawOrigin.trim().length > 0;
    const originMatchesHost = hasOrigin ? isSameOrigin(rawOrigin, effectiveHost) : false;

    const sourceOrigin = extractRequestSourceOrigin(req);
    const isAllowedEmbedOrigin = Boolean(
      sourceOrigin &&
      config.embedAllowedOrigins.length > 0 &&
      isOriginAllowedByEmbedList(sourceOrigin, config.embedAllowedOrigins)
    );

    const rawSecFetchSite = req.headers['sec-fetch-site'];
    const secFetchSite = (
      Array.isArray(rawSecFetchSite) ? rawSecFetchSite[0] : rawSecFetchSite || ''
    )
      .toLowerCase()
      .trim();

    const blockedBySecFetchSite =
      secFetchSite === 'cross-site' || (secFetchSite === 'same-site' && !originMatchesHost);

    if ((blockedBySecFetchSite || (hasOrigin && !originMatchesHost)) && !isAllowedEmbedOrigin) {
      securityLogger.record('origin_blocked', {
        ip: getClientIp(req),
        userAgent: (req.headers['user-agent'] || '').slice(0, 100),
        details: {
          origin: hasOrigin ? String(rawOrigin).slice(0, 150) : '',
          host: effectiveHost,
          path: maskCalendarTokenInPath(req.originalUrl || `${req.baseUrl}${req.path}`),
          ...(secFetchSite ? { secFetchSite } : {}),
        },
      }).catch(() => {});
      return res.status(403).json({ error: 'Niedozwolone źródło żądania' });
    }

    next();
  });
}

export function createSecurityContext(): SecurityContext {
  const passwordResetRequestEmailLimiter = createRateLimiter({ max: 3, windowMs: 60 * 60 * 1000 });
  const passwordResetRequestIpLimiter = createRateLimiter({ max: 10, windowMs: 60 * 60 * 1000 });
  const passwordResetVerifyIpLimiter = createRateLimiter({ max: 10, windowMs: 15 * 60 * 1000 });
  const registerIpLimiter = createRateLimiter({ max: 5, windowMs: 60 * 60 * 1000 });
  const setupAdminIpLimiter = createRateLimiter({ max: 10, windowMs: 60 * 60 * 1000 });
  const adminSettingsLimiter = createRateLimiter({ max: 20, windowMs: 60 * 60 * 1000 });
  const smtpTestLimiter = createRateLimiter({ max: 3, windowMs: 60 * 1000 });
  const backupActionLimiter = createRateLimiter({ max: 20, windowMs: 60 * 60 * 1000 });
  const remindersPreviewLimiter = createRateLimiter({ max: 3, windowMs: 60 * 60 * 1000 });
  const weeklySummaryPreviewLimiter = createRateLimiter({ max: 3, windowMs: 60 * 60 * 1000 });
  const deviceLoginIpLimiter = createRateLimiter({ max: 20, windowMs: 15 * 60 * 1000 });
  const tenderWriteLimiter = createRateLimiter({ max: 60, windowMs: 60 * 60 * 1000 });
  const calendarFeedIpLimiter = createRateLimiter({ max: 60, windowMs: 15 * 60 * 1000 });
  const stateImportLimiter = createRateLimiter({ max: 10, windowMs: 60 * 60 * 1000 });
  const directoryBulkOpLimiter = createRateLimiter({ max: 30, windowMs: 60 * 60 * 1000 });

  const failedLogins = new Map<string, FailedLoginRec>();
  const passwordResetTokens = new Map<string, PasswordResetToken>();
  const passwordResetEmailAttempts = new Map<string, EmailResetAttempts>();

  function cleanupExpiredFailedLogins() {
    const now = Date.now();
    for (const [key, rec] of failedLogins.entries()) {
      if (rec.blockedUntil <= now && now - rec.updatedAt > 15 * 60 * 1000) {
        failedLogins.delete(key);
      }
    }
    if (failedLogins.size > MAX_FAILED_LOGIN_KEYS) {
      const entries = Array.from(failedLogins.entries()).sort(
        (a, b) => a[1].updatedAt - b[1].updatedAt
      );
      const toRemove = failedLogins.size - MAX_FAILED_LOGIN_KEYS;
      for (let i = 0; i < toRemove; i++) {
        failedLogins.delete(entries[i][0]);
      }
    }
  }
  const failedLoginCleanupInterval = setInterval(cleanupExpiredFailedLogins, 5 * 60 * 1000);
  failedLoginCleanupInterval.unref();

  function cleanupExpiredResetAttempts() {
    const now = Date.now();
    for (const [email, rec] of passwordResetEmailAttempts.entries()) {
      if (rec.windowExpiresAt <= now) {
        passwordResetEmailAttempts.delete(email);
      }
    }
  }
  const resetAttemptsCleanupInterval = setInterval(cleanupExpiredResetAttempts, 5 * 60 * 1000);
  resetAttemptsCleanupInterval.unref();

  function isRateLimited(account: string, clientIp: string): boolean {
    const now = Date.now();
    const cleanAccount = String(account || '').trim().toLowerCase();

    const accountKey = `ip_user:${clientIp}:${cleanAccount}`;
    const accRec = failedLogins.get(accountKey);
    if (accRec && accRec.blockedUntil > now) {
      return true;
    }

    const ipKey = `ip_global:${clientIp}`;
    const ipRec = failedLogins.get(ipKey);
    if (ipRec && ipRec.blockedUntil > now) {
      return true;
    }

    return false;
  }

  function registerFailedLogin(account: string, clientIp: string) {
    const now = Date.now();
    const cleanAccount = String(account || '').trim().toLowerCase();

    const accountKey = `ip_user:${clientIp}:${cleanAccount}`;
    const accRec = failedLogins.get(accountKey) || { attempts: 0, blockedUntil: 0, updatedAt: now };
    accRec.attempts += 1;
    accRec.updatedAt = now;
    if (accRec.attempts >= 5) {
      accRec.blockedUntil = now + 15 * 60 * 1000;
    }
    failedLogins.set(accountKey, accRec);

    const ipKey = `ip_global:${clientIp}`;
    const ipRec = failedLogins.get(ipKey) || { attempts: 0, blockedUntil: 0, updatedAt: now };
    ipRec.attempts += 1;
    ipRec.updatedAt = now;
    if (ipRec.attempts >= 15) {
      ipRec.blockedUntil = now + 15 * 60 * 1000;
    }
    failedLogins.set(ipKey, ipRec);

    if (failedLogins.size > MAX_FAILED_LOGIN_KEYS) {
      cleanupExpiredFailedLogins();
    }
  }

  function resetFailedLogin(account: string, clientIp: string) {
    const cleanAccount = String(account || '').trim().toLowerCase();
    failedLogins.delete(`ip_user:${clientIp}:${cleanAccount}`);
  }

  function destroy() {
    clearInterval(failedLoginCleanupInterval);
    clearInterval(resetAttemptsCleanupInterval);
    passwordResetRequestEmailLimiter.destroy();
    passwordResetRequestIpLimiter.destroy();
    passwordResetVerifyIpLimiter.destroy();
    registerIpLimiter.destroy();
    setupAdminIpLimiter.destroy();
    adminSettingsLimiter.destroy();
    smtpTestLimiter.destroy();
    backupActionLimiter.destroy();
    remindersPreviewLimiter.destroy();
    weeklySummaryPreviewLimiter.destroy();
    deviceLoginIpLimiter.destroy();
    tenderWriteLimiter.destroy();
    calendarFeedIpLimiter.destroy();
    stateImportLimiter.destroy();
    directoryBulkOpLimiter.destroy();
  }

  return {
    passwordResetRequestEmailLimiter,
    passwordResetRequestIpLimiter,
    passwordResetVerifyIpLimiter,
    registerIpLimiter,
    setupAdminIpLimiter,
    adminSettingsLimiter,
    smtpTestLimiter,
    backupActionLimiter,
    remindersPreviewLimiter,
    weeklySummaryPreviewLimiter,
    deviceLoginIpLimiter,
    tenderWriteLimiter,
    calendarFeedIpLimiter,
    stateImportLimiter,
    directoryBulkOpLimiter,
    passwordResetTokens,
    passwordResetEmailAttempts,
    isRateLimited,
    registerFailedLogin,
    resetFailedLogin,
    destroy,
  };
}
