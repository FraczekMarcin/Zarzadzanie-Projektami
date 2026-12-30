import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { createApp, type CreateAppOptions } from '../../server.js';
import type { Task, TaskStatusOption } from '../types/index.js';
import { buildGanttReschedulePreview } from '../utils/ganttDrag.js';
import { DEFAULT_TASK_STATUSES } from '../utils/taskMeta.js';
import {
  getTaskLockBarLabel,
  getTaskLockErrorMessage,
  isTaskLocked,
  isTaskStarted,
  planReschedule,
} from '../utils/taskReschedule.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_PASS = 'Granit-Blokada-2026!';

interface TestServerContext {
  baseUrl: string;
  dataDir: string;
  close: () => Promise<void>;
}

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  return {
    projectId: 'prj-1',
    code: overrides.id.toUpperCase(),
    title: `Zadanie ${overrides.id}`,
    description: '',
    type: 'task',
    priority: 'normal',
    status: 'to_do',
    assigneeId: 'usr-1',
    reporterId: 'usr-1',
    startDate: '2026-04-01',
    dueDate: '2026-04-05',
    durationDays: 5,
    progress: 0,
    tags: [],
    revision: 1,
    createdAt: '2026-04-01T08:00:00.000Z',
    updatedAt: '2026-04-01T08:00:00.000Z',
    ...overrides,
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
  return '';
}

async function startServer(overrides: Partial<CreateAppOptions> = {}): Promise<TestServerContext> {
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p142-'));
  const shouldCleanupDir = !overrides.dataDir;
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    setupToken: '',
    googleSyncDisableTimers: true,
    backupWatchDisableTimers: true,
    diskWatchDisableTimers: true,
    remindersDisableTimers: true,
    weeklySummaryDisableTimers: true,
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
    throw new Error('Brak portu testowego');
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    dataDir,
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await instance.close();
      if (shouldCleanupDir) {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
}

async function setupAdmin(baseUrl: string): Promise<{ cookie: string }> {
  const res = await fetch(`${baseUrl}/api/auth/setup-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Admin P142',
      email: 'admin-p142@pracownia.pl',
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  return { cookie: extractSessionCookie(res) };
}

describe('P142: isTaskLocked i isTaskStarted', () => {
  it('rozpoznaje zadania zakończone po statusie done, niestandardowym isClosed oraz progress === 100', () => {
    const customStatuses: TaskStatusOption[] = [
      ...DEFAULT_TASK_STATUSES,
      {
        id: 'closed_custom',
        label: 'Zamknięte ręcznie',
        color: 'emerald',
        order: 90,
        isDefault: false,
        isClosed: true,
      },
      {
        id: 'custom_started',
        label: 'W uzgodnieniu',
        color: 'sky',
        order: 91,
        isDefault: false,
        isClosed: false,
      },
    ];

    expect(isTaskLocked(makeTask({ id: 't1', status: 'done', progress: 0 }), customStatuses)).toBe('zakonczone');
    expect(isTaskLocked(makeTask({ id: 't2', status: 'closed_custom', progress: 40 }), customStatuses)).toBe('zakonczone');
    expect(isTaskLocked(makeTask({ id: 't3', status: 'in_progress', progress: 100 }), customStatuses)).toBe('zakonczone');
    expect(isTaskLocked(makeTask({ id: 't4', status: 'blocked', progress: 100 }), customStatuses)).toBe('zakonczone');
    expect(isTaskLocked(makeTask({ id: 't5', status: 'cancelled', progress: 100, isOfficialDeadline: true }), customStatuses)).toBeNull();
  });

  it('blokuje zadania rozpoczęte z terminem urzędowym i nie blokuje nierozpoczętych', () => {
    const baseStatuses: TaskStatusOption[] = [
      ...DEFAULT_TASK_STATUSES,
      {
        id: 'custom_open',
        label: 'Nowe domyślne',
        color: 'slate',
        order: 2,
        isDefault: true,
        isClosed: false,
      },
      {
        id: 'custom_in_review',
        label: 'Weryfikacja zewnętrzna',
        color: 'amber',
        order: 4,
        isDefault: false,
        isClosed: false,
      },
    ];
    const customStatuses: TaskStatusOption[] = baseStatuses.map((s) =>
      s.id === 'to_do' ? { ...s, isDefault: false } : s
    );

    // Rozpoczęte + termin urzędowy -> zablokowane
    expect(isTaskLocked(makeTask({ id: 'o1', status: 'in_progress', progress: 0, isOfficialDeadline: true }))).toBe(
      'termin_urzedowy_rozpoczete'
    );
    expect(isTaskLocked(makeTask({ id: 'o2', status: 'review', progress: 0, isOfficialDeadline: true }))).toBe(
      'termin_urzedowy_rozpoczete'
    );
    expect(isTaskLocked(makeTask({ id: 'o3', status: 'to_do', progress: 10, isOfficialDeadline: true }))).toBe(
      'termin_urzedowy_rozpoczete'
    );
    expect(isTaskLocked(makeTask({ id: 'o4', status: 'blocked', progress: 5, isOfficialDeadline: true }))).toBe(
      'termin_urzedowy_rozpoczete'
    );
    expect(
      isTaskLocked(makeTask({ id: 'o5', status: 'custom_in_review', progress: 0, isOfficialDeadline: true }), customStatuses)
    ).toBe('termin_urzedowy_rozpoczete');

    // Nierozpoczęte + termin urzędowy -> ruchome
    expect(isTaskStarted(makeTask({ id: 'u1', status: 'to_do', progress: 0 }))).toBe(false);
    expect(isTaskLocked(makeTask({ id: 'u1', status: 'to_do', progress: 0, isOfficialDeadline: true }))).toBeNull();
    expect(isTaskLocked(makeTask({ id: 'u2', status: 'waiting', progress: 0, isOfficialDeadline: true }))).toBeNull();
    expect(isTaskLocked(makeTask({ id: 'u3', status: 'blocked', progress: 0, isOfficialDeadline: true }))).toBeNull();
    expect(
      isTaskLocked(makeTask({ id: 'u4', status: 'custom_open', progress: 0, isOfficialDeadline: true }), customStatuses)
    ).toBeNull();

    // Dokładne komunikaty PL
    expect(getTaskLockErrorMessage('zakonczone')).toBe('Zadanie zakończone nie może być przesunięte.');
    expect(getTaskLockErrorMessage('termin_urzedowy_rozpoczete')).toBe(
      'Zadanie z terminem urzędowym, które jest rozpoczęte, nie może być przesunięte.'
    );
    expect(getTaskLockBarLabel('zakonczone')).toBe('Zakończone – nie można przesunąć');
    expect(getTaskLockBarLabel('termin_urzedowy_rozpoczete')).toBe(
      'Termin urzędowy (rozpoczęte) – nie można przesunąć'
    );
  });
});

describe('P142: planReschedule i podgląd klienta', () => {
  it('odrzuca przeciąganie zadania zakończonego oraz rozpoczętego z terminem urzędowym z dokładnym komunikatem PL', () => {
    const tasks: Task[] = [
      makeTask({ id: 'done', status: 'done', progress: 100 }),
      makeTask({ id: 'pct100', status: 'in_progress', progress: 100 }),
      makeTask({ id: 'offStarted', status: 'in_progress', progress: 20, isOfficialDeadline: true }),
      makeTask({ id: 'offOpen', status: 'to_do', progress: 0, isOfficialDeadline: true }),
    ];

    expect(planReschedule(tasks, 'done', '2026-04-03', '2026-04-07').error).toBe(
      'Zadanie zakończone nie może być przesunięte.'
    );
    expect(planReschedule(tasks, 'pct100', '2026-04-03', '2026-04-07').error).toBe(
      'Zadanie zakończone nie może być przesunięte.'
    );
    expect(planReschedule(tasks, 'offStarted', '2026-04-03', '2026-04-07').error).toBe(
      'Zadanie z terminem urzędowym, które jest rozpoczęte, nie może być przesunięte.'
    );

    const openOfficial = planReschedule(tasks, 'offOpen', '2026-04-03', '2026-04-07');
    expect(openOfficial.error).toBeUndefined();
    expect(openOfficial.changes).toEqual([
      { id: 'offOpen', startDate: '2026-04-03', dueDate: '2026-04-07', reason: 'self' },
    ]);
  });

  it('pomija zablokowane podzadania i następniki, zatrzymuje kaskadę, zwraca skipped i ostrzeżenie o konflikcie zależności', () => {
    const tasks: Task[] = [
      makeTask({ id: 'root', code: 'ETAP-1', title: 'Projekt koncepcyjny', startDate: '2026-04-01', dueDate: '2026-04-05' }),
      makeTask({
        id: 'subDone',
        code: 'POD-1',
        title: 'Inwentaryzacja',
        parentId: 'root',
        status: 'done',
        progress: 100,
        startDate: '2026-04-01',
        dueDate: '2026-04-02',
      }),
      makeTask({
        id: 'afterSubDone',
        blockingTaskIds: ['subDone'],
        status: 'to_do',
        startDate: '2026-04-03',
        dueDate: '2026-04-04',
      }),
      makeTask({
        id: 'subOffStarted',
        code: 'POD-2',
        title: 'Wniosek do urzędu',
        parentId: 'root',
        status: 'in_progress',
        progress: 15,
        isOfficialDeadline: true,
        startDate: '2026-04-02',
        dueDate: '2026-04-05',
      }),
      makeTask({
        id: 'succOffStarted',
        code: 'NAS-1',
        title: 'Decyzja środowiskowa',
        blockingTaskIds: ['root'],
        status: 'in_progress',
        progress: 30,
        isOfficialDeadline: true,
        startDate: '2026-04-05',
        dueDate: '2026-04-12',
      }),
      makeTask({
        id: 'afterSuccOff',
        blockingTaskIds: ['succOffStarted'],
        status: 'to_do',
        startDate: '2026-04-13',
        dueDate: '2026-04-15',
      }),
      makeTask({
        id: 'succOffUnstarted',
        code: 'NAS-2',
        title: 'Zgłoszenie robót',
        blockingTaskIds: ['root'],
        status: 'to_do',
        progress: 0,
        isOfficialDeadline: true,
        startDate: '2026-04-05',
        dueDate: '2026-04-08',
      }),
    ];

    const plan = planReschedule(tasks, 'root', '2026-04-04', '2026-04-08');
    expect(plan.error).toBeUndefined();
    expect(plan.changes).toEqual([
      { id: 'root', startDate: '2026-04-04', dueDate: '2026-04-08', reason: 'self' },
      { id: 'succOffUnstarted', startDate: '2026-04-08', dueDate: '2026-04-11', reason: 'successor' },
    ]);
    expect(plan.skipped).toEqual([
      { id: 'subDone', reason: 'zakonczone' },
      { id: 'subOffStarted', reason: 'termin_urzedowy_rozpoczete' },
      { id: 'succOffStarted', reason: 'termin_urzedowy_rozpoczete' },
    ]);
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toMatchObject({
      predecessorId: 'root',
      successorId: 'succOffStarted',
      predecessorNewDueDate: '2026-04-08',
      successorStartDate: '2026-04-05',
    });
    expect(plan.warnings[0].message.startsWith('Konflikt z zależnością: ')).toBe(true);

    // Podgląd klienta zwraca identyczny wynik
    const preview = buildGanttReschedulePreview(tasks, 'root', '2026-04-04', '2026-04-08');
    expect(preview.changes).toEqual(plan.changes);
    expect(preview.skipped).toEqual(plan.skipped);
    expect(preview.warnings).toEqual(plan.warnings);
    expect(preview.skippedItems.map((i) => ({ id: i.id, reasonLabel: i.reasonLabel }))).toEqual([
      { id: 'subDone', reasonLabel: 'Zakończone' },
      { id: 'subOffStarted', reasonLabel: 'Termin urzędowy (rozpoczęte)' },
      { id: 'succOffStarted', reasonLabel: 'Termin urzędowy (rozpoczęte)' },
    ]);
  });
});

describe('P142: POST /api/tasks/:id/reschedule (HTTP)', () => {
  let ctx: TestServerContext | null = null;
  let sharedDataDir: string | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
    if (sharedDataDir) {
      fs.rmSync(sharedDataDir, { recursive: true, force: true });
      sharedDataDir = null;
    }
  });

  it('zwraca 400 z dokładnymi komunikatami dla zadań zablokowanych i nie rusza ich dat w kaskadzie ani przez applyDependencyRules', async () => {
    sharedDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p142-http-'));
    ctx = await startServer({ dataDir: sharedDataDir });
    const admin = await setupAdmin(ctx.baseUrl);

    const prjRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        name: 'Projekt Blokady P142',
        startDate: '2026-04-01',
        dueDate: '2026-06-30',
      }),
    });
    expect(prjRes.status).toBe(201);
    const projectId = (await prjRes.json()).project.id as string;

    const baseUrl = ctx.baseUrl;
    const createTask = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
        body: JSON.stringify({ projectId, ...payload }),
      });
      expect(res.status).toBe(201);
      return (await res.json()).task;
    };

    const root = await createTask({
      title: 'Etap bazowy',
      startDate: '2026-04-01',
      dueDate: '2026-04-05',
      durationDays: 5,
    });
    const doneTask = await createTask({
      title: 'Zadanie zakończone',
      status: 'done',
      progress: 100,
      startDate: '2026-04-01',
      dueDate: '2026-04-03',
      durationDays: 3,
    });
    const offStarted = await createTask({
      title: 'Termin urzędowy rozpoczęty',
      blockingTaskIds: [root.id],
      status: 'in_progress',
      progress: 25,
      isOfficialDeadline: true,
      startDate: '2026-04-05',
      dueDate: '2026-04-10',
      durationDays: 6,
    });
    const blockedPct100 = await createTask({
      title: 'Parent zablokowany 100%',
      blockingTaskIds: [root.id],
      status: 'blocked',
      progress: 0,
      startDate: '2026-04-05',
      dueDate: '2026-04-08',
      durationDays: 4,
    });
    const blockedDone = await createTask({
      title: 'Zadanie zakończone zależne od korzenia',
      blockingTaskIds: [root.id],
      status: 'done',
      progress: 100,
      startDate: '2026-04-05',
      dueDate: '2026-04-08',
      durationDays: 4,
    });
    // Symuluj zadanie ze statusem 'blocked' i progress === 100 (np. po wcześniejszych zmianach stanu)
    const statePath = path.join(sharedDataDir, 'app_state.json');
    const rawState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const diskBlocked100 = rawState.tasks.find((t: any) => t.id === blockedPct100.id);
    diskBlocked100.progress = 100;
    diskBlocked100.startDate = '2026-04-05';
    diskBlocked100.dueDate = '2026-04-08';
    const diskOffStarted = rawState.tasks.find((t: any) => t.id === offStarted.id);
    diskOffStarted.status = 'in_progress';
    diskOffStarted.progress = 25;
    diskOffStarted.startDate = '2026-04-05';
    diskOffStarted.dueDate = '2026-04-10';
    fs.writeFileSync(statePath, JSON.stringify(rawState, null, 2), 'utf8');

    // Zrestartuj instancję serwera na tym samym dataDir, aby wczytała zmodyfikowany app_state.json
    await ctx.close();
    ctx = await startServer({ dataDir: sharedDataDir });
    const loginRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin-p142@pracownia.pl', password: ADMIN_PASS }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractSessionCookie(loginRes);

    // 1. Przesunięcie zakończonego -> 400
    const resDone = await fetch(`${ctx.baseUrl}/api/tasks/${doneTask.id}/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ startDate: '2026-04-04', dueDate: '2026-04-06' }),
    });
    expect(resDone.status).toBe(400);
    expect((await resDone.json()).error).toBe('Zadanie zakończone nie może być przesunięte.');

    // 2. Przesunięcie rozpoczętego z terminem urzędowym -> 400
    const resOff = await fetch(`${ctx.baseUrl}/api/tasks/${offStarted.id}/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ startDate: '2026-04-08', dueDate: '2026-04-13' }),
    });
    expect(resOff.status).toBe(400);
    expect((await resOff.json()).error).toBe(
      'Zadanie z terminem urzędowym, które jest rozpoczęte, nie może być przesunięte.'
    );

    // 3. Przesunięcie korzenia -> 200, zadania zablokowane pozostają nietknięte i są w skipped + warnings
    const resRoot = await fetch(`${ctx.baseUrl}/api/tasks/${root.id}/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ startDate: '2026-04-04', dueDate: '2026-04-08' }),
    });
    expect(resRoot.status).toBe(200);
    const data = await resRoot.json();
    expect(data.skipped).toEqual(
      expect.arrayContaining([
        { id: offStarted.id, reason: 'termin_urzedowy_rozpoczete' },
        { id: blockedDone.id, reason: 'zakonczone' },
      ])
    );
    expect(data.skipped.some((s: any) => s.id === blockedPct100.id)).toBe(false);
    expect(data.warnings.length).toBeGreaterThanOrEqual(1);
    expect(data.warnings.some((w: any) => w.message.startsWith('Konflikt z zależnością: '))).toBe(true);

    const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(persisted.tasks.find((t: any) => t.id === doneTask.id)).toMatchObject({
      startDate: '2026-04-01',
      dueDate: '2026-04-03',
    });
    expect(persisted.tasks.find((t: any) => t.id === offStarted.id)).toMatchObject({
      startDate: '2026-04-05',
      dueDate: '2026-04-10',
    });
    expect(persisted.tasks.find((t: any) => t.id === blockedDone.id)).toMatchObject({
      startDate: '2026-04-05',
      dueDate: '2026-04-08',
    });
    // P183: status 'blocked' (niezakończony) z progress=100 jest przy odczycie ograniczany do 99% i nie jest blokowany jako zakończone
    expect(persisted.tasks.find((t: any) => t.id === blockedPct100.id)).toMatchObject({
      status: 'blocked',
      progress: 99,
    });
    expect(persisted.tasks.find((t: any) => t.id === root.id)).toMatchObject({
      startDate: '2026-04-04',
      dueDate: '2026-04-08',
    });
  });
});
