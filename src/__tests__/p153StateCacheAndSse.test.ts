import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server.js';
import { logger } from '../server/logger.js';
import { registerEventRoutes } from '../server/routes/events.js';
import { buildStateCacheKey, StateResponseCache } from '../server/stateResponseCache.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_EMAIL = 'admin.p153@pracownia.pl';
const ADMIN_PASS = 'Silne-Haslo-Lodz-2026!';
const DEV_EMAIL = 'dev.p153@pracownia.pl';
const DEV_PASS = 'Silne-Haslo-Torun-2026!';

interface TestServerContext {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startTestServer(overrides: Partial<CreateAppOptions> = {}): Promise<TestServerContext> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p153-test-'));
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

function extractCookiePair(res: Response, prefix: string): string {
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  const cookies =
    typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie') as string]
        : [];
  const match = cookies.find((cookie) => cookie.startsWith(`${prefix}=`));
  if (!match) {
    throw new Error(`Brak ciasteczka ${prefix} w odpowiedzi Set-Cookie`);
  }
  return match.split(';')[0];
}

async function setupAdmin(baseUrl: string): Promise<{ cookie: string; userId: string }> {
  const res = await fetch(`${baseUrl}/api/auth/setup-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Admin P153',
      email: ADMIN_EMAIL,
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { user: { id: string } };
  return { cookie: extractCookiePair(res, 'zp_session'), userId: body.user.id };
}

async function createAndLoginDev(baseUrl: string, adminCookie: string) {
  const createRes = await fetch(`${baseUrl}/api/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      name: 'Dev P153',
      email: DEV_EMAIL,
      password: DEV_PASS,
      role: 'developer',
      department: 'IT',
    }),
  });
  expect(createRes.status).toBe(200);
  const created = (await createRes.json()) as { user: { id: string } };

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: DEV_EMAIL, password: DEV_PASS }),
  });
  expect(loginRes.status).toBe(200);
  return { cookie: extractCookiePair(loginRes, 'zp_session'), userId: created.user.id };
}

describe('P153 – pamięć podręczna GET /api/state oraz optymalizacja rozgłaszania SSE', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('StateResponseCache obsługuje LRU, limit bajtów, leniwy gzip oraz wrażliwość klucza na uprawnienia i ustawienia', () => {
    const cache = new StateResponseCache({ maxEntries: 2, maxTotalBytes: 10000, gzipThresholdBytes: 32 });
    const payload = JSON.stringify({ hello: 'world '.repeat(20) });

    const e1 = cache.set('k1', payload)!;
    const e2 = cache.set('k2', payload)!;
    expect(cache.getStats().size).toBe(2);

    // Odśwież k1 -> k2 staje się najstarszym
    expect(cache.get('k1')).toBe(e1);
    cache.set('k3', payload);
    expect(cache.get('k2')).toBeUndefined();
    expect(cache.get('k1')).toBeDefined();
    expect(cache.get('k3')).toBeDefined();

    // Leniwa kompresja gzip zwraca poprawnie dekompresowalny bufor
    const gz = cache.ensureGzip(e1);
    expect(gz).not.toBeNull();
    expect(zlib.gunzipSync(gz!).toString('utf-8')).toBe(payload);

    // Wpis większy niż maxTotalBytes nie jest zapisywany
    expect(cache.set('huge', 'x'.repeat(20000))).toBeNull();
    expect(e2).toBeDefined();

    cache.clear();
    expect(cache.getStats()).toEqual({ size: 0, totalBytes: 0 });

    const baseParams = {
      caller: { id: 'u-1', role: 'developer', companyIds: ['c-1'], permissionGrants: [] },
      revision: 5,
      sanitizedUsers: [{ id: 'u-1', role: 'developer', name: 'Jan' }],
      permissionConfig: { rolePermissions: {} },
      progressWeighting: { mode: 'equal' },
      appTimezone: 'Europe/Warsaw',
    };
    const keyBase = buildStateCacheKey(baseParams)!;
    expect(keyBase).toBeTruthy();

    // Zmiana każdego elementu zmienia klucz cache
    expect(buildStateCacheKey({ ...baseParams, revision: 6 })).not.toBe(keyBase);
    expect(buildStateCacheKey({ ...baseParams, caller: { ...baseParams.caller, id: 'u-2' } })).not.toBe(keyBase);
    expect(buildStateCacheKey({ ...baseParams, caller: { ...baseParams.caller, role: 'admin' } })).not.toBe(keyBase);
    expect(buildStateCacheKey({ ...baseParams, caller: { ...baseParams.caller, companyIds: ['c-2'] } })).not.toBe(keyBase);
    expect(buildStateCacheKey({ ...baseParams, sanitizedUsers: [{ id: 'u-1', role: 'developer', name: 'Anna' }] })).not.toBe(keyBase);
    expect(buildStateCacheKey({ ...baseParams, permissionConfig: { rolePermissions: { developer: ['projects.view'] } } })).not.toBe(keyBase);
    expect(buildStateCacheKey({ ...baseParams, progressWeighting: { mode: 'duration' } })).not.toBe(keyBase);
    expect(buildStateCacheKey({ ...baseParams, appTimezone: 'UTC' })).not.toBe(keyBase);
    expect(buildStateCacheKey({ ...baseParams, caller: null })).toBeNull();
  });

  it('GET /api/state zwraca identyczne dane z cache, nie miesza użytkowników i unieważnia po zmianie rewizji lub uprawnień', async () => {
    ctx = await startTestServer();
    const admin = await setupAdmin(ctx.baseUrl);
    const dev = await createAndLoginDev(ctx.baseUrl, admin.cookie);

    // Projekt widoczny wyłącznie dla admina (dev nie jest członkiem)
    const createProjRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        name: 'Projekt Poufny Admina',
        key: 'PPA',
        memberIds: [admin.userId],
      }),
    });
    expect(createProjRes.status).toBe(201);

    const debugSpy = vi.spyOn(logger, 'debug');

    // Pierwsze i drugie pobranie admina -> miss, potem hit; identyczna treść i ETag
    const adminRes1 = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: admin.cookie, 'Accept-Encoding': 'gzip' },
    });
    expect(adminRes1.status).toBe(200);
    const adminBody1 = await adminRes1.text();
    const adminEtag1 = adminRes1.headers.get('etag');

    const adminRes2 = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: admin.cookie, 'Accept-Encoding': 'gzip' },
    });
    expect(adminRes2.status).toBe(200);
    const adminBody2 = await adminRes2.text();
    expect(adminBody2).toBe(adminBody1);
    expect(adminRes2.headers.get('etag')).toBe(adminEtag1);

    // Pobranie bez kompresji również zwraca dokładnie ten sam JSON
    const adminPlainRes = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: admin.cookie, 'x-no-compression': '1' },
    });
    expect(adminPlainRes.status).toBe(200);
    expect(await adminPlainRes.text()).toBe(adminBody1);

    // Weryfikacja metryk debug (najpierw miss, potem hit)
    const perfCalls = debugSpy.mock.calls.filter(([msg]) => msg === '[Perf] GET /api/state');
    expect(perfCalls.length).toBeGreaterThanOrEqual(2);
    expect((perfCalls[0][1] as { cacheHit: boolean }).cacheHit).toBe(false);
    expect((perfCalls[1][1] as { cacheHit: boolean }).cacheHit).toBe(true);

    // Brak przecieku między użytkownikami: developer NIE widzi projektu admina
    const adminJson = JSON.parse(adminBody1) as { state: { projects: Array<{ name: string }> } };
    expect(adminJson.state.projects.some((p) => p.name === 'Projekt Poufny Admina')).toBe(true);

    const devRes1 = await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: dev.cookie } });
    expect(devRes1.status).toBe(200);
    const devJson1 = (await devRes1.json()) as { state: { projects: Array<{ name: string }> } };
    expect(devJson1.state.projects).toHaveLength(0);

    // Unieważnienie po zmianie rewizji (dodanie projektu dostępnego dla dev)
    const createDevProjRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        name: 'Projekt Wspólny',
        key: 'PWS',
        memberIds: [admin.userId, dev.userId],
      }),
    });
    expect(createDevProjRes.status).toBe(201);

    const devRes2 = await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: dev.cookie } });
    const devJson2 = (await devRes2.json()) as { state: { projects: Array<{ name: string }> } };
    expect(devJson2.state.projects.map((p) => p.name)).toEqual(['Projekt Wspólny']);

    // Unieważnienie po zmianie uprawnień (nadanie globalnego projects.view dla dev -> widzi także Projekt Poufny Admina)
    const grantRes = await fetch(`${ctx.baseUrl}/api/admin/users/${dev.userId}/access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ role: 'developer', permissionGrants: ['projects.view'] }),
    });
    expect(grantRes.status).toBe(200);

    const devRes3 = await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: dev.cookie } });
    const devJson3 = (await devRes3.json()) as { state: { projects: Array<{ name: string }> } };
    expect(devJson3.state.projects.map((p) => p.name)).toContain('Projekt Poufny Admina');

    // Unieważnienie także przy dodaniu nowego użytkownika bez podbicia rewizji (odcisk users w kluczu)
    const usersBefore = (await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: admin.cookie } })
    ).json()) as { state: { users: Array<{ id: string }> } };
    const createSecondUser = await fetch(`${ctx.baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        name: 'Nowy Bez Rewizji',
        email: 'nowy.p153@pracownia.pl',
        password: 'Mocne-Haslo-Kielce-2026!',
        role: 'viewer',
        department: 'Biuro',
      }),
    });
    expect(createSecondUser.status).toBe(200);
    const usersAfter = (await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: admin.cookie } })
    ).json()) as { state: { users: Array<{ id: string; email: string }> } };
    expect(usersAfter.state.users.length).toBe(usersBefore.state.users.length + 1);
    expect(usersAfter.state.users.some((u) => u.email === 'nowy.p153@pracownia.pl')).toBe(true);
  });

  it('SSE buduje mapę użytkowników raz na rozgłoszenie i zamyka klienta z nieważną sesją lub cofniętym zatwierdzeniem', async () => {
    const app = express();
    const users = [
      { id: 'u-ok', isApproved: true },
      { id: 'u-revoked', isApproved: true },
      { id: 'u-unapproved', isApproved: true },
    ];
    const validTokens = new Set(['tok-ok', 'tok-revoked', 'tok-unapproved']);
    let revisionListener: ((rev: number) => void) | null = null;
    const getUsersSpy = vi.fn(() => users);

    const handle = registerEventRoutes(app, {
      stateStore: {
        getAppState: () => ({ revision: 1 }),
        setAppState: () => {},
        getUsers: getUsersSpy,
        setUsers: () => {},
        ensureStateStructure: () => ({ revision: 1 }),
        bumpStateRevision: () => 2,
        onRevisionChange: (fn: (rev: number) => void) => {
          revisionListener = fn;
          return () => {
            revisionListener = null;
          };
        },
        saveStateAtomicAsync: async () => {},
        flushPendingStateSave: async () => {},
        securityLogger: {} as any,
      },
      sessionStore: {
        getSessionFromReq: (req: express.Request) => {
          const token = String(req.headers['x-test-token'] || '');
          const userId = String(req.headers['x-test-user'] || '');
          if (!token || !validTokens.has(token)) return null;
          return { tokenHash: token, userId };
        },
        isSessionValid: (tokenHash: string) => validTokens.has(tokenHash),
        getSessionExpiryMs: () => Date.now() + 60_000,
        onSessionsRevoked: () => () => {},
      } as any,
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;

    const connect = (token: string, userId: string) =>
      new Promise<{ chunks: string[]; closed: Promise<void>; abort: () => void }>((resolve, reject) => {
        const chunks: string[] = [];
        let markClosed!: () => void;
        const closed = new Promise<void>((r) => {
          markClosed = r;
        });
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/events',
            headers: { 'x-test-token': token, 'x-test-user': userId },
          },
          (res) => {
            res.setEncoding('utf-8');
            res.on('data', (chunk: string) => chunks.push(chunk));
            res.on('end', markClosed);
            res.on('close', markClosed);
            resolve({
              chunks,
              closed,
              abort: () => {
                res.destroy();
                req.destroy();
                markClosed();
              },
            });
          }
        );
        req.on('error', reject);
        req.end();
      });

    const okStream = await connect('tok-ok', 'u-ok');
    const revokedStream = await connect('tok-revoked', 'u-revoked');
    const unapprovedStream = await connect('tok-unapproved', 'u-unapproved');

    try {
      // Symulacja wygasłej sesji (bez wywoływania onSessionsRevoked) oraz cofniętego zatwierdzenia
      validTokens.delete('tok-revoked');
      users[2].isApproved = false;
      getUsersSpy.mockClear();

      expect(revisionListener).not.toBeNull();
      revisionListener!(2);

      // getUsers wywołane dokładnie raz na całe rozgłoszenie (budowa mapy id -> użytkownik)
      expect(getUsersSpy).toHaveBeenCalledTimes(1);

      await Promise.all([
        Promise.race([
          revokedStream.closed,
          new Promise((_, rej) => setTimeout(() => rej(new Error('tok-revoked nie został zamknięty')), 1500)),
        ]),
        Promise.race([
          unapprovedStream.closed,
          new Promise((_, rej) => setTimeout(() => rej(new Error('u-unapproved nie został zamknięty')), 1500)),
        ]),
      ]);

      await new Promise((r) => setTimeout(r, 50));
      expect(okStream.chunks.join('')).toContain('"revision":2');
    } finally {
      okStream.abort();
      revokedStream.abort();
      unapprovedStream.abort();
      handle.closeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
