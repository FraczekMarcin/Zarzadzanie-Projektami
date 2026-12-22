import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server.js';
import { SECURITY_EVENT_LABELS } from '../utils/securityLog.js';
import { STATE_IMPORT_LIMITS, validateImportedState } from '../utils/stateImportValidation.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_EMAIL = 'admin.p152@pracownia.pl';
const ADMIN_PASS = 'Silne-Haslo-Poznan-2026!';

interface TestServerContext {
  baseUrl: string;
  dataDir: string;
  close: () => Promise<void>;
}

async function startTestServer(overrides: Partial<CreateAppOptions> = {}): Promise<TestServerContext> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p152-test-'));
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
    dataDir,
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
      name: 'Admin P152',
      email: ADMIN_EMAIL,
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { user: { id: string } };
  return {
    cookie: extractCookiePair(res, 'zp_session'),
    userId: body.user.id,
  };
}

async function getState(baseUrl: string, cookie: string) {
  const res = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } });
  expect(res.status).toBe(200);
  return (await res.json()) as { state: Record<string, any> };
}

describe('P152 – walidacja importu stanu (POST /api/state) i zdarzenie state_import', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('jednostkowo waliduje białą listę kluczy, typy, limity liczności/długości, zagnieżdżenie oraz role/isApproved', () => {
    const existingUserIds = new Set(['u-1']);

    // Poprawny obiekt
    expect(
      validateImportedState(
        {
          projects: [{ id: 'p-1', name: 'Projekt A', key: 'PA' }],
          tasks: [{ id: 't-1', projectId: 'p-1', title: 'Zadanie 1' }],
          users: [
            { id: 'u-1', name: 'Istniejący' },
            { id: 'u-2', name: 'Nowy', role: 'developer', isApproved: true },
          ],
          comments: [{ id: 'c-1', taskId: 't-1', content: 'Komentarz' }],
          activityLogs: [{ id: 'a-1', action: 'test', details: 'Opis' }],
          companies: [{ name: 'Spółka', letter: 'A', isActive: true }],
          projectNumbering: { scope: 'year' },
        },
        { existingUserIds }
      ).ok
    ).toBe(true);

    // Nieznane klucze -> odrzucone i policzone
    const unknownRes = validateImportedState({ projects: [], evilKey: 1, anotherBad: 2 });
    expect(unknownRes.ok).toBe(false);
    expect(unknownRes.unknownKeys).toEqual(['evilKey', 'anotherBad']);
    expect(unknownRes.error).toContain('2 nieznanych kluczy');

    // Nie-obiekt
    expect(validateImportedState([]).ok).toBe(false);
    expect(validateImportedState(null).ok).toBe(false);
    expect(validateImportedState('text').ok).toBe(false);

    // Błędne typy tablic i brak id
    expect(validateImportedState({ projects: {} }).ok).toBe(false);
    expect(validateImportedState({ tasks: ['not-object'] }).ok).toBe(false);
    expect(validateImportedState({ tasks: [{ title: 'Bez ID' }] }).ok).toBe(false);
    expect(validateImportedState({ comments: [{ id: 123, content: 'x' }] }).ok).toBe(false);
    expect(validateImportedState({ activityLogs: [{ id: '   ' }] }).ok).toBe(false);

    // Przekroczone limity liczności
    const tooManyProjects = Array.from({ length: STATE_IMPORT_LIMITS.maxProjects + 1 }, (_, i) => ({
      id: `p-${i}`,
    }));
    expect(validateImportedState({ projects: tooManyProjects }).ok).toBe(false);

    const tooManyTasks = Array.from({ length: STATE_IMPORT_LIMITS.maxTasks + 1 }, (_, i) => ({
      id: `t-${i}`,
    }));
    expect(validateImportedState({ tasks: tooManyTasks }).ok).toBe(false);

    const tooManyUsers = Array.from({ length: STATE_IMPORT_LIMITS.maxUsers + 1 }, (_, i) => ({
      id: `u-${i}`,
      role: 'viewer',
    }));
    expect(validateImportedState({ users: tooManyUsers }).ok).toBe(false);

    const tooManyCompanies = Array.from({ length: STATE_IMPORT_LIMITS.maxCompanies + 1 }, (_, i) => ({
      id: `c-${i}`,
      name: `Firma ${i}`,
      letter: 'A',
    }));
    expect(validateImportedState({ companies: tooManyCompanies }).ok).toBe(false);

    // Przekroczona długość pól tekstowych i id
    expect(
      validateImportedState({
        projects: [{ id: 'p-1', name: 'x'.repeat(STATE_IMPORT_LIMITS.maxShortTextLength + 1) }],
      }).ok
    ).toBe(false);
    expect(
      validateImportedState({
        tasks: [{ id: 't-1', description: 'y'.repeat(STATE_IMPORT_LIMITS.maxLongTextLength + 1) }],
      }).ok
    ).toBe(false);
    expect(
      validateImportedState({
        tasks: [{ id: 'z'.repeat(STATE_IMPORT_LIMITS.maxIdLength + 1) }],
      }).ok
    ).toBe(false);

    // Nadmierne zagnieżdżenie
    let deep: Record<string, unknown> = { ok: true };
    for (let i = 0; i <= STATE_IMPORT_LIMITS.maxNestingDepth + 2; i += 1) {
      deep = { child: deep };
    }
    expect(validateImportedState({ projects: [{ id: 'p-deep', ...deep }] }).ok).toBe(false);

    // Nieprawidłowe projectNumbering
    expect(validateImportedState({ projectNumbering: 'year' }).ok).toBe(false);
    expect(validateImportedState({ projectNumbering: { scope: 'month' } }).ok).toBe(false);

    // Nieprawidłowa rola i isApproved użytkownika
    expect(
      validateImportedState({ users: [{ id: 'u-bad', role: 'superroot' }] }, { existingUserIds }).ok
    ).toBe(false);
    expect(
      validateImportedState({ users: [{ id: 'u-new-no-role', name: 'Bez roli' }] }, { existingUserIds }).ok
    ).toBe(false);
    expect(
      validateImportedState(
        { users: [{ id: 'u-bad-appr', role: 'viewer', isApproved: 'yes' }] },
        { existingUserIds }
      ).ok
    ).toBe(false);

    // Klucze prototypowe z JSON.parse
    const withProto = JSON.parse('{"projects":[{"id":"p-1","__proto__":{"polluted":true}}]}');
    expect(validateImportedState(withProto).ok).toBe(false);

    // Etykieta zdarzenia w dzienniku
    expect(SECURITY_EVENT_LABELS.state_import).toBe('Import całego stanu aplikacji');
  });

  it('POST /api/state odrzuca błędną strukturę bez zapisu, zachowuje If-Match oraz rejestruje state_import po udanym imporcie', async () => {
    ctx = await startTestServer();
    const admin = await setupAdmin(ctx.baseUrl);

    const before = (await getState(ctx.baseUrl, admin.cookie)).state;
    const revBefore = before.revision;
    const stateFilePath = path.join(ctx.dataDir, 'app_state.json');
    const diskBefore = fs.readFileSync(stateFilePath, 'utf-8');

    // 1. Nieznane klucze -> 400 i brak zapisu
    const unknownRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        projects: [{ id: 'p-should-not-save', name: 'Nie powinno się zapisać' }],
        tasks: [],
        unknownFieldA: 'foo',
        unknownFieldB: 123,
      }),
    });
    expect(unknownRes.status).toBe(400);
    const unknownJson = (await unknownRes.json()) as { error: string; unknownKeysCount: number };
    expect(unknownJson.unknownKeysCount).toBe(2);
    expect(unknownJson.error).toContain('2 nieznanych kluczy');

    // 2. Błędny typ -> 400
    const badTypeRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        projects: 'not-an-array',
      }),
    });
    expect(badTypeRes.status).toBe(400);

    // 3. Przekroczony limit (companies > 26) -> 400
    const tooManyCompaniesRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        companies: Array.from({ length: STATE_IMPORT_LIMITS.maxCompanies + 1 }, (_, i) => ({
          id: `c-${i}`,
          name: `Firma ${i}`,
          letter: 'A',
        })),
      }),
    });
    expect(tooManyCompaniesRes.status).toBe(400);

    // 4. Nieprawidłowa rola użytkownika -> 400
    const badRoleRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        users: [{ id: 'u-evil', name: 'Evil', email: 'evil@test.pl', role: 'superadmin' }],
      }),
    });
    expect(badRoleRes.status).toBe(400);

    // 5. Potwierdzenie braku jakiegokolwiek zapisu (stan w pamięci i na dysku nienaruszony)
    const afterRejected = (await getState(ctx.baseUrl, admin.cookie)).state;
    expect(afterRejected.revision).toBe(revBefore);
    expect(afterRejected.projects).toEqual(before.projects);
    expect(fs.readFileSync(stateFilePath, 'utf-8')).toBe(diskBefore);

    // Brak zdarzeń state_import po odrzuconych próbach
    const eventsBeforeOk = (await (
      await fetch(`${ctx.baseUrl}/api/security/events?type=state_import&limit=10`, {
        headers: { Cookie: admin.cookie },
      })
    ).json()) as { events: unknown[] };
    expect(eventsBeforeOk.events).toHaveLength(0);

    // 6. Nieaktualny If-Match -> nadal 409 Conflict
    const conflictRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'If-Match': '99999',
      },
      body: JSON.stringify({ projects: [], tasks: [] }),
    });
    expect(conflictRes.status).toBe(409);

    // 7. Poprawny import pełnego stanu (z polami z GET /api/state i nadpisywanymi sekretami istniejącego admina)
    const diskParsedBefore = JSON.parse(diskBefore) as { users: Array<{ id: string; passwordHash: string }> };
    const originalAdminHash = diskParsedBefore.users.find((u) => u.id === admin.userId)!.passwordHash;

    const validImportRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'If-Match': String(revBefore),
      },
      body: JSON.stringify({
        ...before,
        projects: [
          {
            id: 'p-secret-title',
            name: 'TAJNA_NAZWA_PROJEKTU_XYZ',
            key: 'TNX',
            ownerId: admin.userId,
            memberIds: [admin.userId],
            status: 'active',
          },
        ],
        tasks: [
          {
            id: 't-1',
            projectId: 'p-secret-title',
            title: 'TAJNY_TYTUL_ZADANIA_ABC',
            status: 'to_do',
            priority: 'normal',
          },
        ],
        users: [
          {
            id: admin.userId,
            name: 'Admin P152',
            email: ADMIN_EMAIL,
            role: 'admin',
            isApproved: true,
            passwordHash: 'FORGED_HASH_MUST_NOT_OVERWRITE',
          },
        ],
      }),
    });
    expect(validImportRes.status).toBe(200);
    const validImportJson = (await validImportRes.json()) as { success: boolean; revision: number };
    expect(validImportJson.success).toBe(true);
    expect(validImportJson.revision).toBe(revBefore + 1);

    // Hasło istniejącego użytkownika nie zostało nadpisane przez import
    const diskAfterOk = JSON.parse(fs.readFileSync(stateFilePath, 'utf-8')) as {
      users: Array<{ id: string; passwordHash: string }>;
    };
    expect(diskAfterOk.users.find((u) => u.id === admin.userId)!.passwordHash).toBe(originalAdminHash);

    // Zdarzenie state_import w dzienniku bezpieczeństwa: userId, IP, liczności, bez treści danych
    const secRes = await fetch(`${ctx.baseUrl}/api/security/events?type=state_import&limit=10`, {
      headers: { Cookie: admin.cookie },
    });
    expect(secRes.status).toBe(200);
    const secJson = (await secRes.json()) as {
      events: Array<{
        type: string;
        userId?: string;
        ip?: string;
        details?: Record<string, unknown>;
      }>;
    };
    expect(secJson.events).toHaveLength(1);
    const ev = secJson.events[0];
    expect(ev.type).toBe('state_import');
    expect(ev.userId).toBe(admin.userId);
    expect(typeof ev.ip).toBe('string');
    expect(ev.ip!.length).toBeGreaterThan(0);
    expect(ev.details).toEqual({
      projectsCount: 1,
      tasksCount: 1,
      usersCount: 1,
      revision: validImportJson.revision,
    });
    const rawEvent = JSON.stringify(ev);
    expect(rawEvent).not.toContain('TAJNA_NAZWA_PROJEKTU_XYZ');
    expect(rawEvent).not.toContain('TAJNY_TYTUL_ZADANIA_ABC');
    expect(rawEvent).not.toContain(ADMIN_EMAIL);
  });
});
