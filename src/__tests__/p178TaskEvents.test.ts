import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import { createApp } from '../../server.js';
import {
  buildTaskEventHistoryEntry,
  calculateEventDueDate,
  calculateEventRawDueDate,
  formatTaskEventTooltipPreview,
  getEventDateLabel,
  getEventDeadlineStatus,
  getTaskEventKindLabel,
  groupTaskEventDeadlinesByDate,
  isPhoneEventKind,
  supportsEventDeadline,
  validateImportedTaskEvents,
  validateTaskEventInput,
} from '../utils/taskEvents.js';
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p178-test-'));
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

describe('P178 — rodzaje telefoniczne i wyliczanie terminów uzupełnienia', () => {
  it('rozpoznaje rodzaje telefoniczne, etykiety i obsługę terminu', () => {
    expect(isPhoneEventKind('telefon_przychodzacy')).toBe(true);
    expect(isPhoneEventKind('telefon_wychodzacy')).toBe(true);
    expect(isPhoneEventKind('pismo')).toBe(false);
    expect(isPhoneEventKind('uzupelnienie')).toBe(false);
    expect(isPhoneEventKind('inne')).toBe(false);

    expect(getTaskEventKindLabel('telefon_przychodzacy')).toBe('Telefon przychodzący');
    expect(getTaskEventKindLabel('telefon_wychodzacy')).toBe('Telefon wychodzący');

    expect(getEventDateLabel('telefon_przychodzacy')).toBe('Data rozmowy');
    expect(getEventDateLabel('telefon_wychodzacy')).toBe('Data rozmowy');
    expect(getEventDateLabel('pismo')).toBe('Data otrzymania');
    expect(getEventDateLabel('uzupelnienie')).toBe('Data otrzymania');

    expect(supportsEventDeadline('pismo')).toBe(true);
    expect(supportsEventDeadline('uzupelnienie')).toBe(true);
    expect(supportsEventDeadline('telefon_przychodzacy')).toBe(false);
    expect(supportsEventDeadline('telefon_wychodzacy')).toBe(false);
    expect(supportsEventDeadline('inne')).toBe(false);
  });

  it('przesuwa termin wypadający w sobotę, niedzielę, święto i na granicy roku', () => {
    // Dzień roboczy (środa 2026-04-08 + 2 = piątek 2026-04-10)
    expect(calculateEventRawDueDate('2026-04-08', 2)).toBe('2026-04-10');
    expect(calculateEventDueDate('2026-04-08', 2)).toBe('2026-04-10');

    // Sobota -> poniedziałek (piątek 2026-04-10 + 1 = sobota 2026-04-11 -> pon. 2026-04-13)
    expect(calculateEventRawDueDate('2026-04-10', 1)).toBe('2026-04-11');
    expect(calculateEventDueDate('2026-04-10', 1)).toBe('2026-04-13');

    // Niedziela -> poniedziałek (piątek 2026-04-10 + 2 = niedziela 2026-04-12 -> pon. 2026-04-13)
    expect(calculateEventDueDate('2026-04-10', 2)).toBe('2026-04-13');

    // Poniedziałek Wielkanocny 2026 (2026-04-06) -> wtorek 2026-04-07
    expect(calculateEventDueDate('2026-04-05', 1)).toBe('2026-04-07');

    // Majówka 2026: 1 maja (pt), 2 maja (sob), 3 maja (ndz) -> pon. 4 maja
    expect(calculateEventDueDate('2026-04-30', 1)).toBe('2026-05-04');

    // Boże Narodzenie 2026: Wigilia (czw 24.12), 25.12 (pt), 26.12 (sob), 27.12 (ndz) -> pon. 28.12
    expect(calculateEventDueDate('2026-12-23', 1)).toBe('2026-12-28');

    // Granica roku: 2026-12-30 + 2 = 2027-01-01 (Nowy Rok, pt) -> sob -> ndz -> pon. 2027-01-04
    expect(calculateEventRawDueDate('2026-12-30', 2)).toBe('2027-01-01');
    expect(calculateEventDueDate('2026-12-30', 2)).toBe('2027-01-04');

    // Poza zakresem 1–365
    expect(calculateEventDueDate('2026-04-08', 0)).toBeNull();
    expect(calculateEventDueDate('2026-04-08', 366)).toBeNull();
    expect(calculateEventDueDate('2026-04-08', 1.5)).toBeNull();
  });

  it('formatuje status pozostałych dni oraz dni po terminie z polską odmianą', () => {
    expect(getEventDeadlineStatus('2026-04-10', '2026-04-11')).toEqual({
      daysRemaining: -1,
      isOverdue: true,
      label: 'po terminie o 1 dzień',
    });
    expect(getEventDeadlineStatus('2026-04-06', '2026-04-11')).toEqual({
      daysRemaining: -5,
      isOverdue: true,
      label: 'po terminie o 5 dni',
    });
    expect(getEventDeadlineStatus('2026-04-11', '2026-04-11')).toEqual({
      daysRemaining: 0,
      isOverdue: false,
      label: 'termin dzisiaj',
    });
    expect(getEventDeadlineStatus('2026-04-12', '2026-04-11').label).toBe('pozostał 1 dzień');
    expect(getEventDeadlineStatus('2026-04-14', '2026-04-11').label).toBe('pozostały 3 dni');
    expect(getEventDeadlineStatus('2026-04-23', '2026-04-11').label).toBe('pozostało 12 dni');
    expect(getEventDeadlineStatus('2026-05-03', '2026-04-11').label).toBe('pozostały 22 dni');
  });

  it('waliduje ręczny dueDate, zakres replyDays 1–365 i przelicza dueDate na podstawie replyDays', () => {
    // Ręczny dueDate wcześniejszy niż data otrzymania -> błąd
    const tooEarly = validateTaskEventInput({
      kind: 'pismo',
      date: '2026-05-10',
      dueDate: '2026-05-09',
      title: 'Pismo',
    });
    expect(tooEarly.ok).toBe(false);
    expect(tooEarly.field).toBe('dueDate');

    // Ręczny dueDate równy dacie otrzymania -> OK
    const sameDay = validateTaskEventInput({
      kind: 'pismo',
      date: '2026-05-10',
      dueDate: '2026-05-10',
      title: 'Pismo pilne',
    });
    expect(sameDay.ok).toBe(true);
    expect(sameDay.value?.dueDate).toBe('2026-05-10');
    expect(sameDay.value?.replyDays).toBeUndefined();

    // Zakres replyDays 1–365
    expect(
      validateTaskEventInput({ kind: 'uzupelnienie', date: '2026-05-10', replyDays: 0, title: 'U' }).ok
    ).toBe(false);
    expect(
      validateTaskEventInput({ kind: 'uzupelnienie', date: '2026-05-10', replyDays: 366, title: 'U' }).ok
    ).toBe(false);
    expect(
      validateTaskEventInput({ kind: 'uzupelnienie', date: '2026-05-10', replyDays: 1.5, title: 'U' }).ok
    ).toBe(false);
    expect(
      validateTaskEventInput({ kind: 'uzupelnienie', date: '2026-05-10', replyDays: 'abc', title: 'U' }).ok
    ).toBe(false);

    const minOk = validateTaskEventInput({
      kind: 'uzupelnienie',
      date: '2026-04-30',
      replyDays: 1,
      dueDate: '2026-05-01', // niepoprawnie podsunięta data z klienta -> nadpisana!
      title: 'Wezwanie',
    });
    expect(minOk.ok).toBe(true);
    expect(minOk.value?.replyDays).toBe(1);
    expect(minOk.value?.dueDate).toBe('2026-05-04');

    const maxOk = validateTaskEventInput({
      kind: 'pismo',
      date: '2026-01-05',
      replyDays: 365,
      title: 'Długi termin',
    });
    expect(maxOk.ok).toBe(true);
    expect(maxOk.value?.replyDays).toBe(365);

    // Termin na telefonie / inne -> odrzucony
    expect(
      validateTaskEventInput({
        kind: 'telefon_przychodzacy',
        date: '2026-04-10',
        dueDate: '2026-04-20',
        title: 'Rozmowa',
      }).ok
    ).toBe(false);
    expect(
      validateTaskEventInput({
        kind: 'inne',
        date: '2026-04-10',
        replyDays: 7,
        title: 'Notatka',
      }).ok
    ).toBe(false);

    // Poprawny telefon przychodzący i wychodzący + import
    const phoneIn = {
      id: 'ev-ph-1',
      kind: 'telefon_przychodzacy',
      date: '2026-04-10',
      title: 'Rozmowa z urzędem',
      officer: 'Anna Nowak',
      phone: '+48 500 100 200',
    };
    const phoneOut = {
      id: 'ev-ph-2',
      kind: 'telefon_wychodzacy',
      date: '2026-04-11',
      title: 'Oddzwonienie do urzędu',
    };
    expect(validateImportedTaskEvents([phoneIn, phoneOut], 'tasks[0]')).toBeNull();
    expect(
      validateImportedTaskEvents(
        [{ id: 'bad', kind: 'pismo', date: '2026-05-10', dueDate: '2026-05-01', title: 'X' }],
        'tasks[0]'
      )
    ).not.toBeNull();
  });

  it('nie wypuszcza wydarzenia z nadchodzącym terminem poza limit 3 pozycji w chmurce i grupuje terminy', () => {
    const events: TaskEvent[] = [
      {
        id: 'old-deadline',
        kind: 'uzupelnienie',
        date: '2026-04-01',
        dueDate: '2026-04-25',
        replyDays: 24,
        title: 'Stare wezwanie z nadchodzącym terminem',
        createdAt: '2026-04-01T10:00:00Z',
        createdBy: 'u1',
      },
      { id: 'n1', kind: 'inne', date: '2026-04-10', title: 'N1', createdAt: '2026-04-10T10:00:00Z', createdBy: 'u1' },
      { id: 'n2', kind: 'telefon_przychodzacy', date: '2026-04-11', title: 'N2', createdAt: '2026-04-11T10:00:00Z', createdBy: 'u1' },
      { id: 'n3', kind: 'telefon_wychodzacy', date: '2026-04-12', title: 'N3', createdAt: '2026-04-12T10:00:00Z', createdBy: 'u1' },
      { id: 'n4', kind: 'pismo', date: '2026-04-13', title: 'N4', createdAt: '2026-04-13T10:00:00Z', createdBy: 'u1' },
    ];

    const preview = formatTaskEventTooltipPreview(events, 3, '2026-04-15');
    expect(preview.items.map((e) => e.id)).toContain('old-deadline');
    expect(preview.items).toHaveLength(3);
    expect(preview.remainingCount).toBe(2);
    expect(preview.totalCount).toBe(5);

    const groupedDeadlines = groupTaskEventDeadlinesByDate(events);
    expect(groupedDeadlines).toHaveLength(1);
    expect(groupedDeadlines[0].date).toBe('2026-04-25');
    expect(groupedDeadlines[0].events[0].id).toBe('old-deadline');

    const hist = buildTaskEventHistoryEntry('Admin', 'ZAD-1', 'added', {
      kind: 'uzupelnienie',
      date: '2026-04-01',
      dueDate: '2026-04-25',
      replyDays: 24,
      title: 'Wezwanie',
      officer: 'Anna Nowak',
    });
    expect(hist.details).toContain('Uzupełnić do: 2026-04-25 (24 dni)');
  });
});

describe('P178 — API wydarzeń i zmiany priorytetu zadania', () => {
  let srv: Awaited<ReturnType<typeof startTestServer>> | null = null;

  afterEach(async () => {
    if (srv) {
      await srv.close();
      srv = null;
    }
  });

  it('przelicza termin po stronie serwera, zapisuje rodzaje telefoniczne oraz loguje zmianę priorytetu z RBAC i 409', async () => {
    srv = await startTestServer();

    const adminRes = await fetch(`${srv.baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin P178',
        email: 'admin.p178@example.pl',
        department: 'Architektura',
        password: 'StrongPassword-2026!',
      }),
    });
    expect(adminRes.status).toBe(200);
    const adminCookie = extractSessionCookie(adminRes);

    // Użytkownik tylko do odczytu (bez tasks.edit)
    const viewerCreateRes = await fetch(`${srv.baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Viewer P178',
        email: 'viewer.p178@example.pl',
        department: 'Gość',
        password: 'StrongPassword-2026!',
        role: 'viewer',
      }),
    });
    expect(viewerCreateRes.status).toBe(200);
    const viewerLoginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'viewer.p178@example.pl',
        password: 'StrongPassword-2026!',
      }),
    });
    expect(viewerLoginRes.status).toBe(200);
    const viewerCookie = extractSessionCookie(viewerLoginRes);

    const projRes = await fetch(`${srv.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt P178',
        startDate: '2026-04-01',
        dueDate: '2026-06-30',
        durationDays: 90,
      }),
    });
    expect(projRes.status).toBe(201);
    const { project } = await projRes.json();

    const taskRes = await fetch(`${srv.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Uzgodnienie P178',
        type: 'uzgodnienia',
        priority: 'normal',
        startDate: '2026-04-10',
        dueDate: '2026-04-30',
        durationDays: 20,
      }),
    });
    expect(taskRes.status).toBe(201);
    const { task } = await taskRes.json();
    let rev = task.revision ?? 1;

    // 1. Telefon przychodzący
    const phoneRes = await fetch(`${srv.baseUrl}/api/tasks/${task.id}/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(rev),
      },
      body: JSON.stringify({
        kind: 'telefon_przychodzacy',
        date: '2026-04-15',
        title: 'Telefon z urzędu',
        phone: '+48 500 200 300',
        expectedRevision: rev,
      }),
    });
    expect(phoneRes.status).toBe(201);
    const phoneJson = await phoneRes.json();
    expect(phoneJson.event.kind).toBe('telefon_przychodzacy');
    expect(phoneJson.event.dueDate).toBeUndefined();
    rev = phoneJson.task.revision;

    // 2. Uzupełnienie z replyDays — serwer nadpisuje błędną datę z klienta
    const uzpRes = await fetch(`${srv.baseUrl}/api/tasks/${task.id}/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(rev),
      },
      body: JSON.stringify({
        kind: 'uzupelnienie',
        date: '2026-12-30',
        replyDays: 2,
        dueDate: '2027-01-01',
        title: 'Wezwanie z końca roku',
        expectedRevision: rev,
      }),
    });
    expect(uzpRes.status).toBe(201);
    const uzpJson = await uzpRes.json();
    expect(uzpJson.event.replyDays).toBe(2);
    expect(uzpJson.event.dueDate).toBe('2027-01-04');
    rev = uzpJson.task.revision;

    // 3. Odrzucenie niepoprawnego ręcznego dueDate < date
    const badDueRes = await fetch(`${srv.baseUrl}/api/tasks/${task.id}/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(rev),
      },
      body: JSON.stringify({
        kind: 'pismo',
        date: '2026-05-10',
        dueDate: '2026-05-05',
        title: 'Zły termin',
        expectedRevision: rev,
      }),
    });
    expect(badDueRes.status).toBe(400);

    // 4. Viewer nie może zmienić priorytetu zadania (403)
    const viewerPatch = await fetch(`${srv.baseUrl}/api/tasks/${task.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: viewerCookie,
        'If-Match': String(rev),
      },
      body: JSON.stringify({ priority: 'critical', expectedRevision: rev }),
    });
    expect(viewerPatch.status).toBe(403);

    // 5. Konflikt wersji przy zmianie priorytetu (409)
    const stalePatch = await fetch(`${srv.baseUrl}/api/tasks/${task.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(rev - 1),
      },
      body: JSON.stringify({ priority: 'critical', expectedRevision: rev - 1 }),
    });
    expect(stalePatch.status).toBe(409);

    // 6. Poprawna zmiana priorytetu na krytyczny -> 200 i wpis w historii zmian
    const okPatch = await fetch(`${srv.baseUrl}/api/tasks/${task.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(rev),
      },
      body: JSON.stringify({ priority: 'critical', expectedRevision: rev }),
    });
    expect(okPatch.status).toBe(200);
    const okJson = await okPatch.json();
    expect(okJson.task.priority).toBe('critical');
    expect(okJson.activityLog).toBeTruthy();
    expect(okJson.activityLog.action).toContain('zmienił priorytet zadania');
    expect(okJson.activityLog.details).toContain('Krytyczny (P1)');

    // Weryfikacja, że wpis przetrwał w /api/state
    const stateRes = await fetch(`${srv.baseUrl}/api/state`, {
      headers: { Cookie: adminCookie },
    });
    const stateJson = await stateRes.json();
    const savedLogs = stateJson.state.activityLogs || [];
    expect(savedLogs.some((l: any) => l.id === okJson.activityLog.id)).toBe(true);
  });
});
