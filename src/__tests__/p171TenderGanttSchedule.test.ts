import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server.js';
import { hashPasswordScrypt } from '../server/security.js';
import { buildTenderScheduleItems } from '../utils/tenders.js';
import type { Company, Tender } from '../types/index.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const USER_PASSWORD = 'Klon#Zielony92!Krakow';

interface TestServerContext {
  baseUrl: string;
  dataDir: string;
  close: () => Promise<void>;
}

const activeServers: TestServerContext[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
  }
});

async function startTestServer(
  seedState: Record<string, unknown>,
  overrides: Partial<CreateAppOptions> = {}
): Promise<TestServerContext> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p171-gantt-tenders-'));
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
  const ctx: TestServerContext = {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    dataDir,
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await instance.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
  activeServers.push(ctx);
  return ctx;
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

function makeTender(overrides: Partial<Tender>): Tender {
  const nowIso = '2026-06-01T10:00:00.000Z';
  return {
    id: 'tnd-default',
    name: 'Przetarg domyślny',
    contractingAuthority: 'Gmina Testowa',
    status: 'announced',
    participation: 'bidding',
    submissionDeadline: '2026-06-15',
    resolutionDate: '2026-06-25',
    executionDate: '2026-07-10',
    priceBasis: 'net',
    authorityBudget: 123456,
    notes: 'Poufne notatki',
    bidders: [{ id: 'b-1', name: 'Oferent X', price: 120000, isOurs: true }],
    createdBy: 'u-admin',
    createdAt: nowIso,
    updatedAt: nowIso,
    revision: 1,
    ...overrides,
  };
}

describe('P171: buildTenderScheduleItems & CSS contract', () => {
  it('uwzględnia wyłącznie trwające przetargi (announced), mapuje tryby i usuwa pola finansowe', () => {
    const tenders: Tender[] = [
      makeTender({
        id: 'tnd-bid',
        name: 'Przetarg B - Startujemy',
        participation: 'bidding',
        submissionDeadline: '2026-06-20',
        resolutionDate: '2026-06-28',
        executionDate: '2026-07-15',
      }),
      makeTender({
        id: 'tnd-watch',
        name: 'Przetarg A - Obserwujemy',
        participation: 'watching',
        submissionDeadline: '2026-06-12',
        resolutionDate: '2026-06-22',
        executionDate: undefined,
      }),
      makeTender({
        id: 'tnd-resolved',
        name: 'Przetarg Rozstrzygnięty',
        status: 'resolved',
      }),
      makeTender({
        id: 'tnd-cancelled',
        name: 'Przetarg Unieważniony',
        status: 'cancelled',
      }),
    ];

    const result = buildTenderScheduleItems(tenders);
    expect(result.map((i) => i.id)).toEqual(['tnd-watch', 'tnd-bid']);

    const watch = result[0];
    expect(watch.participation).toBe('watching');
    expect(watch.participationLabel).toBe('Obserwujemy');
    expect(watch.dates).toEqual([
      { kind: 'submission', label: 'Składanie ofert', date: '2026-06-12' },
      { kind: 'resolution', label: 'Rozstrzygnięcie', date: '2026-06-22' },
    ]);

    const bid = result[1];
    expect(bid.participation).toBe('bidding');
    expect(bid.participationLabel).toBe('Startujemy');
    expect(bid.dates).toEqual([
      { kind: 'submission', label: 'Składanie ofert', date: '2026-06-20' },
      { kind: 'resolution', label: 'Rozstrzygnięcie', date: '2026-06-28' },
      { kind: 'execution', label: 'Planowane wykonanie', date: '2026-07-15' },
    ]);

    // Brak wrażliwych pól finansowych / oferentów / notatek
    const rawKeys = Object.keys(bid);
    expect(rawKeys).not.toContain('authorityBudget');
    expect(rawKeys).not.toContain('bidders');
    expect(rawKeys).not.toContain('notes');
    expect(rawKeys).not.toContain('scopeQuotes');
  });

  it('src/index.css zawiera neonowe mruganie <= 1 Hz oraz wyłączenie dla prefers-reduced-motion', () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
    expect(css).toContain('tenderNeonRowBlink');
    expect(css).toContain('tenderNeonMarkerBlink');
    expect(css).toMatch(/tenderNeonRowBlink\s+1\.4s/);
    expect(css).toMatch(/tenderNeonMarkerBlink\s+1\.4s/);
    const reducedBlockIdx = css.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(reducedBlockIdx).toBeGreaterThan(-1);
    const reducedSection = css.slice(reducedBlockIdx);
    expect(reducedSection).toContain('.tender-neon-row-blink');
    expect(reducedSection).toContain('.tender-neon-marker-blink');
    expect(reducedSection).toContain('animation: none !important');
  });
});

describe('P171: GET /api/tenders/schedule uprawnienia i znikanie po zmianie statusu', () => {
  it('filtruje uprawnienia globalne i firmowe, zwraca 403 bez tenders.view i aktualizuje się po PATCH statusu', async () => {
    const passHash = await hashPasswordScrypt(USER_PASSWORD);
    const companies: Company[] = [
      { id: 'comp-a', name: 'Firma A', letter: 'A', isActive: true, vatPayer: true },
      { id: 'comp-b', name: 'Firma B', letter: 'B', isActive: true, vatPayer: true },
    ];
    const users = [
      {
        id: 'u-admin',
        name: 'Admin P171',
        email: 'admin.p171@example.pl',
        role: 'admin',
        department: 'Zarząd',
        initials: 'AP',
        passwordHash: passHash,
        isApproved: true,
        isActive: true,
        companyIds: ['comp-a', 'comp-b'],
      },
      {
        id: 'u-no-tenders',
        name: 'Bez Przetargów',
        email: 'notnd.p171@example.pl',
        role: 'viewer',
        department: 'Biuro',
        initials: 'BP',
        passwordHash: passHash,
        isApproved: true,
        isActive: true,
        permissionDenials: ['tenders.view'],
      },
      {
        id: 'u-comp-a',
        name: 'Tylko Firma A',
        email: 'compa.p171@example.pl',
        role: 'viewer',
        department: 'Firma A',
        initials: 'FA',
        passwordHash: passHash,
        isApproved: true,
        isActive: true,
        companyIds: ['comp-a'],
      },
    ];

    const tenders: Tender[] = [
      makeTender({ id: 'tnd-a', name: 'Przetarg Firma A', companyId: 'comp-a', participation: 'bidding' }),
      makeTender({ id: 'tnd-b', name: 'Przetarg Firma B', companyId: 'comp-b', participation: 'watching' }),
      makeTender({ id: 'tnd-done', name: 'Zakończony', companyId: 'comp-a', status: 'resolved' }),
    ];

    const srv = await startTestServer({
      version: 1,
      revision: 1,
      users,
      companies,
      permissionConfig: {
        rolePermissions: {
          admin: ['projects.view', 'tenders.view', 'tenders.edit'],
          project_manager: ['projects.view', 'tenders.view'],
          developer: ['projects.view'],
          tester: ['projects.view'],
          viewer: ['projects.view'],
        },
        companyMemberPermissions: ['projects.view', 'tenders.view'],
        groups: [],
      },
      projects: [],
      tasks: [],
      tenders,
      clients: [],
      contractors: [],
      activityLogs: [],
    });

    const adminCookie = await login(srv.baseUrl, 'admin.p171@example.pl', USER_PASSWORD);
    const noTendersCookie = await login(srv.baseUrl, 'notnd.p171@example.pl', USER_PASSWORD);
    const compACookie = await login(srv.baseUrl, 'compa.p171@example.pl', USER_PASSWORD);

    // 403 dla użytkownika bez tenders.view
    const deniedRes = await fetch(`${srv.baseUrl}/api/tenders/schedule`, {
      headers: { Cookie: noTendersCookie },
    });
    expect(deniedRes.status).toBe(403);

    // Admin widzi tylko oba announced (bez resolved)
    const adminRes = await fetch(`${srv.baseUrl}/api/tenders/schedule`, {
      headers: { Cookie: adminCookie },
    });
    expect(adminRes.status).toBe(200);
    const adminData = await adminRes.json();
    expect(adminData.items.map((i: any) => i.id).sort()).toEqual(['tnd-a', 'tnd-b']);
    expect(adminData.items[0].authorityBudget).toBeUndefined();
    expect(adminData.items[0].bidders).toBeUndefined();

    // Użytkownik ograniczony do Firma A widzi wyłącznie przetarg firmy A
    const compARes = await fetch(`${srv.baseUrl}/api/tenders/schedule`, {
      headers: { Cookie: compACookie },
    });
    expect(compARes.status).toBe(200);
    const compAData = await compARes.json();
    expect(compAData.items.map((i: any) => i.id)).toEqual(['tnd-a']);

    // Zmiana statusu na resolved -> przetarg znika z harmonogramu
    const patchRes = await fetch(`${srv.baseUrl}/api/tenders/tnd-a`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ status: 'resolved' }),
    });
    expect(patchRes.status).toBe(200);

    const afterPatchRes = await fetch(`${srv.baseUrl}/api/tenders/schedule`, {
      headers: { Cookie: adminCookie },
    });
    expect(afterPatchRes.status).toBe(200);
    const afterPatchData = await afterPatchRes.json();
    expect(afterPatchData.items.map((i: any) => i.id)).toEqual(['tnd-b']);
  });
});
