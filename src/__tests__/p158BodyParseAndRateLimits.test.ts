import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server.js';
import { hashPasswordScrypt } from '../server/security.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

interface TestServerContext {
  baseUrl: string;
  port: number;
  dataDir: string;
  close: () => Promise<void>;
}

async function startTestServer(
  seedState: Record<string, unknown>,
  overrides: Partial<CreateAppOptions> = {}
): Promise<TestServerContext> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p158-test-'));
  fs.writeFileSync(path.join(dataDir, 'app_state.json'), JSON.stringify(seedState), 'utf8');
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
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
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
  throw new Error('Brak ciasteczka sesji w odpowiedzi Set-Cookie');
}

async function login(baseUrl: string, email: string, password: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  return extractSessionCookie(res);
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

describe('P158 – parsowanie 10 MB dopiero po autoryzacji admina i limity per użytkownik', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('POST /api/state zwraca 401/403 bez parsowania dużej lub błędnej treści oraz egzekwuje limit 10/h per admin', async () => {
    const admin1Pass = 'Silne-Haslo-Admin1-2026!';
    const admin2Pass = 'Silne-Haslo-Admin2-2026!';
    const devPass = 'Silne-Haslo-Dev-2026!';

    const admin1Hash = await hashPasswordScrypt(admin1Pass);
    const admin2Hash = await hashPasswordScrypt(admin2Pass);
    const devHash = await hashPasswordScrypt(devPass);

    ctx = await startTestServer({
      initialized: true,
      revision: 1,
      users: [
        {
          id: 'u-admin-1',
          name: 'Admin Jeden',
          email: 'admin1@pracownia.pl',
          role: 'admin',
          isApproved: true,
          passwordHash: admin1Hash,
        },
        {
          id: 'u-admin-2',
          name: 'Admin Dwa',
          email: 'admin2@pracownia.pl',
          role: 'admin',
          isApproved: true,
          passwordHash: admin2Hash,
        },
        {
          id: 'u-dev',
          name: 'Programista',
          email: 'dev@pracownia.pl',
          role: 'developer',
          isApproved: true,
          passwordHash: devHash,
        },
      ],
      projects: [],
      tasks: [],
      clients: [],
      contractors: [],
    });

    const largePayload = JSON.stringify({ pad: 'x'.repeat(1_500_000) });
    const malformedLargePayload = `{${'x'.repeat(1_500_000)}`;

    // 1. Brak sesji -> 401 bez parsowania (brak 400 z parsera i brak 413)
    const unauthLargeRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: largePayload,
    });
    expect(unauthLargeRes.status).toBe(401);

    const unauthMalformedRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: malformedLargePayload,
    });
    expect(unauthMalformedRes.status).toBe(401);

    // 2. Zalogowany użytkownik bez roli admin -> 403 bez parsowania
    const devCookie = await login(ctx.baseUrl, 'dev@pracownia.pl', devPass);

    const devLargeRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: largePayload,
    });
    expect(devLargeRes.status).toBe(403);

    const devMalformedRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: malformedLargePayload,
    });
    expect(devMalformedRes.status).toBe(403);

    // 3. Admin 1: 10 poprawnych importów -> 200, 11. -> 429 z Retry-After (przed parserem)
    const admin1Cookie = await login(ctx.baseUrl, 'admin1@pracownia.pl', admin1Pass);
    const admin2Cookie = await login(ctx.baseUrl, 'admin2@pracownia.pl', admin2Pass);

    for (let i = 0; i < 10; i += 1) {
      const okRes = await fetch(`${ctx.baseUrl}/api/state`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
        body: JSON.stringify({ projects: [], tasks: [] }),
      });
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as { success: boolean; revision: number };
      expect(okJson.success).toBe(true);
    }

    const limitedRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: malformedLargePayload,
    });
    expect(limitedRes.status).toBe(429);
    const retryAfter = Number(limitedRes.headers.get('retry-after'));
    expect(Number.isFinite(retryAfter) && retryAfter > 0).toBe(true);
    const limitedJson = (await limitedRes.json()) as { error: string; retryAfter: number };
    expect(typeof limitedJson.error).toBe('string');
    expect(limitedJson.error.length).toBeGreaterThan(0);
    expect(limitedJson.retryAfter).toBeGreaterThan(0);

    // 4. Limit jest per użytkownik — Admin 2 nadal może zaimportować stan
    const admin2OkRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin2Cookie },
      body: JSON.stringify({ projects: [], tasks: [] }),
    });
    expect(admin2OkRes.status).toBe(200);
  });

  it('egzekwuje łączny limit 30/h per użytkownik dla import/merge klientów i kontrahentów bez blokowania poprawnego importu, /api/state/revision ani /api/events', async () => {
    const admin1Pass = 'Silne-Haslo-Bulk1-2026!';
    const admin2Pass = 'Silne-Haslo-Bulk2-2026!';

    const admin1Hash = await hashPasswordScrypt(admin1Pass);
    const admin2Hash = await hashPasswordScrypt(admin2Pass);

    ctx = await startTestServer({
      initialized: true,
      revision: 1,
      users: [
        {
          id: 'u-bulk-1',
          name: 'Admin Bulk 1',
          email: 'bulk1@pracownia.pl',
          role: 'admin',
          isApproved: true,
          passwordHash: admin1Hash,
        },
        {
          id: 'u-bulk-2',
          name: 'Admin Bulk 2',
          email: 'bulk2@pracownia.pl',
          role: 'admin',
          isApproved: true,
          passwordHash: admin2Hash,
        },
      ],
      projects: [],
      tasks: [],
      clients: [],
      contractors: [],
    });

    const user1Cookie = await login(ctx.baseUrl, 'bulk1@pracownia.pl', admin1Pass);
    const user2Cookie = await login(ctx.baseUrl, 'bulk2@pracownia.pl', admin2Pass);

    // 1. Poprawny import 2 klientów i ich scalenie (2 żądania)
    const clientImportRes = await fetch(`${ctx.baseUrl}/api/clients/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: user1Cookie },
      body: JSON.stringify({
        csvText:
          'Nazwa;Typ;NIP\nZamawiający A;public;5210000001\nZamawiający B;private;5210000002',
      }),
    });
    expect(clientImportRes.status).toBe(201);
    const clientImportJson = (await clientImportRes.json()) as {
      importedCount: number;
      clients: Array<{ id: string }>;
    };
    expect(clientImportJson.importedCount).toBe(2);
    const [cliA, cliB] = clientImportJson.clients;

    const clientMergeRes = await fetch(`${ctx.baseUrl}/api/clients/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: user1Cookie },
      body: JSON.stringify({ sourceId: cliB.id, targetId: cliA.id }),
    });
    expect(clientMergeRes.status).toBe(200);

    // 2. Poprawny import 2 kontrahentów i ich scalenie (2 żądania, łącznie 4/30)
    const contractorImportRes = await fetch(`${ctx.baseUrl}/api/contractors/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: user1Cookie },
      body: JSON.stringify({
        csvText:
          'Nazwa;NIP\nKontrahent A;5220000001\nKontrahent B;5220000002',
      }),
    });
    expect(contractorImportRes.status).toBe(201);
    const contractorImportJson = (await contractorImportRes.json()) as {
      importedCount: number;
      contractors: Array<{ id: string }>;
    };
    expect(contractorImportJson.importedCount).toBe(2);
    const [ctrA, ctrB] = contractorImportJson.contractors;

    const contractorMergeRes = await fetch(`${ctx.baseUrl}/api/contractors/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: user1Cookie },
      body: JSON.stringify({ sourceId: ctrB.id, targetId: ctrA.id }),
    });
    expect(contractorMergeRes.status).toBe(200);

    // 3. Kolejne 26 żądań dryRun naprzemiennie dla klientów i kontrahentów (łącznie 30/30)
    for (let i = 0; i < 13; i += 1) {
      const cliDryRes = await fetch(`${ctx.baseUrl}/api/clients/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: user1Cookie },
        body: JSON.stringify({ csvText: 'Nazwa;Typ\nTest Klient;private', dryRun: true }),
      });
      expect(cliDryRes.status).toBe(200);

      const ctrDryRes = await fetch(`${ctx.baseUrl}/api/contractors/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: user1Cookie },
        body: JSON.stringify({ csvText: 'Nazwa\nTest Kontrahent', dryRun: true }),
      });
      expect(ctrDryRes.status).toBe(200);
    }

    // 4. 31.+ żądania na wszystkich 4 endpointach zwracają 429 z Retry-After
    const blockedEndpoints: Array<{ url: string; body: Record<string, unknown> }> = [
      {
        url: `${ctx.baseUrl}/api/clients/import`,
        body: { csvText: 'Nazwa;Typ\nZablokowany;private', dryRun: true },
      },
      {
        url: `${ctx.baseUrl}/api/clients/merge`,
        body: { sourceId: cliA.id, targetId: cliA.id },
      },
      {
        url: `${ctx.baseUrl}/api/contractors/import`,
        body: { csvText: 'Nazwa\nZablokowany', dryRun: true },
      },
      {
        url: `${ctx.baseUrl}/api/contractors/merge`,
        body: { sourceId: ctrA.id, targetId: ctrA.id },
      },
    ];

    for (const ep of blockedEndpoints) {
      const r = await fetch(ep.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: user1Cookie },
        body: JSON.stringify(ep.body),
      });
      expect(r.status).toBe(429);
      const retryAfter = Number(r.headers.get('retry-after'));
      expect(Number.isFinite(retryAfter) && retryAfter > 0).toBe(true);
      const body = (await r.json()) as { error: string; retryAfter: number };
      expect(typeof body.error).toBe('string');
      expect(body.error.length).toBeGreaterThan(0);
      expect(body.retryAfter).toBeGreaterThan(0);
    }

    // 5. Drugi użytkownik nie jest zablokowany (limit per użytkownik)
    const user2OkRes = await fetch(`${ctx.baseUrl}/api/clients/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: user2Cookie },
      body: JSON.stringify({ csvText: 'Nazwa;Typ\nDla User 2;private', dryRun: true }),
    });
    expect(user2OkRes.status).toBe(200);

    // 6. Brak globalnego limitu na odpytywanie rewizji i SSE
    for (let i = 0; i < 40; i += 1) {
      const revRes = await fetch(`${ctx.baseUrl}/api/state/revision`, {
        headers: { Cookie: user1Cookie },
      });
      expect(revRes.status).toBe(200);
    }

    const sseRes = await openSseHeaders(ctx.port, '/api/events', {
      Cookie: user1Cookie,
    });
    expect(sseRes.statusCode).toBe(200);
    expect(sseRes.contentType).toContain('text/event-stream');
    sseRes.abort();
  });
});
