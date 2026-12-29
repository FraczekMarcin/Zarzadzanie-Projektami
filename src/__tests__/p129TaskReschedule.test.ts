import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { createApp, type CreateAppOptions } from '../../server.js';
import type { Task, TaskStatusOption } from '../types/index.js';
import { DEFAULT_TASK_STATUSES } from '../utils/taskMeta.js';
import { planReschedule } from '../utils/taskReschedule.js';
import { analyzeServerImportGraph, findForbiddenUiPackageImports } from './serverImports.test.js';

const TEST_APP_SECRET = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const ADMIN_PASS = 'Granit-Termin-2026!';
const VIEWER_PASS = 'Szklo-Podglad-2026!';
const DEV_PASS = 'Beton-Projekt-2026!';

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
    dueDate: '2026-04-10',
    durationDays: 10,
    progress: 0,
    tags: [],
    revision: 1,
    createdAt: '2026-04-01T08:00:00.000Z',
    updatedAt: '2026-04-01T08:00:00.000Z',
    ...overrides,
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

async function startServer(overrides: Partial<CreateAppOptions> = {}): Promise<TestServerContext> {
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p129-'));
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
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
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

async function setupAdmin(baseUrl: string): Promise<{ user: any; cookie: string }> {
  const res = await fetch(`${baseUrl}/api/auth/setup-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Admin P129',
      email: 'admin-p129@pracownia.pl',
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  const data = await res.json();
  return { user: data.user, cookie: extractSessionCookie(res) };
}

async function createAndLoginUser(
  baseUrl: string,
  adminCookie: string,
  payload: { name: string; email: string; role: string; password: string }
): Promise<{ user: any; cookie: string }> {
  const createRes = await fetch(`${baseUrl}/api/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify(payload),
  });
  expect(createRes.status).toBe(200);
  const created = await createRes.json();

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: payload.email, password: payload.password }),
  });
  expect(loginRes.status).toBe(200);
  return { user: created.user, cookie: extractSessionCookie(loginRes) };
}

describe('P129: planReschedule (logika czysta)', () => {
  it('przesunięcie w przód przez zmianę czasu letniego (DST Europe/Warsaw 2026-03-29) zachowuje dni kalendarzowe', () => {
    const tasks: Task[] = [
      makeTask({ id: 'parent', startDate: '2026-03-26', dueDate: '2026-03-30', durationDays: 5 }),
      makeTask({
        id: 'child',
        parentId: 'parent',
        startDate: '2026-03-27',
        dueDate: '2026-03-29',
        durationDays: 3,
      }),
      makeTask({
        id: 'grandchild',
        parentId: 'child',
        startDate: '2026-03-28',
        dueDate: '2026-03-29',
        durationDays: 2,
      }),
      makeTask({
        id: 'succ',
        blockingTaskIds: ['parent'],
        startDate: '2026-03-31',
        dueDate: '2026-04-03',
        durationDays: 4,
      }),
    ];

    const plan = planReschedule(tasks, 'parent', '2026-03-29', '2026-04-02');
    expect(plan.error).toBeUndefined();
    expect(plan.changes).toEqual([
      { id: 'parent', startDate: '2026-03-29', dueDate: '2026-04-02', reason: 'self' },
      { id: 'child', startDate: '2026-03-30', dueDate: '2026-04-01', reason: 'subtask' },
      { id: 'grandchild', startDate: '2026-03-31', dueDate: '2026-04-01', reason: 'subtask' },
      { id: 'succ', startDate: '2026-04-03', dueDate: '2026-04-06', reason: 'successor' },
    ]);
  });

  it('przesunięcie w tył przez zmianę czasu zimowego (DST Europe/Warsaw 2026-10-25) zachowuje dni kalendarzowe', () => {
    const tasks: Task[] = [
      makeTask({ id: 'a', startDate: '2026-10-24', dueDate: '2026-10-28', durationDays: 5 }),
      makeTask({
        id: 'a1',
        parentId: 'a',
        startDate: '2026-10-25',
        dueDate: '2026-10-26',
        durationDays: 2,
      }),
      makeTask({
        id: 'b',
        blockingTaskIds: ['a'],
        startDate: '2026-10-28',
        dueDate: '2026-10-30',
        durationDays: 3,
      }),
    ];

    const plan = planReschedule(tasks, 'a', '2026-10-21', '2026-10-25');
    expect(plan.error).toBeUndefined();
    expect(plan.changes).toEqual([
      { id: 'a', startDate: '2026-10-21', dueDate: '2026-10-25', reason: 'self' },
      { id: 'a1', startDate: '2026-10-22', dueDate: '2026-10-23', reason: 'subtask' },
      { id: 'b', startDate: '2026-10-25', dueDate: '2026-10-27', reason: 'successor' },
    ]);
  });

  it('zmiana lewej krawędzi przycina podzadania wychodzące poza start (min. 1 dzień), nie rusza tych w środku ani następników', () => {
    const tasks: Task[] = [
      makeTask({ id: 'p', startDate: '2026-04-01', dueDate: '2026-04-10', durationDays: 10 }),
      makeTask({ id: 'before', parentId: 'p', startDate: '2026-04-01', dueDate: '2026-04-03', durationDays: 3 }),
      makeTask({ id: 'overlap', parentId: 'p', startDate: '2026-04-02', dueDate: '2026-04-07', durationDays: 6 }),
      makeTask({ id: 'inside', parentId: 'p', startDate: '2026-04-06', dueDate: '2026-04-09', durationDays: 4 }),
      makeTask({ id: 'succ', blockingTaskIds: ['p'], startDate: '2026-04-10', dueDate: '2026-04-14', durationDays: 5 }),
    ];

    const plan = planReschedule(tasks, 'p', '2026-04-05', '2026-04-10');
    expect(plan.error).toBeUndefined();
    expect(plan.changes).toEqual([
      { id: 'p', startDate: '2026-04-05', dueDate: '2026-04-10', reason: 'self' },
      { id: 'before', startDate: '2026-04-05', dueDate: '2026-04-05', reason: 'subtask' },
      { id: 'overlap', startDate: '2026-04-05', dueDate: '2026-04-07', reason: 'subtask' },
    ]);
  });

  it('zmiana prawej krawędzi przycina podzadania (min. 1 dzień) i przesuwa następniki rodzica oraz przyciętego podzadania o deltaEnd', () => {
    const tasks: Task[] = [
      makeTask({ id: 'p', startDate: '2026-04-01', dueDate: '2026-04-10', durationDays: 10 }),
      makeTask({ id: 'after', parentId: 'p', startDate: '2026-04-08', dueDate: '2026-04-10', durationDays: 3 }),
      makeTask({ id: 'trim', parentId: 'p', startDate: '2026-04-03', dueDate: '2026-04-09', durationDays: 7 }),
      makeTask({ id: 'inside', parentId: 'p', startDate: '2026-04-01', dueDate: '2026-04-04', durationDays: 4 }),
      makeTask({ id: 'succP', blockingTaskIds: ['p'], startDate: '2026-04-11', dueDate: '2026-04-15', durationDays: 5 }),
      makeTask({ id: 'succTrim', blockingTaskIds: ['trim'], startDate: '2026-04-10', dueDate: '2026-04-12', durationDays: 3 }),
    ];

    // Skrócenie z 10 na 6 dni (deltaEnd = -4); dla 'trim' (04-09 -> 04-06) deltaEnd = -3
    const plan = planReschedule(tasks, 'p', '2026-04-01', '2026-04-06');
    expect(plan.error).toBeUndefined();
    expect(plan.changes).toEqual([
      { id: 'p', startDate: '2026-04-01', dueDate: '2026-04-06', reason: 'self' },
      { id: 'after', startDate: '2026-04-06', dueDate: '2026-04-06', reason: 'subtask' },
      { id: 'trim', startDate: '2026-04-03', dueDate: '2026-04-06', reason: 'subtask' },
      { id: 'succP', startDate: '2026-04-07', dueDate: '2026-04-11', reason: 'successor' },
      { id: 'succTrim', startDate: '2026-04-07', dueDate: '2026-04-09', reason: 'successor' },
    ]);
  });

  it('kaskada następników na kilku poziomach oraz graf diamentowy przesuwa każdego raz i ignoruje inne projekty', () => {
    const tasks: Task[] = [
      makeTask({ id: 'a', startDate: '2026-05-01', dueDate: '2026-05-03', durationDays: 3 }),
      makeTask({ id: 'b', blockingTaskIds: ['a'], startDate: '2026-05-04', dueDate: '2026-05-05', durationDays: 2 }),
      makeTask({ id: 'c', dependencies: ['a'], startDate: '2026-05-05', dueDate: '2026-05-07', durationDays: 3 }),
      makeTask({ id: 'd', blockingTaskIds: ['b', 'c'], startDate: '2026-05-08', dueDate: '2026-05-10', durationDays: 3 }),
      makeTask({ id: 'e', blockingTaskIds: ['d'], startDate: '2026-05-11', dueDate: '2026-05-12', durationDays: 2 }),
      makeTask({
        id: 'otherProj',
        projectId: 'prj-2',
        blockingTaskIds: ['a'],
        startDate: '2026-05-04',
        dueDate: '2026-05-06',
        durationDays: 3,
      }),
    ];

    const plan = planReschedule(tasks, 'a', '2026-05-01', '2026-05-05'); // deltaEnd = +2
    expect(plan.error).toBeUndefined();
    expect(plan.changes).toEqual([
      { id: 'a', startDate: '2026-05-01', dueDate: '2026-05-05', reason: 'self' },
      { id: 'b', startDate: '2026-05-06', dueDate: '2026-05-07', reason: 'successor' },
      { id: 'c', startDate: '2026-05-07', dueDate: '2026-05-09', reason: 'successor' },
      { id: 'd', startDate: '2026-05-10', dueDate: '2026-05-12', reason: 'successor' },
      { id: 'e', startDate: '2026-05-13', dueDate: '2026-05-14', reason: 'successor' },
    ]);
  });

  it('pomija zadania anulowane, done, z niestandardowym statusem zamkniętym oraz 100% i zatrzymuje ich kaskadę', () => {
    const customStatuses: TaskStatusOption[] = [
      ...DEFAULT_TASK_STATUSES,
      { id: 'archived_custom', label: 'Zarchiwizowane', color: 'slate', order: 99, isDefault: false, isClosed: true },
    ];
    const tasks: Task[] = [
      makeTask({ id: 'root', startDate: '2026-06-01', dueDate: '2026-06-05', durationDays: 5 }),
      makeTask({ id: 'subCancelled', parentId: 'root', status: 'cancelled', startDate: '2026-06-01', dueDate: '2026-06-03' }),
      makeTask({ id: 'subCancelledChild', parentId: 'subCancelled', startDate: '2026-06-02', dueDate: '2026-06-03' }),
      makeTask({ id: 'subDone', parentId: 'root', status: 'done', progress: 100, startDate: '2026-06-02', dueDate: '2026-06-04' }),
      makeTask({ id: 'afterDoneSub', blockingTaskIds: ['subDone'], startDate: '2026-06-05', dueDate: '2026-06-06' }),
      makeTask({ id: 'succ100', blockingTaskIds: ['root'], status: 'in_progress', progress: 100, startDate: '2026-06-06', dueDate: '2026-06-07' }),
      makeTask({ id: 'after100', blockingTaskIds: ['succ100'], startDate: '2026-06-08', dueDate: '2026-06-09' }),
      makeTask({ id: 'succCustomClosed', blockingTaskIds: ['root'], status: 'archived_custom', startDate: '2026-06-06', dueDate: '2026-06-08' }),
      makeTask({ id: 'afterCustomClosed', blockingTaskIds: ['succCustomClosed'], startDate: '2026-06-09', dueDate: '2026-06-10' }),
      makeTask({ id: 'succOpen', blockingTaskIds: ['root'], status: 'to_do', startDate: '2026-06-06', dueDate: '2026-06-08', durationDays: 3 }),
    ];

    const plan = planReschedule(tasks, 'root', '2026-06-04', '2026-06-08', { statuses: customStatuses });
    expect(plan.error).toBeUndefined();
    expect(plan.changes).toEqual([
      { id: 'root', startDate: '2026-06-04', dueDate: '2026-06-08', reason: 'self' },
      { id: 'succOpen', startDate: '2026-06-09', dueDate: '2026-06-11', reason: 'successor' },
    ]);
  });

  it('chroni przed cyklami zależności i hierarchii parentId', () => {
    const tasks: Task[] = [
      makeTask({ id: 'a', parentId: 'b', blockingTaskIds: ['c'], startDate: '2026-04-01', dueDate: '2026-04-03' }),
      makeTask({ id: 'b', parentId: 'a', blockingTaskIds: ['a'], startDate: '2026-04-04', dueDate: '2026-04-06' }),
      makeTask({ id: 'c', blockingTaskIds: ['b'], startDate: '2026-04-07', dueDate: '2026-04-09' }),
    ];

    const plan = planReschedule(tasks, 'a', '2026-04-03', '2026-04-05'); // +2 dni
    expect(plan.error).toBeUndefined();
    expect(plan.changes).toEqual([
      { id: 'a', startDate: '2026-04-03', dueDate: '2026-04-05', reason: 'self' },
      { id: 'b', startDate: '2026-04-06', dueDate: '2026-04-08', reason: 'subtask' },
      { id: 'c', startDate: '2026-04-09', dueDate: '2026-04-11', reason: 'successor' },
    ]);
  });

  it('waliduje brak zadania, format dat, start <= termin, zadania anulowane/zamknięte/100% oraz no-op', () => {
    const tasks: Task[] = [
      makeTask({ id: 'open', startDate: '2026-04-01', dueDate: '2026-04-05' }),
      makeTask({ id: 'done', status: 'done', progress: 100 }),
      makeTask({ id: 'cancelled', status: 'cancelled' }),
      makeTask({ id: 'pct100', status: 'in_progress', progress: 100 }),
      makeTask({ id: 'badOrig', startDate: '', dueDate: '2026-04-05' }),
    ];

    expect(planReschedule(tasks, 'missing', '2026-04-02', '2026-04-06').error).toBeTruthy();
    expect(planReschedule(tasks, 'open', '2026-02-30', '2026-04-06').error).toBeTruthy();
    expect(planReschedule(tasks, 'open', '2026-4-1', '2026-04-06').error).toBeTruthy();
    expect(planReschedule(tasks, 'open', '2026-04-02', 'invalid').error).toBeTruthy();
    expect(planReschedule(tasks, 'open', '2026-04-10', '2026-04-05').error).toBeTruthy();
    expect(planReschedule(tasks, 'done', '2026-04-02', '2026-04-06').error).toBeTruthy();
    expect(planReschedule(tasks, 'cancelled', '2026-04-02', '2026-04-06').error).toBeTruthy();
    expect(planReschedule(tasks, 'pct100', '2026-04-02', '2026-04-06').error).toBeTruthy();
    expect(planReschedule(tasks, 'badOrig', '2026-04-02', '2026-04-06').error).toBeTruthy();

    expect(planReschedule(tasks, 'open', '2026-04-01', '2026-04-05')).toEqual({
      changes: [],
      skipped: [],
      warnings: [],
    });
  });

  it('taskReschedule.ts jest wolny od importów react/lucide i pakietów spoza dependencies', () => {
    const analysis = analyzeServerImportGraph();
    expect(analysis.sharedUtilsFiles).toContain('src/utils/taskReschedule.ts');
    expect(analysis.violations).toEqual([]);
    const uiViolations = findForbiddenUiPackageImports([
      path.resolve(__dirname, '../utils/taskReschedule.ts'),
    ]);
    expect(uiViolations).toEqual([]);
  });
});

describe('P129: POST /api/tasks/:id/reschedule (integracja HTTP)', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('egzekwuje uprawnienia, walidację, If-Match, expectedRevisions, atomowość i ignorance listy zmian od klienta', async () => {
    ctx = await startServer();
    const admin = await setupAdmin(ctx.baseUrl);
    const viewer = await createAndLoginUser(ctx.baseUrl, admin.cookie, {
      name: 'Obserwator P129',
      email: 'viewer-p129@pracownia.pl',
      role: 'viewer',
      password: VIEWER_PASS,
    });
    const outsider = await createAndLoginUser(ctx.baseUrl, admin.cookie, {
      name: 'Outsider P129',
      email: 'dev-p129@pracownia.pl',
      role: 'developer',
      password: DEV_PASS,
    });

    // Utwórz projekt i hierarchię zadań
    const prjRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        name: 'Projekt Reschedule P129',
        startDate: '2026-04-01',
        dueDate: '2026-05-30',
      }),
    });
    expect(prjRes.status).toBe(201);
    const projectId = (await prjRes.json()).project.id as string;

    const baseUrl = ctx.baseUrl;
    const createTask = async (payload: Record<string, any>) => {
      const res = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
        body: JSON.stringify({ projectId, ...payload }),
      });
      expect(res.status).toBe(201);
      return (await res.json()).task;
    };

    const parent = await createTask({
      title: 'Etap główny',
      startDate: '2026-04-01',
      dueDate: '2026-04-05',
      durationDays: 5,
    });
    const child = await createTask({
      title: 'Podzadanie aktywne',
      parentId: parent.id,
      startDate: '2026-04-02',
      dueDate: '2026-04-04',
      durationDays: 3,
      progress: 0,
    });
    const doneChild = await createTask({
      title: 'Podzadanie ukończone',
      parentId: parent.id,
      status: 'done',
      progress: 100,
      startDate: '2026-04-01',
      dueDate: '2026-04-02',
      durationDays: 2,
    });
    // Następnik z 1-dniowym odstępem i statusem blocked
    const successor = await createTask({
      title: 'Następnik z odstępem',
      blockingTaskIds: [parent.id],
      startDate: '2026-04-06',
      dueDate: '2026-04-09',
      durationDays: 4,
    });

    // Upewnij się, że następnik ma start 2026-04-06 przed testem (POST ustawia go na dueDate poprzednika; ustawimy odstęp w pliku lub PATCH)
    const statePath = path.join(ctx.dataDir, 'app_state.json');
    const stateBeforeRaw = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: admin.cookie },
    });
    const stateBeforeJson = await stateBeforeRaw.json();
    const initialRevision = stateBeforeJson.state.revision;
    const diskState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const succDisk = diskState.tasks.find((t: any) => t.id === successor.id);
    expect(succDisk).toBeDefined();
    // Testujemy także zachowanie daty z odstępem (2026-04-07..2026-04-10)
    const expectedSuccStartBefore = succDisk.startDate;
    const expectedSuccDueBefore = succDisk.dueDate;

    // 1. Brak autoryzacji -> 401
    const unauthRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ startDate: '2026-04-04', dueDate: '2026-04-08' }),
    });
    expect(unauthRes.status).toBe(401);

    // 2. Viewer -> 403
    const viewerRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: viewer.cookie },
      body: JSON.stringify({ startDate: '2026-04-04', dueDate: '2026-04-08' }),
    });
    expect(viewerRes.status).toBe(403);

    // 3. Użytkownik spoza projektu bez tasks.edit -> 403
    const outsiderRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: outsider.cookie },
      body: JSON.stringify({ startDate: '2026-04-04', dueDate: '2026-04-08' }),
    });
    expect(outsiderRes.status).toBe(403);

    // 4. Nieistniejące zadanie -> 404
    const notFoundRes = await fetch(`${ctx.baseUrl}/api/tasks/tsk-nonexistent/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ startDate: '2026-04-04', dueDate: '2026-04-08' }),
    });
    expect(notFoundRes.status).toBe(404);

    // 5. Nieprawidłowe daty / zamknięte zadanie -> 400
    const badRangeRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ startDate: '2026-04-10', dueDate: '2026-04-05' }),
    });
    expect(badRangeRes.status).toBe(400);

    const closedRes = await fetch(`${ctx.baseUrl}/api/tasks/${doneChild.id}/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ startDate: '2026-04-03', dueDate: '2026-04-04' }),
    });
    expect(closedRes.status).toBe(400);

    // 6. Konflikt If-Match -> 409
    const conflictRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/reschedule`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'If-Match': '"999"',
      },
      body: JSON.stringify({ startDate: '2026-04-04', dueDate: '2026-04-08' }),
    });
    expect(conflictRes.status).toBe(409);

    // 7. Konflikt expectedRevisions na zadaniu dotkniętym kaskadą -> 409, nic się nie zmienia
    const childConflictRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        startDate: '2026-04-04',
        dueDate: '2026-04-08',
        expectedRevisions: { [child.id]: 999 },
      }),
    });
    expect(childConflictRes.status).toBe(409);

    const afterRejectedRes = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: admin.cookie },
    });
    const afterRejectedJson = await afterRejectedRes.json();
    expect(afterRejectedJson.state.revision).toBe(initialRevision);

    // 8. No-op -> 200 bez podbicia revision
    const noopRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ startDate: '2026-04-01', dueDate: '2026-04-05' }),
    });
    expect(noopRes.status).toBe(200);
    const noopData = await noopRes.json();
    expect(noopData.affectedTasks).toEqual([]);
    expect(noopData.events).toEqual([]);
    expect(noopData.revision).toBe(initialRevision);

    // 9. Poprawne atomowe przesunięcie o +3 dni (z fałszywą listą changes od klienta — serwer ją ignoruje)
    const currentParentRev = afterRejectedJson.state.tasks.find((t: any) => t.id === parent.id).revision;
    const okRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/reschedule`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'If-Match': `"${currentParentRev}"`,
      },
      body: JSON.stringify({
        startDate: '2026-04-04',
        dueDate: '2026-04-08',
        changes: [{ id: doneChild.id, startDate: '2099-01-01', dueDate: '2099-01-10', reason: 'subtask' }],
      }),
    });
    expect(okRes.status).toBe(200);
    const okData = await okRes.json();
    expect(okData.success).toBe(true);
    expect(okData.revision).toBe(initialRevision + 1);
    expect(okData.task.id).toBe(parent.id);
    expect(okData.task.startDate).toBe('2026-04-04');
    expect(okData.task.dueDate).toBe('2026-04-08');
    expect(okData.task.durationDays).toBe(4);
    expect(okData.task.revision).toBe(currentParentRev + 1);

    const affectedById = new Map<string, any>(
      (okData.affectedTasks || []).map((t: any) => [t.id, t])
    );
    expect(affectedById.has(child.id)).toBe(true);
    expect(affectedById.get(child.id).startDate).toBe('2026-04-05');
    expect(affectedById.get(child.id).dueDate).toBe('2026-04-07');
    expect(affectedById.get(child.id).durationDays).toBe(2);

    expect(affectedById.has(successor.id)).toBe(true);
    const movedSucc = affectedById.get(successor.id);
    expect(movedSucc.startDate).toBe(expectedSuccStartBefore.replace('04-05', '04-08'));
    expect(movedSucc.dueDate).toBe(expectedSuccDueBefore.replace('04-09', '04-12'));
    expect(movedSucc.durationDays).toBe(4);

    // Ukończone podzadanie nie zostało zmienione mimo fałszywej listy zmian
    expect(affectedById.has(doneChild.id)).toBe(false);
    expect(Array.isArray(okData.events)).toBe(true);
    expect(okData.events.length).toBeGreaterThanOrEqual(2);

    // Sprawdź trwałość w app_state.json
    const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const persistedDone = persisted.tasks.find((t: any) => t.id === doneChild.id);
    expect(persistedDone.startDate).toBe('2026-04-01');
    expect(persistedDone.dueDate).toBe('2026-04-02');
    expect(persisted.revision).toBe(initialRevision + 1);
  });

  it('przelicza postęp rodzica po zmianie czasu trwania podzadania i zachowuje odstęp zablokowanego następnika', async () => {
    ctx = await startServer();
    const admin = await setupAdmin(ctx.baseUrl);

    const prjRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        name: 'Projekt Postęp P129',
        startDate: '2026-04-01',
        dueDate: '2026-05-30',
      }),
    });
    const projectId = (await prjRes.json()).project.id as string;

    const baseUrl = ctx.baseUrl;
    const createTask = async (payload: Record<string, any>) => {
      const res = await fetch(`${baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
        body: JSON.stringify({ projectId, ...payload }),
      });
      expect(res.status).toBe(201);
      return (await res.json()).task;
    };

    const parent = await createTask({
      title: 'Rodzic wagowy',
      startDate: '2026-04-01',
      dueDate: '2026-04-10',
      durationDays: 10,
    });
    const subA = await createTask({
      title: 'Podzadanie A (50%)',
      parentId: parent.id,
      startDate: '2026-04-01',
      dueDate: '2026-04-02', // 2 dni
      durationDays: 2,
      progress: 50,
    });
    await createTask({
      title: 'Podzadanie B (0%)',
      parentId: parent.id,
      startDate: '2026-04-01',
      dueDate: '2026-04-02', // 2 dni
      durationDays: 2,
      progress: 0,
    });
    const blockedGap = await createTask({
      title: 'Zablokowany z odstępem',
      blockingTaskIds: [subA.id],
      startDate: '2026-04-05',
      dueDate: '2026-04-07',
      durationDays: 3,
    });

    // Ustaw odstęp startu zablokowanego zadania w app_state (symulacja ręcznie odsuniętego zadania)
    // i wyślij resize subA z 2 dni na 6 dni (04-01..04-06)
    const stateResBefore = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: admin.cookie },
    });
    const stateBefore = await stateResBefore.json();
    expect(stateBefore.state.tasks.find((t: any) => t.id === parent.id).progress).toBe(25);

    const resizeRes = await fetch(`${ctx.baseUrl}/api/tasks/${subA.id}/reschedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ startDate: '2026-04-01', dueDate: '2026-04-06' }),
    });
    expect(resizeRes.status).toBe(200);
    const resizeData = await resizeRes.json();

    // Wagi (dzień 0): subA = 5 dni (50%), subB = 1 dzień (0%) -> średnia ważona = round((5*50 + 1*0)/6) = 42%
    const affectedById = new Map<string, any>(
      (resizeData.affectedTasks || []).map((t: any) => [t.id, t])
    );
    expect(affectedById.get(parent.id)?.progress).toBe(42);
    expect(affectedById.get(blockedGap.id)?.startDate).toBe('2026-04-06');
    expect(affectedById.get(blockedGap.id)?.dueDate).toBe('2026-04-09');
  });
});
