import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_EMAIL = 'admin.p151@pracownia.pl';
const ADMIN_PASS = 'Silne-Haslo-Gdansk-2026!';

interface TestServerContext {
  baseUrl: string;
  close: () => Promise<void>;
}

interface SecurityEventItem {
  type: string;
  details?: Record<string, unknown>;
}

async function startTestServer(overrides: Partial<CreateAppOptions> = {}): Promise<TestServerContext> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p151-test-'));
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
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === 'function') {
    return anyHeaders.getSetCookie();
  }
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

function extractCookiePair(res: Response, prefix: string): string {
  const match = getSetCookies(res).find((cookie) => cookie.startsWith(`${prefix}=`));
  if (!match) {
    throw new Error(`Brak ciasteczka ${prefix} w odpowiedzi Set-Cookie`);
  }
  return match.split(';')[0];
}

async function setupAdminAndGetCookie(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/setup-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Admin P151',
      email: ADMIN_EMAIL,
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  return extractCookiePair(res, 'zp_session');
}

async function getOriginBlockedEvents(
  baseUrl: string,
  adminCookie: string,
  expectedCount?: number
): Promise<SecurityEventItem[]> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const res = await fetch(`${baseUrl}/api/security/events?type=origin_blocked&limit=50`, {
      headers: { Cookie: adminCookie },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events?: SecurityEventItem[] };
    const events = Array.isArray(body.events) ? body.events : [];
    if (expectedCount === undefined || events.length >= expectedCount) {
      return events;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const finalRes = await fetch(`${baseUrl}/api/security/events?type=origin_blocked&limit=50`, {
    headers: { Cookie: adminCookie },
  });
  const finalBody = (await finalRes.json()) as { events?: SecurityEventItem[] };
  return Array.isArray(finalBody.events) ? finalBody.events : [];
}

describe('P151 – ochrona CSRF (Sec-Fetch-Site + Origin) i minimalny endpoint /api/health', () => {
  let ctx: TestServerContext | null = null;
  const origEmbedEnv = process.env.EMBED_ALLOWED_ORIGINS;
  const origTrustProxyEnv = process.env.TRUST_PROXY;

  afterEach(async () => {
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

  it('GET /api/health zwraca wyłącznie { status: "ok" } bez wersji, timestampu i informacji o magazynie', async () => {
    ctx = await startTestServer({ isProduction: true });

    const res = await fetch(`${ctx.baseUrl}/api/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ status: 'ok' });
    expect(Object.keys(body)).toEqual(['status']);
    expect(body).not.toHaveProperty('version');
    expect(body).not.toHaveProperty('timestamp');
    expect(body).not.toHaveProperty('storage');
    expect(body).not.toHaveProperty('persistedState');
  });

  it('blokuje żądania zmieniające stan z ciasteczkiem przy Sec-Fetch-Site: cross-site (niezależnie od Origin) i loguje origin_blocked', async () => {
    delete process.env.EMBED_ALLOWED_ORIGINS;
    ctx = await startTestServer({ isProduction: true });
    const adminCookie = await setupAdminAndGetCookie(ctx.baseUrl);

    const cases: Array<{ name: string; origin?: string }> = [
      { name: 'obcy Origin', origin: 'https://evil.example.org' },
      { name: 'brak Origin' },
      { name: 'podszyty zgodny Origin', origin: ctx.baseUrl },
    ];

    for (const tc of cases) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Sec-Fetch-Site': 'cross-site',
      };
      if (tc.origin) headers.Origin = tc.origin;

      const res = await fetch(`${ctx.baseUrl}/api/auth/preferences`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({}),
      });
      expect(res.status, tc.name).toBe(403);
      expect(await res.json(), tc.name).toEqual({ error: 'Niedozwolone źródło żądania' });
    }

    const events = await getOriginBlockedEvents(ctx.baseUrl, adminCookie, 3);
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(
      events.filter((e) => e.type === 'origin_blocked' && e.details?.secFetchSite === 'cross-site')
        .length
    ).toBeGreaterThanOrEqual(3);
  });

  it('blokuje żądanie z ciasteczkiem urządzenia na device-login przy Sec-Fetch-Site: cross-site', async () => {
    delete process.env.EMBED_ALLOWED_ORIGINS;
    ctx = await startTestServer({ isProduction: true });
    const adminCookie = await setupAdminAndGetCookie(ctx.baseUrl);

    const res = await fetch(`${ctx.baseUrl}/api/auth/device-login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'zp_device=fake-device-token',
        'Sec-Fetch-Site': 'cross-site',
        Origin: 'https://evil.example.org',
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Niedozwolone źródło żądania' });

    const events = await getOriginBlockedEvents(ctx.baseUrl, adminCookie, 1);
    expect(
      events.some(
        (e) =>
          e.type === 'origin_blocked' &&
          e.details?.secFetchSite === 'cross-site' &&
          String(e.details?.path || '').includes('device-login')
      )
    ).toBe(true);
  });

  it('obsługuje Sec-Fetch-Site: same-site (blokuje niezgodny/brak Origin, przepuszcza zgodny) oraz same-origin', async () => {
    delete process.env.EMBED_ALLOWED_ORIGINS;
    ctx = await startTestServer({ isProduction: true });
    const adminCookie = await setupAdminAndGetCookie(ctx.baseUrl);

    const sameSiteBadOrigin = await fetch(`${ctx.baseUrl}/api/auth/preferences`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Sec-Fetch-Site': 'same-site',
        Origin: 'http://sub.127.0.0.1',
      },
      body: JSON.stringify({}),
    });
    expect(sameSiteBadOrigin.status).toBe(403);

    const sameSiteNoOrigin = await fetch(`${ctx.baseUrl}/api/auth/preferences`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Sec-Fetch-Site': 'same-site',
      },
      body: JSON.stringify({}),
    });
    expect(sameSiteNoOrigin.status).toBe(403);

    const sameSiteMatchingOrigin = await fetch(`${ctx.baseUrl}/api/auth/preferences`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Sec-Fetch-Site': 'same-site',
        Origin: ctx.baseUrl,
      },
      body: JSON.stringify({}),
    });
    expect(sameSiteMatchingOrigin.status).not.toBe(403);

    const sameOriginRes = await fetch(`${ctx.baseUrl}/api/auth/preferences`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Sec-Fetch-Site': 'same-origin',
        Origin: ctx.baseUrl,
      },
      body: JSON.stringify({}),
    });
    expect(sameOriginRes.status).not.toBe(403);

    const events = await getOriginBlockedEvents(ctx.baseUrl, adminCookie, 2);
    expect(
      events.filter((e) => e.type === 'origin_blocked' && e.details?.secFetchSite === 'same-site')
        .length
    ).toBe(2);
  });

  it('bez nagłówka Sec-Fetch-Site stosuje dotychczasową kontrolę Origin', async () => {
    delete process.env.EMBED_ALLOWED_ORIGINS;
    ctx = await startTestServer({ isProduction: true });
    const adminCookie = await setupAdminAndGetCookie(ctx.baseUrl);

    const noOrigin = await fetch(`${ctx.baseUrl}/api/auth/preferences`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
      },
      body: JSON.stringify({}),
    });
    expect(noOrigin.status).not.toBe(403);

    const matchingOrigin = await fetch(`${ctx.baseUrl}/api/auth/preferences`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        Origin: ctx.baseUrl,
      },
      body: JSON.stringify({}),
    });
    expect(matchingOrigin.status).not.toBe(403);

    const foreignOrigin = await fetch(`${ctx.baseUrl}/api/auth/preferences`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        Origin: 'https://foreign.example.org',
      },
      body: JSON.stringify({}),
    });
    expect(foreignOrigin.status).toBe(403);
    expect(await foreignOrigin.json()).toEqual({ error: 'Niedozwolone źródło żądania' });

    const events = await getOriginBlockedEvents(ctx.baseUrl, adminCookie, 1);
    expect(
      events.some(
        (e) =>
          e.type === 'origin_blocked' &&
          e.details?.origin === 'https://foreign.example.org' &&
          !e.details?.secFetchSite
      )
    ).toBe(true);
  });

  it('EMBED_ALLOWED_ORIGINS zezwala wskazanemu źródłu także przy Sec-Fetch-Site: cross-site, ale blokuje inne', async () => {
    process.env.EMBED_ALLOWED_ORIGINS = 'https://embed.example.com';
    ctx = await startTestServer({ isProduction: true });
    const adminCookie = await setupAdminAndGetCookie(ctx.baseUrl);

    const allowedRes = await fetch(`${ctx.baseUrl}/api/auth/preferences`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Sec-Fetch-Site': 'cross-site',
        Origin: 'https://embed.example.com',
      },
      body: JSON.stringify({}),
    });
    expect(allowedRes.status).not.toBe(403);

    const deniedRes = await fetch(`${ctx.baseUrl}/api/auth/preferences`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'Sec-Fetch-Site': 'cross-site',
        Origin: 'https://other.example.com',
      },
      body: JSON.stringify({}),
    });
    expect(deniedRes.status).toBe(403);
  });

  it('pozostawia bez zmian logowanie bez ciasteczka, reset hasła i uwierzytelnianie Bearer', async () => {
    process.env.EMBED_ALLOWED_ORIGINS = 'https://embed.example.com';
    process.env.TRUST_PROXY = '1';
    ctx = await startTestServer({ isProduction: true });
    await setupAdminAndGetCookie(ctx.baseUrl);

    // Logowanie bez ciasteczka z cross-site nie jest blokowane przez CSRF (zwraca 401 za błędne hasło)
    const badLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
        Origin: 'https://other.example.com',
      },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: 'zle-haslo-nie-zadziala' }),
    });
    expect(badLogin.status).toBe(401);

    // Logowanie z dozwolonego embed origin daje sessionToken do testu Authorization: Bearer
    const bearerLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Dest': 'iframe',
        Origin: 'https://embed.example.com',
      },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASS }),
    });
    expect(bearerLogin.status).toBe(200);
    const { sessionToken } = (await bearerLogin.json()) as { sessionToken: string };
    expect(typeof sessionToken).toBe('string');

    // Żądanie z Bearer nie jest objęte ochroną CSRF dla ciasteczek
    const bearerReq = await fetch(`${ctx.baseUrl}/api/auth/preferences`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessionToken}`,
        'Sec-Fetch-Site': 'cross-site',
        Origin: 'https://other.example.com',
      },
      body: JSON.stringify({}),
    });
    expect(bearerReq.status).not.toBe(403);
  });
});
