import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server.js';
import {
  isOriginAllowedByEmbedList,
  parseEmbedAllowedOrigins,
} from '../server/config.js';
import { logger } from '../server/logger.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_EMAIL = 'admin.embed@pracownia.pl';
const ADMIN_PASS = 'Silne-Haslo-Krakow-2026!';

interface TestServerContext {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startTestServer(overrides: Partial<CreateAppOptions> = {}): Promise<TestServerContext> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p150-test-'));
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    allowSelfRegistration: false,
    setupToken: '',
    googleSyncDisableTimers: true,
    backupWatchDisableTimers: true,
    backupsDisableTimers: true,
    diskWatchDisableTimers: true,
    trashCleanupDisableTimers: true,
    remindersDisableTimers: true,
    weeklySummaryDisableTimers: true,
    tenderRemindersDisableTimers: true,
    contractorRemindersDisableTimers: true,
    trustedDevicesDisableTimers: true,
    ...overrides,
  });

  const httpServer = http.createServer(instance.app);
  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = httpServer.address();
  if (!addr || typeof addr === 'string') {
    await instance.close();
    throw new Error('Nie udało się odczytać portu testowego serwera');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await instance.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function getSetCookies(res: Response): string[] {
  const anyHeaders = res.headers as any;
  if (typeof anyHeaders.getSetCookie === 'function') {
    return anyHeaders.getSetCookie();
  }
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

async function setupAdmin(baseUrl: string, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}/api/auth/setup-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({
      name: 'Admin Embed',
      email: ADMIN_EMAIL,
      password: ADMIN_PASS,
    }),
  });
}

describe('P150 – tryb osadzania (EMBED_ALLOWED_ORIGINS) tylko na żądanie', () => {
  let ctx: TestServerContext | null = null;
  const origEmbedEnv = process.env.EMBED_ALLOWED_ORIGINS;
  const origTrustProxyEnv = process.env.TRUST_PROXY;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (origEmbedEnv === undefined) {
      delete process.env.EMBED_ALLOWED_ORIGINS;
    } else {
      process.env.EMBED_ALLOWED_ORIGINS = origEmbedEnv;
    }
    if (origTrustProxyEnv === undefined) {
      delete process.env.TRUST_PROXY;
    } else {
      process.env.TRUST_PROXY = origTrustProxyEnv;
    }
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('waliduje listę EMBED_ALLOWED_ORIGINS i ignoruje niepoprawne wpisy z ostrzeżeniem', () => {
    const warnSpy = vi.spyOn(logger, 'warn');

    const parsed = parseEmbedAllowedOrigins([
      'https://AISTUDIO.google.com/',
      'https://embed.example.com:8443',
      'https://embed.example.com:443',
      'https://*.Partner.pl',
      'https://aistudio.google.com', // duplikat
      '',
      'http://insecure.example.com',
      '*',
      'https://*',
      'https://*.com',
      'https://*.*.example.com',
      'https://sub*.example.com',
      'https://example.com/sciezka',
      'https://example.com?q=1',
      'https://user:pass@example.com',
      'https://example.com:99999',
      'nie-jest-url',
    ].join(', '));

    expect(parsed).toEqual([
      'https://aistudio.google.com',
      'https://embed.example.com:8443',
      'https://embed.example.com',
      'https://*.partner.pl',
    ]);
    expect(warnSpy).toHaveBeenCalledTimes(11);

    expect(isOriginAllowedByEmbedList('https://aistudio.google.com', parsed)).toBe(true);
    expect(isOriginAllowedByEmbedList('https://embed.example.com:8443', parsed)).toBe(true);
    expect(isOriginAllowedByEmbedList('https://embed.example.com:9443', parsed)).toBe(false);
    expect(isOriginAllowedByEmbedList('https://app.partner.pl', parsed)).toBe(true);
    expect(isOriginAllowedByEmbedList('https://a.b.partner.pl', parsed)).toBe(false);
    expect(isOriginAllowedByEmbedList('https://partner.pl', parsed)).toBe(false);
    expect(isOriginAllowedByEmbedList('https://evil-partner.pl', parsed)).toBe(false);
    expect(isOriginAllowedByEmbedList('http://app.partner.pl', parsed)).toBe(false);
  });

  it('w produkcji domyślnie (puste EMBED_ALLOWED_ORIGINS) blokuje osadzanie, wymusza SameSite=Lax i nie zwraca sessionToken', async () => {
    delete process.env.EMBED_ALLOWED_ORIGINS;
    process.env.TRUST_PROXY = '1';
    ctx = await startTestServer({ isProduction: true });

    const crossSiteHeaders = {
      'X-Forwarded-Proto': 'https',
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Dest': 'iframe',
      Origin: 'https://aistudio.google.com',
    };

    const healthRes = await fetch(`${ctx.baseUrl}/api/health`, { headers: crossSiteHeaders });
    const csp = healthRes.headers.get('content-security-policy') || '';
    expect(csp).toContain("frame-ancestors 'self';");
    expect(csp).not.toContain('aistudio.google.com');
    expect(csp).not.toContain('*.google.com');
    expect(csp).not.toContain('*.googleusercontent.com');

    const setupRes = await setupAdmin(ctx.baseUrl, crossSiteHeaders);
    expect(setupRes.status).toBe(200);
    const setupBody = await setupRes.json();
    expect(setupBody.sessionToken).toBeUndefined();
    for (const c of getSetCookies(setupRes)) {
      expect(c).toContain('SameSite=Lax');
      expect(c).not.toContain('SameSite=None');
      expect(c).not.toContain('Partitioned');
    }

    const loginRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...crossSiteHeaders },
      body: JSON.stringify({
        email: ADMIN_EMAIL,
        password: ADMIN_PASS,
        trustDevice: true,
      }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = await loginRes.json();
    expect(loginBody.sessionToken).toBeUndefined();
    const cookies = getSetCookies(loginRes);
    expect(cookies.some((c) => c.includes('zp_session='))).toBe(true);
    for (const c of cookies) {
      expect(c).toContain('SameSite=Lax');
      expect(c).not.toContain('SameSite=None');
      expect(c).not.toContain('Partitioned');
    }
  });

  it('w produkcji z ustawioną EMBED_ALLOWED_ORIGINS zezwala wyłącznie wskazanym źródłom', async () => {
    process.env.EMBED_ALLOWED_ORIGINS = 'https://embed.example.com,https://*.partner.pl';
    process.env.TRUST_PROXY = '1';
    ctx = await startTestServer({ isProduction: true });

    const healthRes = await fetch(`${ctx.baseUrl}/api/health`);
    const csp = healthRes.headers.get('content-security-policy') || '';
    expect(csp).toContain("frame-ancestors 'self' https://embed.example.com https://*.partner.pl;");
    expect(csp).not.toContain('aistudio.google.com');

    await setupAdmin(ctx.baseUrl);

    // Włącz zaufane urządzenia także dla administratora, aby sprawdzić ciasteczko zp_device
    const allowedHeaders = {
      'X-Forwarded-Proto': 'https',
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Dest': 'iframe',
      Origin: 'https://app.partner.pl',
    };
    const allowedLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...allowedHeaders },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASS }),
    });
    expect(allowedLogin.status).toBe(200);
    const allowedBody = await allowedLogin.json();
    expect(typeof allowedBody.sessionToken).toBe('string');
    expect(allowedBody.sessionToken.length).toBeGreaterThan(20);
    const allowedCookies = getSetCookies(allowedLogin);
    expect(allowedCookies.some((c) => c.includes('__Host-zp_session='))).toBe(true);
    for (const c of allowedCookies) {
      expect(c).toContain('SameSite=None');
      expect(c).toContain('Partitioned');
      expect(c).toContain('Secure');
    }

    // Niedozwolone źródło oraz wielopoziomowa subdomena -> SameSite=Lax i brak sessionToken
    for (const badOrigin of ['https://evil.example.org', 'https://a.b.partner.pl', '']) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Dest': 'iframe',
      };
      if (badOrigin) headers.Origin = badOrigin;
      const res = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASS }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.sessionToken).toBeUndefined();
      for (const c of getSetCookies(res)) {
        expect(c).toContain('SameSite=Lax');
        expect(c).not.toContain('SameSite=None');
        expect(c).not.toContain('Partitioned');
      }
    }
  });

  it('w trybie deweloperskim zachowuje działanie podglądu w AI Studio bez konfiguracji', async () => {
    delete process.env.EMBED_ALLOWED_ORIGINS;
    process.env.TRUST_PROXY = '1';
    ctx = await startTestServer({ isProduction: false });

    const devCrossSiteHeaders = {
      'X-Forwarded-Proto': 'https',
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Dest': 'iframe',
    };

    const healthRes = await fetch(`${ctx.baseUrl}/api/health`, { headers: devCrossSiteHeaders });
    const csp = healthRes.headers.get('content-security-policy') || '';
    expect(csp).toContain(
      "frame-ancestors 'self' https://aistudio.google.com https://*.google.com https://*.googleusercontent.com;"
    );

    const setupRes = await setupAdmin(ctx.baseUrl, devCrossSiteHeaders);
    expect(setupRes.status).toBe(200);
    const setupBody = await setupRes.json();
    expect(typeof setupBody.sessionToken).toBe('string');
    const cookies = getSetCookies(setupRes);
    expect(cookies.some((c) => c.includes('SameSite=None') && c.includes('Partitioned'))).toBe(true);
  });
});
