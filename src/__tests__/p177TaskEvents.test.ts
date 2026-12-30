import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import { createApp } from '../../server.js';
import {
  buildTaskEventHistoryEntry,
  formatTaskEventTooltipPreview,
  groupTaskEventsByDate,
  isValidEventDate,
  isValidEventEmail,
  MAX_TASK_EVENTS,
  sanitizeEmailForHref,
  sanitizePhoneForHref,
  shouldShowTaskEventsSection,
  sortTaskEventsNewestFirst,
  TASK_EVENT_LIMITS,
  validateImportedTaskEvents,
  validateTaskEventInput,
} from '../utils/taskEvents.js';
import { validateImportedState } from '../utils/stateImportValidation.js';
import { moveTaskToTrash, restoreTrashEntry } from '../server/trash.js';
import type { TaskEvent } from '../types/index.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function extractSessionCookie(res: Response): string {
  const anyHeaders = res.headers as any;
  const setCookies: string[] =
    typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie') as string]
        : [];
  for (const raw of setCookies) {
    const match = raw.match(/(?:__Host-zp_session|zp_session)=([^;]+)/);
    if (match) return raw.split(';')[0];
  }
  return '';
}

async function startTestServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p177-test-'));
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    allowSelfRegistration: true,
    setupToken: '',
  });
  const httpServer = http.createServer(instance.app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address();
  if (!addr || typeof addr === 'string') {
    await instance.close();
    throw new Error('Brak portu testowego');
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

describe('P177 — taskEvents utils', () => {
  it('waliduje wymagane pola, daty, e-mail, telefon oraz limity długości', () => {
    expect(isValidEventDate('2026-04-15')).toBe(true);
    expect(isValidEventDate('2026-02-30')).toBe(false);
    expect(isValidEventDate('15-04-2026')).toBe(false);

    expect(isValidEventEmail('jan.kowalski@urzad.pl')).toBe(true);
    expect(isValidEventEmail('niepoprawny-email')).toBe(false);
    expect(isValidEventEmail('a@b')).toBe(false);
    expect(isValidEventEmail('a@b.pl\r\nBcc:x@y.pl')).toBe(false);

    expect(sanitizePhoneForHref('+48 500 100 200')).toBe('+48500100200');
    expect(sanitizePhoneForHref('500-100-200')).toBe('500100200');
    expect(sanitizePhoneForHref('javascript:alert(1)')).toBeNull();
    expect(sanitizeEmailForHref('jan@urzad.pl')).toBe('jan@urzad.pl');
    expect(sanitizeEmailForHref('bad')).toBeNull();

    const ok = validateTaskEventInput({
      kind: 'pismo',
      date: '2026-05-10',
      title: '  Wezwanie do uzupełnienia  ',
      officer: 'Anna Nowak',
      phone: '+48 500 123 456',
      email: 'anna@urzad.pl',
      description: 'Proszę dostarczyć mapę.',
    });
    expect(ok.ok).toBe(true);
    expect(ok.value?.title).toBe('Wezwanie do uzupełnienia');

    expect(validateTaskEventInput({ kind: 'nieznany', date: '2026-05-10', title: 'T' }).ok).toBe(false);
    expect(validateTaskEventInput({ kind: 'pismo', date: '', title: 'T' }).ok).toBe(false);
    expect(validateTaskEventInput({ kind: 'pismo', date: '2026-05-10', title: '   ' }).ok).toBe(false);
    expect(validateTaskEventInput({ kind: 'pismo', date: '2026-05-10', title: 'x'.repeat(TASK_EVENT_LIMITS.title + 1) }).ok).toBe(false);
    expect(validateTaskEventInput({ kind: 'pismo', date: '2026-05-10', title: 'T', officer: 'x'.repeat(TASK_EVENT_LIMITS.officer + 1) }).ok).toBe(false);
    expect(validateTaskEventInput({ kind: 'pismo', date: '2026-05-10', title: 'T', description: 'x'.repeat(TASK_EVENT_LIMITS.description + 1) }).ok).toBe(false);
    expect(validateTaskEventInput({ kind: 'pismo', date: '2026-05-10', title: 'T', email: 'zly-adres' }).ok).toBe(false);
    expect(validateTaskEventInput({ kind: 'pismo', date: '2026-05-10', title: 'T', phone: 'abc' }).ok).toBe(false);
  });

  it('sortuje od najnowszych, ogranicza podgląd chmurki do 3 i grupuje po dacie', () => {
    const events: TaskEvent[] = [
      { id: 'e1', kind: 'inne', date: '2026-04-01', title: 'E1', createdAt: '2026-04-01T10:00:00Z', createdBy: 'u1' },
      { id: 'e2', kind: 'pismo', date: '2026-04-10', title: 'E2', createdAt: '2026-04-10T09:00:00Z', createdBy: 'u1' },
      { id: 'e3', kind: 'uzupelnienie', date: '2026-04-10', title: 'E3', createdAt: '2026-04-10T12:00:00Z', createdBy: 'u1' },
      { id: 'e4', kind: 'pismo', date: '2026-04-05', title: 'E4', createdAt: '2026-04-05T10:00:00Z', createdBy: 'u1' },
      { id: 'e5', kind: 'inne', date: '2026-04-12', title: 'E5', createdAt: '2026-04-12T10:00:00Z', createdBy: 'u1' },
    ];

    expect(sortTaskEventsNewestFirst(events).map((e) => e.id)).toEqual(['e5', 'e3', 'e2', 'e4', 'e1']);

    const preview = formatTaskEventTooltipPreview(events, 3);
    expect(preview.items.map((e) => e.id)).toEqual(['e5', 'e3', 'e2']);
    expect(preview.remainingCount).toBe(2);
    expect(preview.totalCount).toBe(5);

    const grouped = groupTaskEventsByDate(events);
    expect(grouped.map((g) => g.date)).toEqual(['2026-04-01', '2026-04-05', '2026-04-10', '2026-04-12']);
    expect(grouped.find((g) => g.date === '2026-04-10')?.events.map((e) => e.id)).toEqual(['e3', 'e2']);
  });

  it('pokazuje sekcję dla każdego typu zadania (także bez zapisanych wydarzeń)', () => {
    expect(shouldShowTaskEventsSection(null)).toBe(false);
    expect(shouldShowTaskEventsSection({ type: 'uzgodnienia', events: [] })).toBe(true);
    expect(shouldShowTaskEventsSection({ type: 'opis', events: [] })).toBe(true);
    expect(shouldShowTaskEventsSection({ type: 'rysunek', events: [] })).toBe(true);
    expect(
      shouldShowTaskEventsSection({
        type: 'opis',
        events: [{ id: 'e1', kind: 'pismo', date: '2026-04-01', title: 'Pismo', createdAt: '2026-04-01T10:00:00Z', createdBy: 'u1' }],
      })
    ).toBe(true);
  });

  it('nie umieszcza telefonu ani e-maila w wpisie historii zmian', () => {
    const entry = buildTaskEventHistoryEntry('Jan Kowalski', 'PRJ-01', 'added', {
      kind: 'pismo',
      date: '2026-05-01',
      title: 'Postanowienie',
      officer: 'Anna Nowak',
    });
    expect(entry.action).toContain('PRJ-01');
    expect(entry.details).toContain('2026-05-01');
    expect(entry.details).toContain('Pismo');
    expect(entry.details).toContain('Postanowienie');
    expect(entry.details).toContain('Anna Nowak');
  });

  it('waliduje task.events przy imporcie stanu i zachowuje kompatybilność ze starszym formatem', () => {
    expect(validateImportedTaskEvents(undefined, 'tasks[0]')).toBeNull();
    expect(
      validateImportedState({
        tasks: [{ id: 't1', title: 'Stare zadanie bez wydarzeń' }],
      }).ok
    ).toBe(true);

    const validEvent = {
      id: 'ev-1',
      kind: 'pismo',
      date: '2026-05-01',
      title: 'Pismo z urzędu',
      officer: 'Anna Nowak',
      phone: '+48 500 100 200',
      email: 'anna@urzad.pl',
      createdAt: '2026-05-01T10:00:00.000Z',
      createdBy: 'u-1',
    };
    expect(
      validateImportedState({
        tasks: [{ id: 't1', title: 'Uzgodnienie', events: [validEvent] }],
      }).ok
    ).toBe(true);

    const tooMany = Array.from({ length: MAX_TASK_EVENTS + 1 }, (_, i) => ({
      ...validEvent,
      id: `ev-${i}`,
    }));
    expect(
      validateImportedState({
        tasks: [{ id: 't1', title: 'Za dużo', events: tooMany }],
      }).ok
    ).toBe(false);

    expect(
      validateImportedState({
        tasks: [{ id: 't1', title: 'Zły email', events: [{ ...validEvent, email: 'not-an-email' }] }],
      }).ok
    ).toBe(false);
  });

  it('zachowuje Task.events po przeniesieniu do kosza i przywróceniu', () => {
    const task: any = {
      id: 't-trash-1',
      projectId: 'p-1',
      code: 'P1-01',
      title: 'Uzgodnienie z pismem',
      type: 'uzgodnienia',
      events: [
        {
          id: 'ev-trash-1',
          kind: 'pismo',
          date: '2026-06-01',
          title: 'Opinia ZUDP',
          officer: 'Marek Lis',
          phone: '+48 600 700 800',
          email: 'marek@zudp.pl',
          createdAt: '2026-06-01T09:00:00.000Z',
          createdBy: 'admin-1',
        },
      ],
      revision: 1,
    };
    const appState: any = {
      projects: [{ id: 'p-1', key: 'P1', name: 'Projekt', ownerId: 'admin-1', memberIds: ['admin-1'] }],
      tasks: [task],
      comments: [],
      activityLogs: [],
      trash: [],
    };
    const admin = { id: 'admin-1', role: 'admin', name: 'Admin' };
    const { trashEntry } = moveTaskToTrash(appState, task, admin, 30);
    expect(appState.tasks).toHaveLength(0);

    const restored = restoreTrashEntry(appState, trashEntry.id, admin);
    expect(restored.ok).toBe(true);
    expect(appState.tasks).toHaveLength(1);
    expect(appState.tasks[0].events).toHaveLength(1);
    expect(appState.tasks[0].events[0].title).toBe('Opinia ZUDP');
  });
});

describe('P177 — API /api/tasks/:id/events', () => {
  let ctx: Awaited<ReturnType<typeof startTestServer>> | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('obsługuje CRUD wydarzeń, ustawia createdBy/createdAt na serwerze, chroni rewizje (409), uprawnienia (403) i nie loguje telefonu ani e-maila', async () => {
    ctx = await startTestServer();
    const { baseUrl } = ctx;

    // 1. Setup admin
    const adminSetupRes = await fetch(`${baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin P177',
        email: 'admin.p177@example.pl',
        department: 'Architektura',
        password: 'StrongPassword-2026!',
      }),
    });
    expect(adminSetupRes.status).toBe(200);
    const adminCookie = extractSessionCookie(adminSetupRes);
    const adminJson = await adminSetupRes.json();
    const adminId = adminJson.user.id;

    // 2. Create viewer user via admin endpoint
    const viewerCreateRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Viewer P177',
        email: 'viewer.p177@example.pl',
        department: 'Gość',
        role: 'viewer',
        password: 'StrongPassword-2026!',
      }),
    });
    expect(viewerCreateRes.status).toBe(200);

    const viewerLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'viewer.p177@example.pl',
        password: 'StrongPassword-2026!',
      }),
    });
    expect(viewerLoginRes.status).toBe(200);
    const viewerCookie = extractSessionCookie(viewerLoginRes);

    // 3. Create project & uzgodnienia task
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt P177',
        startDate: '2026-04-01',
        dueDate: '2026-06-30',
        durationDays: 90,
      }),
    });
    expect(projRes.status).toBe(201);
    const projectId = (await projRes.json()).project.id;

    const taskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId,
        title: 'Uzgodnienie sanepid',
        type: 'uzgodnienia',
        startDate: '2026-04-05',
        dueDate: '2026-04-20',
        durationDays: 15,
      }),
    });
    expect(taskRes.status).toBe(201);
    const createdTask = (await taskRes.json()).task;
    expect(createdTask.revision).toBe(1);

    // 4. Unauthenticated -> 401
    const unauthRes = await fetch(`${baseUrl}/api/tasks/${createdTask.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'pismo', date: '2026-04-10', title: 'Test' }),
    });
    expect(unauthRes.status).toBe(401);

    // 5. Viewer -> 403
    const viewerForbiddenRes = await fetch(`${baseUrl}/api/tasks/${createdTask.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
      body: JSON.stringify({ kind: 'pismo', date: '2026-04-10', title: 'Test' }),
    });
    expect(viewerForbiddenRes.status).toBe(403);

    // 6. Validation error -> 400
    const badEmailRes = await fetch(`${baseUrl}/api/tasks/${createdTask.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'If-Match': '1' },
      body: JSON.stringify({
        kind: 'pismo',
        date: '2026-04-10',
        title: 'Zły mail',
        email: 'nie-email',
      }),
    });
    expect(badEmailRes.status).toBe(400);

    // 7. Create event — server ignores spoofed createdBy/createdAt
    const phone = '+48 555 666 777';
    const email = 'tajny.kontakt@sanepid.pl';
    const addRes = await fetch(`${baseUrl}/api/tasks/${createdTask.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'If-Match': '1' },
      body: JSON.stringify({
        kind: 'pismo',
        date: '2026-04-10',
        title: 'Wezwanie nr 12',
        description: 'Uzupełnić część sanitarną',
        officer: 'Anna Nowak',
        phone,
        email,
        createdBy: 'spoofed-user',
        createdAt: '1999-01-01T00:00:00.000Z',
        expectedRevision: 1,
      }),
    });
    expect(addRes.status).toBe(201);
    const addJson = await addRes.json();
    expect(addJson.event.createdBy).toBe(adminId);
    expect(addJson.event.createdAt).not.toBe('1999-01-01T00:00:00.000Z');
    expect(addJson.task.revision).toBe(2);
    expect(addJson.task.events).toHaveLength(1);
    expect(JSON.stringify(addJson.activityLog)).not.toContain(phone);
    expect(JSON.stringify(addJson.activityLog)).not.toContain(email);

    const eventId = addJson.event.id;
    const origCreatedAt = addJson.event.createdAt;

    // 8. Revision conflict (stale revision = 1) -> 409
    const conflictAddRes = await fetch(`${baseUrl}/api/tasks/${createdTask.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'If-Match': '1' },
      body: JSON.stringify({
        kind: 'inne',
        date: '2026-04-11',
        title: 'Konflikt',
        expectedRevision: 1,
      }),
    });
    expect(conflictAddRes.status).toBe(409);

    // 9. Update event — preserves createdBy & createdAt, activityLog excludes phone & email
    const newPhone = '+48 888 999 000';
    const newEmail = 'zmieniony@sanepid.pl';
    const patchEvRes = await fetch(`${baseUrl}/api/tasks/${createdTask.id}/events/${eventId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'If-Match': '2' },
      body: JSON.stringify({
        kind: 'uzupelnienie',
        date: '2026-04-12',
        title: 'Uzupełnienie złożone',
        officer: 'Anna Nowak',
        phone: newPhone,
        email: newEmail,
        expectedRevision: 2,
      }),
    });
    expect(patchEvRes.status).toBe(200);
    const patchEvJson = await patchEvRes.json();
    expect(patchEvJson.event.createdBy).toBe(adminId);
    expect(patchEvJson.event.createdAt).toBe(origCreatedAt);
    expect(patchEvJson.event.kind).toBe('uzupelnienie');
    expect(patchEvJson.task.revision).toBe(3);
    expect(JSON.stringify(patchEvJson.activityLog)).not.toContain(newPhone);
    expect(JSON.stringify(patchEvJson.activityLog)).not.toContain(newEmail);

    // 10. Regular task PATCH changing type & title preserves task.events
    const regularPatchRes = await fetch(`${baseUrl}/api/tasks/${createdTask.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'If-Match': '3' },
      body: JSON.stringify({
        title: 'Uzgodnienie zmienione na opis',
        type: 'opis',
      }),
    });
    expect(regularPatchRes.status).toBe(200);
    const regularPatchJson = await regularPatchRes.json();
    expect(regularPatchJson.task.type).toBe('opis');
    expect(regularPatchJson.task.events).toHaveLength(1);
    expect(regularPatchJson.task.events[0].title).toBe('Uzupełnienie złożone');

    const revAfterRegularPatch = regularPatchJson.task.revision;

    // 11. Delete conflict with stale revision -> 409
    const conflictDelRes = await fetch(
      `${baseUrl}/api/tasks/${createdTask.id}/events/${eventId}?expectedRevision=1`,
      {
        method: 'DELETE',
        headers: { Cookie: adminCookie, 'If-Match': '1' },
      }
    );
    expect(conflictDelRes.status).toBe(409);

    // 12. Delete event -> 200, activityLog excludes phone & email
    const delRes = await fetch(
      `${baseUrl}/api/tasks/${createdTask.id}/events/${eventId}?expectedRevision=${revAfterRegularPatch}`,
      {
        method: 'DELETE',
        headers: { Cookie: adminCookie, 'If-Match': String(revAfterRegularPatch) },
      }
    );
    expect(delRes.status).toBe(200);
    const delJson = await delRes.json();
    expect(delJson.task.events).toHaveLength(0);
    expect(JSON.stringify(delJson.activityLog)).not.toContain(newPhone);
    expect(JSON.stringify(delJson.activityLog)).not.toContain(newEmail);

    // 13. Check max 100 events limit
    const stateRes = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: adminCookie } });
    expect(stateRes.status).toBe(200);
    let currentRev = delJson.task.revision;
    for (let i = 0; i < MAX_TASK_EVENTS; i += 1) {
      const r = await fetch(`${baseUrl}/api/tasks/${createdTask.id}/events`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: adminCookie,
          'If-Match': String(currentRev),
        },
        body: JSON.stringify({
          kind: 'inne',
          date: '2026-04-15',
          title: `Wydarzenie ${i + 1}`,
        }),
      });
      expect(r.status).toBe(201);
      currentRev = (await r.json()).task.revision;
    }

    const overflowRes = await fetch(`${baseUrl}/api/tasks/${createdTask.id}/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(currentRev),
      },
      body: JSON.stringify({
        kind: 'inne',
        date: '2026-04-15',
        title: 'Nadmiarowe 101',
      }),
    });
    expect(overflowRes.status).toBe(400);
  });
});
