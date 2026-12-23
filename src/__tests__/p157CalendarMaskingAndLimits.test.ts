import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server.js';
import { logger } from '../server/logger.js';
import { hashPasswordScrypt, maskCalendarTokenInPath } from '../server/security.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

interface TestServerContext {
  baseUrl: string;
  port: number;
  dataDir: string;
  close: () => Promise<void>;
}

async function startTestServer(
  overrides: Partial<CreateAppOptions> = {},
  seedState?: Record<string, unknown>
): Promise<TestServerContext> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p157-test-'));
  if (seedState) {
    fs.writeFileSync(path.join(dataDir, 'app_state.json'), JSON.stringify(seedState), 'utf8');
  }
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    allowSelfRegistration: false,
    setupToken: '',
    enableVite: false,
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
    port: addr.port,
    dataDir,
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await instance.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function extractSessionCookie(res: Response): string {
  const anyHeaders = res.headers as any;
  const setCookies: string[] =
    typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : res.headers.get('set-cookie')
      ? [res.headers.get('set-cookie') as string]
      : [];
  for (const raw of setCookies) {
    if (/(?:__Host-zp_session|zp_session)=([^;]+)/.test(raw)) {
      return raw.split(';')[0];
    }
  }
  return '';
}

function openSseHeaders(
  port: number,
  reqPath: string,
  headers: Record<string, string> = {}
): Promise<{ statusCode: number; contentType: string; abort: () => void }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: 'GET',
        headers,
      },
      (res) => {
        const statusCode = res.statusCode || 0;
        const contentType = String(res.headers['content-type'] || '');
        const abort = () => {
          res.destroy();
          req.destroy();
        };
        res.resume();
        resolve({ statusCode, contentType, abort });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('P157 – maskowanie tokenu kalendarza w logach, limit .ics i ograniczenie ?token= dla SSE', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('maskCalendarTokenInPath maskuje tokeny w ścieżkach /api/calendar/:token/... i zostawia pozostałe ścieżki bez zmian', () => {
    expect(maskCalendarTokenInPath('/api/calendar/super-secret-token-123456/all.ics')).toBe(
      '/api/calendar/***/all.ics'
    );
    expect(maskCalendarTokenInPath('/api/calendar/super-secret-token-123456/user/usr-1.ics')).toBe(
      '/api/calendar/***/user/usr-1.ics'
    );
    expect(maskCalendarTokenInPath('/api/calendar/token1234567890abcdef/all.ics')).toBe(
      '/api/calendar/***/all.ics'
    );
    expect(maskCalendarTokenInPath('/api/calendar/super-secret-token-123456/all.ics?foo=bar')).toBe(
      '/api/calendar/***/all.ics'
    );
    expect(maskCalendarTokenInPath('/api/calendar/super-secret-token-123456')).toBe(
      '/api/calendar/***'
    );
    expect(maskCalendarTokenInPath('/api/calendar/token')).toBe('/api/calendar/token');
    expect(maskCalendarTokenInPath('/api/calendar/token/generate')).toBe(
      '/api/calendar/token/generate'
    );
    expect(maskCalendarTokenInPath('/api/calendar/all.ics')).toBe('/api/calendar/all.ics');
    expect(maskCalendarTokenInPath('/api/calendar/user/usr-1.ics')).toBe(
      '/api/calendar/user/usr-1.ics'
    );
    expect(maskCalendarTokenInPath('/api/projects')).toBe('/api/projects');
    expect(maskCalendarTokenInPath('')).toBe('');
  });

  it('nie zapisuje tokenu kalendarza w logach API przy wolnym 200, 404 oraz 429 i egzekwuje limit 60/15min z Retry-After', async () => {
    const validToken = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';
    const invalidToken = 'deadbeef0000111122223333444455556666777788889999';
    const validTokenHash = crypto.createHash('sha256').update(validToken).digest('hex');

    ctx = await startTestServer(
      {},
      {
        initialized: true,
        users: [
          {
            id: 'usr-cal',
            name: 'Anna Kalendarz',
            email: 'anna@pracownia.pl',
            role: 'admin',
            isApproved: true,
            passwordHash: await hashPasswordScrypt('Silne-Haslo-Cal-2026!'),
            calendarTokenHash: validTokenHash,
          },
        ],
        projects: [],
        tasks: [],
      }
    );

    const infoSpy = vi.spyOn(logger, 'info');

    // 1. Wolne 200 (>500ms) — symulacja upływu 600ms w Date.now przy jednym żądaniu
    const realNow = Date.now.bind(Date);
    let nowCallCount = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      const base = realNow();
      nowCallCount += 1;
      // middleware startTime i finish durationMs wywołują Date.now() podczas obsługi żądania
      return nowCallCount >= 2 ? base + 650 : base;
    });

    const slowOkRes = await fetch(`${ctx.baseUrl}/api/calendar/${validToken}/all.ics`);
    nowSpy.mockRestore();
    expect(slowOkRes.status).toBe(200);
    expect(await slowOkRes.text()).toContain('BEGIN:VCALENDAR');

    const slowLogs = infoSpy.mock.calls
      .map(([msg]) => String(msg))
      .filter((msg) => msg.startsWith('[API]'));
    expect(slowLogs).toHaveLength(1);
    expect(slowLogs[0]).toMatch(/^\[API\] GET \/api\/calendar\/\*\*\*\/all\.ics 200 \d+ms$/);
    expect(slowLogs[0]).not.toContain(validToken);

    // 2. 404 (niepoprawny token)
    infoSpy.mockClear();
    const notFoundRes = await fetch(`${ctx.baseUrl}/api/calendar/${invalidToken}/all.ics`);
    expect(notFoundRes.status).toBe(404);
    const notFoundLogs = infoSpy.mock.calls
      .map(([msg]) => String(msg))
      .filter((msg) => msg.startsWith('[API]'));
    expect(notFoundLogs).toHaveLength(1);
    expect(notFoundLogs[0]).toMatch(/^\[API\] GET \/api\/calendar\/\*\*\*\/all\.ics 404 \d+ms$/);
    expect(notFoundLogs[0]).not.toContain(invalidToken);

    // 3. Do końca limitu (zużyliśmy już 2 z 60 żądań, więc kolejne 58 powinno przejść, a 61. zwrócić 429)
    for (let i = 0; i < 58; i += 1) {
      const r = await fetch(`${ctx.baseUrl}/api/calendar/${validToken}/all.ics`);
      expect(r.status).toBe(200);
    }

    infoSpy.mockClear();
    const limitedRes = await fetch(`${ctx.baseUrl}/api/calendar/${validToken}/all.ics`);
    expect(limitedRes.status).toBe(429);
    const retryAfter = Number(limitedRes.headers.get('retry-after'));
    expect(Number.isFinite(retryAfter) && retryAfter > 0).toBe(true);

    const limitedLogs = infoSpy.mock.calls
      .map(([msg]) => String(msg))
      .filter((msg) => msg.startsWith('[API]'));
    expect(limitedLogs).toHaveLength(1);
    expect(limitedLogs[0]).toMatch(/^\[API\] GET \/api\/calendar\/\*\*\*\/all\.ics 429 \d+ms$/);
    expect(limitedLogs[0]).not.toContain(validToken);

    // Weryfikacja, że także trasa user/:userId.ics jest objęta limitem i maskuje token w logu
    infoSpy.mockClear();
    const limitedUserRes = await fetch(`${ctx.baseUrl}/api/calendar/${validToken}/user/usr-cal.ics`);
    expect(limitedUserRes.status).toBe(429);
    expect(Number(limitedUserRes.headers.get('retry-after'))).toBeGreaterThan(0);
    const limitedUserLogs = infoSpy.mock.calls
      .map(([msg]) => String(msg))
      .filter((msg) => msg.startsWith('[API]'));
    expect(limitedUserLogs).toHaveLength(1);
    expect(limitedUserLogs[0]).toMatch(
      /^\[API\] GET \/api\/calendar\/\*\*\*\/user\/usr-cal\.ics 429 \d+ms$/
    );
    expect(limitedUserLogs[0]).not.toContain(validToken);

    // Weryfikacja, że żaden wpis logu w całym teście nie zawiera tokenów
    const allLogged = infoSpy.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(allLogged).not.toContain(validToken);
    expect(allLogged).not.toContain(invalidToken);
  });

  it('akceptuje ?token= dla /api/events tylko w dev lub przy ustawionym EMBED_ALLOWED_ORIGINS, a SSE z ciasteczkiem działa bez zmian', async () => {
    const adminPass = 'Silne-Haslo-Sse-2026!';
    const seed = {
      initialized: true,
      users: [
        {
          id: 'usr-sse',
          name: 'SSE User',
          email: 'sse@pracownia.pl',
          role: 'admin',
          isApproved: true,
          passwordHash: await hashPasswordScrypt(adminPass),
        },
      ],
      projects: [],
      tasks: [],
    };

    // 1. Produkcja bez EMBED_ALLOWED_ORIGINS: ?token= odrzucony (401), ciasteczko działa (200)
    ctx = await startTestServer({ isProduction: true, embedAllowedOrigins: [] }, seed);
    const prodLoginRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sse@pracownia.pl', password: adminPass }),
    });
    expect(prodLoginRes.status).toBe(200);
    const prodCookie = extractSessionCookie(prodLoginRes);
    const prodRawToken = decodeURIComponent(prodCookie.split('=')[1]);

    const prodQueryRes = await openSseHeaders(
      ctx.port,
      `/api/events?token=${encodeURIComponent(prodRawToken)}`
    );
    expect(prodQueryRes.statusCode).toBe(401);
    prodQueryRes.abort();

    const prodCookieRes = await openSseHeaders(ctx.port, '/api/events', {
      Cookie: prodCookie,
    });
    expect(prodCookieRes.statusCode).toBe(200);
    expect(prodCookieRes.contentType).toContain('text/event-stream');
    prodCookieRes.abort();

    await ctx.close();
    ctx = null;

    // 2. Produkcja z EMBED_ALLOWED_ORIGINS: ?token= akceptowany (200)
    ctx = await startTestServer(
      { isProduction: true, embedAllowedOrigins: 'https://panel.pracownia.pl' },
      seed
    );
    const embedLoginRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sse@pracownia.pl', password: adminPass }),
    });
    const embedCookie = extractSessionCookie(embedLoginRes);
    const embedRawToken = decodeURIComponent(embedCookie.split('=')[1]);

    const embedQueryRes = await openSseHeaders(
      ctx.port,
      `/api/events?token=${encodeURIComponent(embedRawToken)}`
    );
    expect(embedQueryRes.statusCode).toBe(200);
    expect(embedQueryRes.contentType).toContain('text/event-stream');
    embedQueryRes.abort();

    await ctx.close();
    ctx = null;

    // 3. Tryb dev bez EMBED_ALLOWED_ORIGINS: ?token= akceptowany (200)
    ctx = await startTestServer({ isProduction: false, embedAllowedOrigins: [] }, seed);
    const devLoginRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sse@pracownia.pl', password: adminPass }),
    });
    const devCookie = extractSessionCookie(devLoginRes);
    const devRawToken = decodeURIComponent(devCookie.split('=')[1]);

    const devQueryRes = await openSseHeaders(
      ctx.port,
      `/api/events?token=${encodeURIComponent(devRawToken)}`
    );
    expect(devQueryRes.statusCode).toBe(200);
    expect(devQueryRes.contentType).toContain('text/event-stream');
    devQueryRes.abort();
  });
});
