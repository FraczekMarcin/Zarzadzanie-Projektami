import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { createApp, CreateAppOptions } from '../../server.js';
import type { Project, Task, User } from '../types/index.js';
import { isApproachingOfficialDeadline } from '../utils/businessDays.js';
import { addCalendarDaysIso, getTodayIsoInTimezone } from '../utils/deadlines.js';
import { computeProjectProgress, reconcileLeafTaskConsistency } from '../utils/progress.js';
import { buildDigests, type ReminderSettings } from '../utils/reminders.js';
import { normalizeStateStructure } from '../utils/stateStore.js';
import {
  activateWaitingTask,
  DEFAULT_TASK_STATUSES,
  findTaskStatusUsage,
  formatWaitingTaskDeadlineText,
  getDefaultTaskStatusId,
  getOrderedTaskStatuses,
  getTaskStatusMeta,
  isTaskStatusClosed,
  isValidTaskStatus,
  normalizeTaskStatuses,
  type WaitingTaskLike,
} from '../utils/taskMeta.js';
import { normalizeVariablesState } from '../utils/variablesSchema.js';
import { buildWeeklySummary, type WeeklySummarySettings } from '../utils/weeklySummary.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_PASS = 'Księżyc-Wiosna-2026!';

interface TestServerContext {
  baseUrl: string;
  dataDir: string;
  close: () => Promise<void>;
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
    if (raw.includes('zp_session=')) {
      return raw.split(';')[0];
    }
  }
  return '';
}

async function startServer(overrides: Partial<CreateAppOptions> = {}): Promise<TestServerContext> {
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p110-'));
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
      name: 'Admin P110',
      email: 'admin-p110@pracownia.pl',
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  const data = await res.json();
  return { user: data.user, cookie: extractSessionCookie(res) };
}

describe('P110: Konfigurowalne stany zadań oraz stan Oczekujący (waiting)', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('normalizuje domyślne stany zadań i zachowuje wsteczną kompatybilność ze starszym app_state.json', () => {
    expect(DEFAULT_TASK_STATUSES.map((s) => s.id)).toEqual([
      'waiting',
      'to_do',
      'in_progress',
      'review',
      'blocked',
      'done',
      'cancelled',
    ]);
    const waitingDef = DEFAULT_TASK_STATUSES.find((s) => s.id === 'waiting')!;
    expect(waitingDef.label).toBe('Oczekujący');
    expect(waitingDef.color).toBe('purple');
    expect(waitingDef.order).toBe(1);
    expect(waitingDef.isClosed).toBe(false);
    expect(waitingDef.isSystem).toBe(true);

    expect(getDefaultTaskStatusId(undefined)).toBe('to_do');
    expect(getOrderedTaskStatuses().map((s) => s.id)[0]).toBe('waiting');
    expect(formatWaitingTaskDeadlineText(12)).toBe('Termin po rozpoczęciu (12 dni)');
    expect(formatWaitingTaskDeadlineText(0)).toBe('Termin po rozpoczęciu (0 dni)');

    const normalizedVars = normalizeVariablesState({
      deadlineWarningDays: 5,
    });
    expect(normalizedVars.taskStatuses).toHaveLength(7);
    expect(normalizedVars.taskStatuses.find((s) => s.id === 'waiting')?.label).toBe('Oczekujący');
    expect(normalizedVars.taskStatuses.find((s) => s.id === 'cancelled')?.label).toBe('Anulowane');

    // Starszy app_state bez variables.taskStatuses oraz z częściową listą
    const legacyState = normalizeStateStructure({
      initialized: true,
      revision: 4,
      projects: [],
      tasks: [],
      variables: {
        taskStatuses: [
          { id: 'custom_qa', label: 'Kontrola jakości', color: 'indigo', order: 10, isDefault: false, isClosed: false },
        ],
      },
    });
    const ids = (legacyState.variables?.taskStatuses || []).map((s: any) => s.id);
    expect(ids).toContain('waiting');
    expect(ids).toContain('to_do');
    expect(ids).toContain('done');
    expect(ids).toContain('cancelled');
    expect(ids).toContain('custom_qa');
    expect((legacyState.variables?.taskStatuses || []).filter((s: any) => s.isDefault)).toHaveLength(1);

    // Próba wymuszenia done jako otwartego jest normalizowana do isClosed: true
    const forcedDone = normalizeTaskStatuses([
      ...DEFAULT_TASK_STATUSES.map((s) => (s.id === 'done' ? { ...s, isClosed: false } : s)),
    ]);
    expect(forcedDone.find((s) => s.id === 'done')?.isClosed).toBe(true);
    expect(forcedDone.find((s) => s.id === 'cancelled')?.isClosed).toBe(true);
    expect(getTaskStatusMeta('waiting', forcedDone).label).toBe('Oczekujący');
    expect(isValidTaskStatus('cancelled', forcedDone, { allowCancelled: true })).toBe(true);
    expect(isValidTaskStatus('cancelled', forcedDone)).toBe(true);
    expect(isValidTaskStatus('bogus_status', forcedDone)).toBe(false);
  });

  it('activateWaitingTask wylicza startDate, dueDate (w tym na granicy miesiąca) i startedAt tylko dla statusu waiting', () => {
    const tLow: WaitingTaskLike = {
      status: 'waiting',
      progress: 1,
      durationDays: 5,
      startDate: '2026-01-01',
      dueDate: '2026-01-05',
    };
    expect(activateWaitingTask(tLow, '2026-05-15').activated).toBe(false);
    expect(tLow.status).toBe('waiting');

    const tNonWaiting: WaitingTaskLike = { status: 'to_do', progress: 50, durationDays: 5 };
    expect(activateWaitingTask(tNonWaiting, '2026-05-15').activated).toBe(false);

    // 0 dni -> startDate === dueDate; 1 dzień -> startDate + 1 (granica miesiąca)
    const tZeroDay: WaitingTaskLike = { status: 'waiting', progress: 1.01, durationDays: 0 };
    const rZero = activateWaitingTask(tZeroDay, '2026-02-28', { nowIso: '2026-02-28T08:00:00.000Z' });
    expect(rZero.activated).toBe(true);
    expect(tZeroDay.status).toBe('in_progress');
    expect(tZeroDay.startDate).toBe('2026-02-28');
    expect(tZeroDay.dueDate).toBe('2026-02-28');
    expect(tZeroDay.startedAt).toBe('2026-02-28T08:00:00.000Z');

    const tOneDay: WaitingTaskLike = { status: 'waiting', progress: 1.01, durationDays: 1 };
    const rOne = activateWaitingTask(tOneDay, '2026-02-28', { nowIso: '2026-02-28T08:00:00.000Z' });
    expect(rOne.activated).toBe(true);
    expect(tOneDay.status).toBe('in_progress');
    expect(tOneDay.startDate).toBe('2026-02-28');
    expect(tOneDay.dueDate).toBe('2026-03-01');
    expect(tOneDay.startedAt).toBe('2026-02-28T08:00:00.000Z');

    // 30 dni od 2026-01-20 -> przekracza luty (dzień 0)
    const tCrossMonth: WaitingTaskLike = { status: 'waiting', progress: 2, durationDays: 30 };
    activateWaitingTask(tCrossMonth, '2026-01-20', { nowIso: '2026-01-20T09:00:00.000Z' });
    expect(tCrossMonth.startDate).toBe('2026-01-20');
    expect(tCrossMonth.dueDate).toBe('2026-02-19');

    // Ręczna aktywacja z jawnymi datami zachowuje jawne daty
    const tManualExplicit = {
      status: 'waiting',
      progress: 0,
      durationDays: 10,
      startDate: '2026-07-01',
      dueDate: '2026-07-10',
    };
    const rManual = activateWaitingTask(tManualExplicit, '2026-06-01', {
      forceManual: true,
      preserveExplicitDates: true,
      nowIso: '2026-06-01T10:00:00.000Z',
    });
    expect(rManual.activated).toBe(true);
    expect(tManualExplicit.status).toBe('in_progress');
    expect(tManualExplicit.startDate).toBe('2026-07-01');
    expect(tManualExplicit.dueDate).toBe('2026-07-10');
    expect((tManualExplicit as any).startedAt).toBe('2026-06-01T10:00:00.000Z');
  });

  it('wyklucza zadania waiting i stany zamknięte z deadline warning, przypomnień e-mail i podsumowania tygodniowego', () => {
    const customStatuses = [
      ...DEFAULT_TASK_STATUSES,
      {
        id: 'accepted_client',
        label: 'Odebrane przez klienta',
        color: 'emerald' as const,
        order: 7,
        isDefault: false,
        isClosed: true,
      },
    ];

    expect(isTaskStatusClosed('done', customStatuses)).toBe(true);
    expect(isTaskStatusClosed('accepted_client', customStatuses)).toBe(true);
    expect(isTaskStatusClosed('waiting', customStatuses)).toBe(false);

    const project: Project = {
      id: 'prj-1',
      key: 'P-1',
      name: 'Projekt 1',
      description: '',
      status: 'active',
      priority: 'normal',
      startDate: '2026-05-01',
      dueDate: '2026-05-31',
      durationDays: 31,
      progress: 0,
      ownerId: 'usr-1',
      memberIds: ['usr-1'],
      color: '#0284c7',
    };
    const user: User = {
      id: 'usr-1',
      name: 'Jan Kowalski',
      email: 'jan@pracownia.pl',
      initials: 'JK',
      department: 'Architektura',
      role: 'project_manager',
      isApproved: true,
      emailReminders: true,
      weeklySummary: true,
    };

    const today = '2026-05-11'; // poniedziałek
    const tasks: Task[] = [
      {
        id: 't-wait',
        projectId: 'prj-1',
        code: 'P-1-01',
        title: 'Zadanie oczekujące',
        description: '',
        type: 'task',
        priority: 'high',
        status: 'waiting',
        assigneeId: 'usr-1',
        reporterId: 'usr-1',
        startDate: '2026-05-01',
        dueDate: '2026-05-11',
        durationDays: 5,
        progress: 0,
        isOfficialDeadline: true,
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-01T00:00:00Z',
      },
      {
        id: 't-closed',
        projectId: 'prj-1',
        code: 'P-1-02',
        title: 'Zadanie odebrane przez klienta',
        description: '',
        type: 'task',
        priority: 'high',
        status: 'accepted_client',
        assigneeId: 'usr-1',
        reporterId: 'usr-1',
        startDate: '2026-05-01',
        dueDate: '2026-05-11',
        durationDays: 5,
        progress: 100,
        isOfficialDeadline: true,
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-01T00:00:00Z',
      },
      {
        id: 't-open',
        projectId: 'prj-1',
        code: 'P-1-03',
        title: 'Zadanie aktywne',
        description: '',
        type: 'task',
        priority: 'normal',
        status: 'in_progress',
        assigneeId: 'usr-1',
        reporterId: 'usr-1',
        startDate: '2026-05-10',
        dueDate: '2026-05-12',
        durationDays: 3,
        progress: 20,
        isOfficialDeadline: true,
        createdAt: '2026-05-01T00:00:00Z',
        updatedAt: '2026-05-01T00:00:00Z',
      },
    ];

    expect(isApproachingOfficialDeadline(tasks[0], today, customStatuses)).toBe(false);
    expect(isApproachingOfficialDeadline(tasks[1], today, customStatuses)).toBe(false);
    expect(isApproachingOfficialDeadline(tasks[2], today, customStatuses)).toBe(true);

    const reminderSettings: ReminderSettings = {
      enabled: true,
      sendHour: 8,
      timezone: 'Europe/Warsaw',
      daysBefore: [0, 1, 2, 3],
      notifyOverdue: true,
      appBaseUrl: 'http://localhost:3000',
    };
    const digests = buildDigests(
      tasks,
      [project],
      [user],
      Date.parse('2026-05-11T09:00:00Z'),
      reminderSettings,
      undefined,
      customStatuses
    );
    expect(digests).toHaveLength(1);
    const digestTaskIds = digests[0].sections.flatMap((s) => s.tasks.map((t) => t.id));
    expect(digestTaskIds).toEqual(['t-open']);

    const weeklySettings: WeeklySummarySettings = {
      enabled: true,
      dayOfWeek: 1,
      time: '08:00',
      timezone: 'Europe/Warsaw',
      windowDays: 7,
      includeAdmins: true,
      maxItemsPerProject: 20,
    };
    const summaries = buildWeeklySummary(
      tasks,
      [project],
      [user],
      Date.parse('2026-05-11T09:00:00Z'),
      weeklySettings,
      undefined,
      undefined,
      customStatuses
    );
    expect(summaries).toHaveLength(1);
    expect(summaries[0].totalOpen).toBe(1);
    expect(summaries[0].projects[0].upcomingItems.map((t) => t.id)).toEqual(['t-open']);

    // Custom status zamknięty liczy się jako 100% przy postępie projektu
    const projProg = computeProjectProgress(
      [
        { id: 'a', status: 'accepted_client', progress: 0, estimatedHours: 10 },
        { id: 'b', status: 'done', progress: 100, estimatedHours: 10 },
      ],
      { taskStatuses: customStatuses }
    );
    expect(projProg).toBe(100);

    // findTaskStatusUsage zlicza użycia
    const usage = findTaskStatusUsage('accepted_client', { tasks });
    expect(usage.tasksCount).toBe(1);

    // Reopen z custom closed na in_progress zbija progress do 99 i czyści completedAt
    const leaf: any = { status: 'accepted_client', progress: 100, completedAt: '2026-05-10T00:00:00.000Z' };
    leaf.status = 'in_progress';
    const rec = reconcileLeafTaskConsistency(leaf, {
      previousStatus: 'accepted_client',
      hasSubtasks: false,
      taskStatuses: customStatuses,
    });
    expect(rec.changed).toBe(true);
    expect(leaf.progress).toBe(99);
    expect(leaf.completedAt).toBeUndefined();
  });

  it('PUT /api/admin/variables waliduje taskStatuses, chroni używane stany (409) i utrwala je w stanie', async () => {
    ctx = await startServer();
    const { cookie } = await setupAdmin(ctx.baseUrl);

    const expectBad = async (payload: unknown) => {
      const res = await fetch(`${ctx!.baseUrl}/api/admin/variables`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
    };

    // Pusta lista, >20, duplikat id, duplikat etykiety, zły kolor, brak domyślnego, 2 domyślne, brak systemu, done z isClosed=false, brak otwartych
    await expectBad({ taskStatuses: [] });
    await expectBad({
      taskStatuses: Array.from({ length: 21 }, (_, i) => ({
        id: i < DEFAULT_TASK_STATUSES.length ? DEFAULT_TASK_STATUSES[i].id : `s_${i}`,
        label: i < DEFAULT_TASK_STATUSES.length ? DEFAULT_TASK_STATUSES[i].label : `Stan ${i}`,
        color: 'sky',
        order: i + 1,
        isDefault: i === 1,
        isClosed: i === 5 || i === 6,
      })),
    });
    await expectBad({
      taskStatuses: [
        ...DEFAULT_TASK_STATUSES,
        { id: 'to_do', label: 'Duplikat ID', color: 'sky', order: 7, isDefault: false, isClosed: false },
      ],
    });
    await expectBad({
      taskStatuses: [
        ...DEFAULT_TASK_STATUSES,
        { id: 'dup_lbl', label: 'w toku', color: 'sky', order: 7, isDefault: false, isClosed: false },
      ],
    });
    await expectBad({
      taskStatuses: [
        ...DEFAULT_TASK_STATUSES,
        { id: 'bad_col', label: 'Zły kolor', color: 'magenta', order: 7, isDefault: false, isClosed: false },
      ],
    });
    await expectBad({
      taskStatuses: DEFAULT_TASK_STATUSES.map((s) => ({ ...s, isDefault: false })),
    });
    await expectBad({
      taskStatuses: DEFAULT_TASK_STATUSES.map((s) =>
        s.id === 'in_progress' || s.id === 'to_do' ? { ...s, isDefault: true } : s
      ),
    });
    await expectBad({
      taskStatuses: DEFAULT_TASK_STATUSES.filter((s) => s.id !== 'waiting'),
    });
    await expectBad({
      taskStatuses: DEFAULT_TASK_STATUSES.map((s) =>
        s.id === 'done' ? { ...s, isClosed: false } : s
      ),
    });
    await expectBad({
      taskStatuses: DEFAULT_TASK_STATUSES.map((s) =>
        s.id === 'cancelled' ? { ...s, isClosed: false } : s
      ),
    });
    await expectBad({
      taskStatuses: DEFAULT_TASK_STATUSES.map((s) =>
        s.id === 'cancelled' ? { ...s, isDefault: true } : { ...s, isDefault: false }
      ),
    });
    await expectBad({
      taskStatuses: DEFAULT_TASK_STATUSES.map((s) => ({ ...s, isClosed: true })),
    });

    // Dodaj dwa stany niestandardowe (otwarty i zamknięty) i ustaw niestandardowy otwarty jako domyślny
    const customOpen = {
      id: 'qa_check',
      label: 'Wewnętrzna kontrola',
      color: 'indigo',
      order: 4,
      isDefault: true,
      isClosed: false,
    };
    const customClosed = {
      id: 'accepted_client',
      label: 'Odebrane przez klienta',
      color: 'emerald',
      order: 8,
      isDefault: false,
      isClosed: true,
    };
    const updatedStatuses = [
      ...DEFAULT_TASK_STATUSES.map((s) => ({ ...s, isDefault: false })),
      customOpen,
      customClosed,
    ];
    const putRes = await fetch(`${ctx.baseUrl}/api/admin/variables`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ taskStatuses: updatedStatuses }),
    });
    expect(putRes.status).toBe(200);
    const putData = await putRes.json();
    expect(putData.variables.taskStatuses.some((s: any) => s.id === 'qa_check' && s.isDefault)).toBe(true);

    // Utwórz projekt i zadanie bez podania statusu -> domyślny z taskStatuses ('qa_check')
    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ key: '2026-10', name: 'Projekt TaskStatuses' }),
    });
    expect(projRes.status).toBe(201);
    const project = (await projRes.json()).project;

    // Nieznany status zadania -> 400
    const invalidTaskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ projectId: project.id, title: 'Zły stan', status: 'bogus_status' }),
    });
    expect(invalidTaskRes.status).toBe(400);

    const defTaskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ projectId: project.id, title: 'Domyślny stan' }),
    });
    expect(defTaskRes.status).toBe(201);
    const defTask = (await defTaskRes.json()).task;
    expect(defTask.status).toBe('qa_check');

    // Zadanie z niestandardowym stanem zamkniętym -> progress = 100 i completedAt
    const closedTaskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Zamknięte niestandardowo',
        status: 'accepted_client',
        progress: 10,
      }),
    });
    expect(closedTaskRes.status).toBe(201);
    const closedTask = (await closedTaskRes.json()).task;
    expect(closedTask.status).toBe('accepted_client');
    expect(closedTask.progress).toBe(100);
    expect(closedTask.completedAt).toBeTruthy();

    // Próba usunięcia używanego stanu accepted_client -> 409 z liczbą zadań
    const delUsedRes = await fetch(`${ctx.baseUrl}/api/admin/variables`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        taskStatuses: [...DEFAULT_TASK_STATUSES.map((s) => ({ ...s, isDefault: false })), customOpen],
      }),
    });
    expect(delUsedRes.status).toBe(409);
    const delUsedJson = await delUsedRes.json();
    expect(delUsedJson.field).toBe('taskStatuses');
    expect(delUsedJson.tasksCount).toBe(1);

    // Przełączenie accepted_client -> qa_check obniża postęp do 99 i czyści completedAt
    const reopenRes = await fetch(`${ctx.baseUrl}/api/tasks/${closedTask.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'qa_check' }),
    });
    expect(reopenRes.status).toBe(200);
    const reopenedTask = (await reopenRes.json()).task;
    expect(reopenedTask.progress).toBe(99);
    expect(reopenedTask.completedAt).toBeUndefined();

    // PATCH na nieistniejący status -> 400
    const badPatchRes = await fetch(`${ctx.baseUrl}/api/tasks/${closedTask.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'unknown_xyz' }),
    });
    expect(badPatchRes.status).toBe(400);

    // GET /api/state zwraca variables.taskStatuses, a POST /api/state je zachowuje
    const stateRes = await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: cookie } });
    const stateJson = await stateRes.json();
    expect(stateJson.state.variables.taskStatuses.some((s: any) => s.id === 'accepted_client')).toBe(true);

    const syncRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        expectedRevision: stateJson.state.revision,
        projects: stateJson.state.projects,
        tasks: stateJson.state.tasks,
        variables: { taskStatuses: [] },
      }),
    });
    expect(syncRes.status).toBe(200);
    const afterSyncState = await (await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json();
    expect(afterSyncState.state.variables.taskStatuses.some((s: any) => s.id === 'accepted_client')).toBe(true);
  });

  it('automatycznie i ręcznie aktywuje zadania w stanie waiting (liście i rodzice) w prawidłowej kolejności przed aktywacją projektu', async () => {
    ctx = await startServer();
    const { cookie } = await setupAdmin(ctx.baseUrl);
    const todayIso = getTodayIsoInTimezone('Europe/Warsaw');

    // Projekt w stanie waiting
    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        key: '2026-W1',
        name: 'Projekt Oczekujący z zadaniami waiting',
        status: 'waiting',
        durationDays: 14,
      }),
    });
    expect(projRes.status).toBe(201);
    const project = (await projRes.json()).project;
    expect(project.status).toBe('waiting');

    // Zadanie nadrzędne w stanie waiting (5 dni)
    const parentRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Etap oczekujący',
        status: 'waiting',
        durationDays: 7,
        startDate: '2026-01-01',
        dueDate: '2026-01-07',
      }),
    });
    expect(parentRes.status).toBe(201);
    const parentTask = (await parentRes.json()).task;
    expect(parentTask.status).toBe('waiting');

    // Podzadanie 1 w stanie waiting (10 dni), na razie 0%
    const sub1Res = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        projectId: project.id,
        parentId: parentTask.id,
        title: 'Podzadanie waiting 1',
        status: 'waiting',
        durationDays: 10,
        startDate: '2026-02-01',
        dueDate: '2026-02-10',
        progress: 0,
      }),
    });
    expect(sub1Res.status).toBe(201);
    const sub1 = (await sub1Res.json()).task;
    expect(sub1.status).toBe('waiting');

    // Podzadanie 2 w stanie to_do z progress: 1 (łącznie z sub1 nadal <= 1%)
    const sub2Res = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        projectId: project.id,
        parentId: parentTask.id,
        title: 'Podzadanie waiting 2',
        status: 'waiting',
        durationDays: 4,
        startDate: '2026-03-01',
        dueDate: '2026-03-04',
        progress: 1,
      }),
    });
    expect(sub2Res.status).toBe(201);
    const sub2 = (await sub2Res.json()).task;
    expect(sub2.status).toBe('waiting');

    // Ustawienie progress: 1 na sub1 utrzymuje waiting
    const stayWaitingRes = await fetch(`${ctx.baseUrl}/api/tasks/${sub1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ progress: 1 }),
    });
    expect(stayWaitingRes.status).toBe(200);
    const stayWaitingJson = await stayWaitingRes.json();
    expect(stayWaitingJson.task.status).toBe('waiting');
    expect(stayWaitingJson.task.startDate).toBe('2026-02-01');

    // Podniesienie progress sub1 do 20% aktywuje sub1 (startDate=today, dueDate=today+9),
    // podnosi średnią parentTask > 1% -> aktywuje parentTask (bez zmiany dat sub2!),
    // a następnie aktywuje sam projekt!
    const actRes = await fetch(`${ctx.baseUrl}/api/tasks/${sub1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ progress: 20 }),
    });
    expect(actRes.status).toBe(200);
    const actJson = await actRes.json();
    expect(actJson.task.status).toBe('in_progress');
    expect(actJson.task.startedAt).toBeTruthy();
    expect(actJson.task.startDate).toBe(todayIso);
    expect(actJson.task.dueDate).toBe(addCalendarDaysIso(todayIso, 9));

    // Parent task aktywowany w affectedTasks
    const activatedParent = (actJson.affectedTasks || []).find((t: any) => t.id === parentTask.id);
    expect(activatedParent).toBeTruthy();
    expect(activatedParent.status).toBe('in_progress');
    expect(activatedParent.startDate).toBe(todayIso);
    expect(activatedParent.dueDate).toBe(addCalendarDaysIso(todayIso, 6));
    expect(activatedParent.startedAt).toBeTruthy();

    // Projekt aktywowany w activatedProjects
    expect(actJson.activatedProjects).toHaveLength(1);
    expect(actJson.activatedProjects[0].status).toBe('active');

    // sub2 pozostało w waiting ze swoimi nietkniętymi datami!
    const stateAfter = await (await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json();
    const sub2After = stateAfter.state.tasks.find((t: any) => t.id === sub2.id);
    expect(sub2After.status).toBe('waiting');
    expect(sub2After.startDate).toBe('2026-03-01');
    expect(sub2After.dueDate).toBe('2026-03-04');

    // Ręczne przejście waiting -> in_progress na sub2 bez podania dat wylicza daty
    const manualActRes = await fetch(`${ctx.baseUrl}/api/tasks/${sub2.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'in_progress' }),
    });
    expect(manualActRes.status).toBe(200);
    const manualActTask = (await manualActRes.json()).task;
    expect(manualActTask.status).toBe('in_progress');
    expect(manualActTask.startDate).toBe(todayIso);
    expect(manualActTask.dueDate).toBe(addCalendarDaysIso(todayIso, 3));
    expect(manualActTask.startedAt).toBeTruthy();

    // Ręczne przejście z in_progress -> waiting zachowuje daty
    const backToWaitRes = await fetch(`${ctx.baseUrl}/api/tasks/${sub2.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'waiting' }),
    });
    expect(backToWaitRes.status).toBe(200);
    const backToWaitTask = (await backToWaitRes.json()).task;
    expect(backToWaitTask.status).toBe('waiting');
    expect(backToWaitTask.startDate).toBe(todayIso);
    expect(backToWaitTask.dueDate).toBe(addCalendarDaysIso(todayIso, 3));

    // Ręczne przejście waiting -> in_progress z jawnymi datami zachowuje podane daty
    const manualExplicitRes = await fetch(`${ctx.baseUrl}/api/tasks/${sub2.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        status: 'in_progress',
        startDate: '2026-08-01',
        dueDate: '2026-08-12',
      }),
    });
    expect(manualExplicitRes.status).toBe(200);
    const manualExplicitTask = (await manualExplicitRes.json()).task;
    expect(manualExplicitTask.status).toBe('in_progress');
    expect(manualExplicitTask.startDate).toBe('2026-08-01');
    expect(manualExplicitTask.dueDate).toBe('2026-08-12');
    expect(manualExplicitTask.startedAt).toBeTruthy();

    // POST /api/tasks z waiting i progress: 25 od razu aktywuje
    const postAutoRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Utworzone z 25%',
        status: 'waiting',
        durationDays: 3,
        progress: 25,
      }),
    });
    expect(postAutoRes.status).toBe(201);
    const postAutoTask = (await postAutoRes.json()).task;
    expect(postAutoTask.status).toBe('in_progress');
    expect(postAutoTask.startDate).toBe(todayIso);
    expect(postAutoTask.dueDate).toBe(addCalendarDaysIso(todayIso, 3));
    expect(postAutoTask.startedAt).toBeTruthy();
  });
});
