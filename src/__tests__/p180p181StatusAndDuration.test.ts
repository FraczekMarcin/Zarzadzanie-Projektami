import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createApp, type CreateAppOptions } from '../server/app.js';
import type { Project, ProjectTemplate, Task } from '../types/index.js';
import { DEFAULT_TASK_STATUSES } from '../utils/taskMeta.js';
import {
  calculateDurationDays,
  calculateDueDateFromDuration,
  normalizeDurationDays,
  normalizeEntitiesDurationDays,
} from '../utils/deadlines.js';
import { normalizeStateStructure } from '../utils/stateStore.js';
import { getTaskWeight, reconcileLeafTaskConsistency } from '../utils/progress.js';
import { applyDependencyRules } from '../utils/taskDependencies.js';
import { cascadeScheduleDates } from '../utils/scheduleCascade.js';
import {
  computeTemplateSelectionSummary,
  instantiateTemplateForProject,
} from '../utils/templateInstantiation.js';

const TEST_APP_SECRET = crypto.randomBytes(32).toString('hex');
const ADMIN_PASS = 'StrongPassword-2026!';

interface TestServerContext {
  baseUrl: string;
  dataDir: string;
  close: () => Promise<void>;
}

function extractSessionCookie(res: Response): string {
  const getSetCookie = (res.headers as any).getSetCookie;
  const cookies: string[] =
    typeof getSetCookie === 'function'
      ? getSetCookie.call(res.headers)
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie') as string]
        : [];
  for (const raw of cookies) {
    if (/(?:__Host-zp_session|zp_session)=([^;]+)/.test(raw)) {
      return raw.split(';')[0];
    }
  }
  return '';
}

async function startServer(overrides: Partial<CreateAppOptions> = {}): Promise<TestServerContext> {
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p180p181-'));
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
      name: 'Admin P180',
      email: 'admin-p180@pracownia.pl',
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  const data = await res.json();
  return { user: data.user, cookie: extractSessionCookie(res) };
}

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  return {
    projectId: 'p1',
    code: overrides.id.toUpperCase(),
    title: `Zadanie ${overrides.id}`,
    description: '',
    type: 'task',
    priority: 'normal',
    status: 'to_do',
    reporterId: 'u1',
    startDate: '2026-04-01',
    dueDate: '2026-04-05',
    durationDays: 4,
    spentHours: 0,
    progress: 0,
    blockingTaskIds: [],
    dependencies: [],
    tags: [],
    createdAt: '2026-04-01T08:00:00.000Z',
    updatedAt: '2026-04-01T08:00:00.000Z',
    ...overrides,
  };
}

describe('P180: status przy 100% postępu (jednostkowe i HTTP)', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('jednostkowo: auto-done działa tylko przy przejściu <100 -> 100 i szanuje ręczny status po otwarciu liścia, rodzica oraz przywróceniu z anulowanych', () => {
    // 1. Liść: przejście 50 -> 100 automatycznie ustawia done
    const leafPrev = makeTask({ id: 'L1', status: 'in_progress', progress: 50 });
    const leafNow = { ...leafPrev, progress: 100 };
    const rTransition = applyDependencyRules([leafNow], {
      today: '2026-04-05',
      statuses: DEFAULT_TASK_STATUSES,
      previousTasks: [leafPrev],
    });
    expect(rTransition.updatedTasks[0].status).toBe('done');

    // 2. Liść: ponowne wysłanie progress: 100 z ręcznie wybranym statusem otwartym (np. z modalu edycji) NIE nadpisuje statusu
    const rManualModal = applyDependencyRules(
      [{ ...rTransition.updatedTasks[0], status: 'in_progress', progress: 100 }],
      {
        today: '2026-04-05',
        statuses: DEFAULT_TASK_STATUSES,
        previousTasks: [{ ...rTransition.updatedTasks[0], status: 'in_progress', progress: 100 }],
      }
    );
    expect(rManualModal.updatedTasks[0].status).toBe('in_progress');

    // 3. Liść: reconcileLeafTaskConsistency przy braku przejścia nie wymusza done, ale ogranicza postęp do 99%
    const leafAt100: any = { id: 'L2', status: 'review', progress: 100 };
    expect(
      reconcileLeafTaskConsistency(leafAt100, {
        previousStatus: 'review',
        previousProgress: 100,
        hasSubtasks: false,
      })
    ).toEqual({ changed: true, statusChangedToDone: false });
    expect(leafAt100.status).toBe('review');
    expect(leafAt100.progress).toBe(99);

    // 4. Przywrócone z anulowanych zadanie z progress: 100 nie zamienia się automatycznie w done
    const cancelledPrev = makeTask({ id: 'LC', status: 'cancelled', progress: 100 });
    const restoredNow = makeTask({ id: 'LC', status: 'in_progress', progress: 100 });
    const rRestore = applyDependencyRules([restoredNow], {
      today: '2026-04-05',
      statuses: DEFAULT_TASK_STATUSES,
      previousTasks: [cancelledPrev],
    });
    expect(rRestore.updatedTasks[0].status).toBe('in_progress');

    // 5. Rodzic z ukończonymi podzadaniami: przejście z nieukończonego na wszystkie ukończone zamyka rodzica,
    // ale późniejsza ręczna zmiana statusu rodzica na in_progress zostaje zachowana aż do ponownego przejścia podzadania
    const parent = makeTask({ id: 'P', status: 'in_progress', progress: 50 });
    const s1 = makeTask({ id: 'S1', parentId: 'P', status: 'done', progress: 100 });
    const s2Open = makeTask({ id: 'S2', parentId: 'P', status: 'in_progress', progress: 50 });
    const s2Done = makeTask({ id: 'S2', parentId: 'P', status: 'done', progress: 100 });

    const rParentAuto = applyDependencyRules([parent, s1, s2Done], {
      today: '2026-04-05',
      statuses: DEFAULT_TASK_STATUSES,
      previousTasks: [parent, s1, s2Open],
    });
    const closedParent = rParentAuto.updatedTasks.find((t) => t.id === 'P')!;
    expect(closedParent.status).toBe('done');
    expect(closedParent.progress).toBe(100);

    const reopenedParentInput = { ...closedParent, status: 'in_progress' as const, progress: 100 };
    const rParentManualHold = applyDependencyRules([reopenedParentInput, s1, s2Done], {
      today: '2026-04-06',
      statuses: DEFAULT_TASK_STATUSES,
      previousTasks: [closedParent, s1, s2Done],
    });
    const heldParent = rParentManualHold.updatedTasks.find((t) => t.id === 'P')!;
    expect(heldParent.status).toBe('in_progress');
    expect(heldParent.progress).toBe(99);

    // Kolejna edycja rodzica (np. zmiana tytułu) również zachowuje ręczny status
    const rParentEdit = applyDependencyRules(
      [{ ...heldParent, title: 'Nowy tytuł' }, s1, s2Done],
      {
        today: '2026-04-07',
        statuses: DEFAULT_TASK_STATUSES,
        previousTasks: [heldParent, s1, s2Done],
      }
    );
    expect(rParentEdit.updatedTasks.find((t) => t.id === 'P')!.status).toBe('in_progress');

    // Dopiero ponowne otwarcie podzadania i ponowne ukończenie prowadzi do ponownego auto-done
    const rSubReopen = applyDependencyRules([heldParent, s1, s2Open], {
      today: '2026-04-07',
      statuses: DEFAULT_TASK_STATUSES,
      previousTasks: [heldParent, s1, s2Done],
    });
    const rParentAutoAgain = applyDependencyRules(
      [rSubReopen.updatedTasks.find((t) => t.id === 'P')!, s1, s2Done],
      {
        today: '2026-04-08',
        statuses: DEFAULT_TASK_STATUSES,
        previousTasks: rSubReopen.updatedTasks,
      }
    );
    expect(rParentAutoAgain.updatedTasks.find((t) => t.id === 'P')!.status).toBe('done');
  });

  it('HTTP: zachowuje ręczny status liścia (99%), modalu edycji, rodzica (99%) i zadania przywróconego z anulowanych po przeładowaniu', async () => {
    ctx = await startServer();
    const { user, cookie } = await setupAdmin(ctx.baseUrl);

    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Projekt P180',
        ownerId: user.id,
        startDate: '2026-04-01',
        dueDate: '2026-04-10',
        durationDays: 9,
      }),
    });
    expect(projRes.status).toBe(201);
    const project = (await projRes.json()).project;

    const createTask = async (payload: Record<string, unknown>): Promise<Task> => {
      const r = await fetch(`${ctx!.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ projectId: project.id, ...payload }),
      });
      expect(r.status).toBe(201);
      return (await r.json()).task;
    };

    // A) Liść: 50 -> 100 -> done, następnie ręcznie in_progress -> 99% i trwałe po /api/state
    const leaf = await createTask({
      title: 'Liść P180',
      status: 'in_progress',
      progress: 50,
      startDate: '2026-04-01',
      dueDate: '2026-04-05',
      durationDays: 4,
    });
    const to100 = await fetch(`${ctx.baseUrl}/api/tasks/${leaf.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ progress: 100 }),
    });
    expect(to100.status).toBe(200);
    expect((await to100.json()).task.status).toBe('done');

    const reopenLeaf = await fetch(`${ctx.baseUrl}/api/tasks/${leaf.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'in_progress' }),
    });
    expect(reopenLeaf.status).toBe(200);
    const reopenedLeafJson = await reopenLeaf.json();
    expect(reopenedLeafJson.task.status).toBe('in_progress');
    expect(reopenedLeafJson.task.progress).toBe(99);

    // B) Modal edycji wysyła status otwarty + progress: 100 dla zadania, które już ma 100%
    const modalTask = await createTask({
      title: 'Modal P180',
      status: 'done',
      progress: 100,
      startDate: '2026-04-01',
      dueDate: '2026-04-02',
      durationDays: 1,
    });
    const modalOpenPatch = await fetch(`${ctx.baseUrl}/api/tasks/${modalTask.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'review', progress: 100 }),
    });
    expect(modalOpenPatch.status).toBe(200);
    const modalOpenJson = await modalOpenPatch.json();
    expect(modalOpenJson.task.status).toBe('review');
    expect(modalOpenJson.task.progress).toBe(99);

    // C) Rodzic z ukończonymi podzadaniami: ręczny status otwarty utrzymuje się przy 99%
    const parent = await createTask({
      title: 'Rodzic P180',
      status: 'in_progress',
      progress: 0,
      startDate: '2026-04-01',
      dueDate: '2026-04-05',
      durationDays: 4,
    });
    const sub = await createTask({
      title: 'Podzadanie P180',
      parentId: parent.id,
      status: 'in_progress',
      progress: 50,
      startDate: '2026-04-01',
      dueDate: '2026-04-03',
      durationDays: 2,
    });
    const subDoneRes = await fetch(`${ctx.baseUrl}/api/tasks/${sub.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ progress: 100 }),
    });
    expect(subDoneRes.status).toBe(200);
    const stateAfterSubDone = (
      await (await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json()
    ).state;
    expect(stateAfterSubDone.tasks.find((t: Task) => t.id === parent.id).status).toBe('done');
    expect(stateAfterSubDone.tasks.find((t: Task) => t.id === parent.id).progress).toBe(100);

    const reopenParentRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'in_progress' }),
    });
    expect(reopenParentRes.status).toBe(200);
    const reopenedParent = (await reopenParentRes.json()).task;
    expect(reopenedParent.status).toBe('in_progress');
    expect(reopenedParent.progress).toBe(99);

    const editParentTitleRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: 'Rodzic P180 (po edycji)' }),
    });
    expect(editParentTitleRes.status).toBe(200);
    expect((await editParentTitleRes.json()).task.status).toBe('in_progress');

    // D) Przywrócenie z anulowanych zachowuje otwarty status z progress: 100
    const toCancel = await createTask({
      title: 'Anulowane P180',
      status: 'to_do',
      progress: 100,
      startDate: '2026-04-01',
      dueDate: '2026-04-01',
      durationDays: 0,
    });
    const cancelRes = await fetch(`${ctx.baseUrl}/api/tasks/${toCancel.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ reason: 'Test' }),
    });
    expect(cancelRes.status).toBe(200);
    const restoreRes = await fetch(`${ctx.baseUrl}/api/tasks/${toCancel.id}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({}),
    });
    expect(restoreRes.status).toBe(200);
    const restoredTask = (await restoreRes.json()).task;
    expect(restoredTask.status).not.toBe('done');
    expect(restoredTask.status).not.toBe('cancelled');

    // Przeładowanie stanu (GET /api/state) potwierdza utrwalenie wszystkich decyzji
    const finalState = (
      await (await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json()
    ).state;
    expect(finalState.tasks.find((t: Task) => t.id === leaf.id).status).toBe('in_progress');
    expect(finalState.tasks.find((t: Task) => t.id === leaf.id).progress).toBe(99);
    expect(finalState.tasks.find((t: Task) => t.id === modalTask.id).status).toBe('review');
    expect(finalState.tasks.find((t: Task) => t.id === parent.id).status).toBe('in_progress');
    expect(finalState.tasks.find((t: Task) => t.id === parent.id).progress).toBe(99);
    expect(finalState.tasks.find((t: Task) => t.id === toCancel.id).status).toBe(restoredTask.status);
  });
});

describe('P181: liczenie dni (dzień 0)', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('oblicza różnicę dni kalendarzowych w UTC (ten sam dzień = 0, granice miesiąca/roku, DST)', () => {
    expect(calculateDurationDays('2026-01-01', '2026-01-01')).toBe(0);
    expect(calculateDurationDays('2026-01-01', '2026-01-05')).toBe(4);
    expect(calculateDurationDays('2026-02-28', '2026-03-02')).toBe(2);
    expect(calculateDurationDays('2024-02-28', '2024-03-01')).toBe(2);
    expect(calculateDurationDays('2026-12-30', '2027-01-02')).toBe(3);
    // Zmiana czasu (DST) w Europe/Warsaw: wiosna i jesień 2026
    expect(calculateDurationDays('2026-03-28', '2026-03-30')).toBe(2);
    expect(calculateDurationDays('2026-10-24', '2026-10-26')).toBe(2);
    // Niepoprawne lub odwrócone daty
    expect(calculateDurationDays('2026-05-10', '2026-05-01')).toBe(0);
    expect(calculateDurationDays('', '2026-05-01')).toBe(0);

    // Odwrotne przeliczenie dueDate = startDate + durationDays
    expect(calculateDueDateFromDuration('2026-01-01', 0)).toBe('2026-01-01');
    expect(calculateDueDateFromDuration('2026-01-01', 4)).toBe('2026-01-05');
    expect(calculateDueDateFromDuration('2026-03-28', 2)).toBe('2026-03-30');
    expect(calculateDueDateFromDuration('2026-10-24', 2)).toBe('2026-10-26');
    expect(calculateDueDateFromDuration('2026-12-30', 3)).toBe('2027-01-02');

    // Wartość 0 nie jest zamieniana na fallback
    expect(normalizeDurationDays(0, 7)).toBe(0);
    expect(normalizeDurationDays(undefined, 7)).toBe(7);
  });

  it('waga czasowa getTaskWeight traktuje 0 dni jako wagę 1', () => {
    expect(
      getTaskWeight({ id: 'same-day', estimatedHours: 0, startDate: '2026-05-01', dueDate: '2026-05-01' }, 'estimate')
    ).toBe(1);
    expect(
      getTaskWeight({ id: 'four-days', estimatedHours: 0, startDate: '2026-05-01', dueDate: '2026-05-05' }, 'estimate')
    ).toBe(4);
  });

  it('instancjonowanie szablonu i kaskada obsługują zadania 0-dniowe', () => {
    const project: Project = {
      id: 'prj-tpl-0',
      key: '2026-1_A',
      name: 'Projekt 0d',
      description: '',
      status: 'active',
      priority: 'normal',
      startDate: '2026-06-01',
      dueDate: '2026-06-10',
      durationDays: 9,
      progress: 0,
      ownerId: 'u1',
      memberIds: [],
      color: '#0284c7',
    };
    const template: ProjectTemplate = {
      id: 'tpl-0d',
      name: 'Szablon 0d',
      typeId: 'projekt_budowlany',
      description: '',
      defaultDurationDays: 0,
      defaultPriority: 'normal',
      builtIn: false,
      isCustom: true,
      tasks: [
        {
          key: 'm0',
          title: 'Kamień milowy 0d',
          description: '',
          type: 'milestone',
          priority: 'normal',
          durationDays: 0,
          offsetDays: 0,
          assigneeRole: 'owner',
        },
        {
          key: 't1',
          title: 'Zadanie po kamieniu',
          description: '',
          type: 'task',
          priority: 'normal',
          durationDays: 4,
          offsetDays: 1,
          blockerKeys: ['m0'],
          assigneeRole: 'owner',
        },
      ],
    };

    const summary = computeTemplateSelectionSummary(template.tasks, '2026-06-01', new Set(['m0', 't1']));
    expect(summary.firstTaskDate).toBe('2026-06-01');
    expect(summary.lastTaskDate).toBe('2026-06-06');

    const inst = instantiateTemplateForProject({
      template,
      project,
      caller: { id: 'u1', role: 'admin' },
    });
    expect(inst.ok).toBe(true);
    if (!inst.ok) return;
    expect(inst.tasks[0].startDate).toBe('2026-06-01');
    expect(inst.tasks[0].dueDate).toBe('2026-06-01');
    expect(inst.tasks[0].durationDays).toBe(0);
    expect(inst.tasks[1].startDate).toBe('2026-06-02');
    expect(inst.tasks[1].dueDate).toBe('2026-06-06');
    expect(inst.tasks[1].durationDays).toBe(4);

    // Kaskada harmonogramu nie zamienia 0 dni na 7 dni
    const cascaded = cascadeScheduleDates([
      makeTask({ id: 'A', startDate: '2026-06-01', dueDate: '2026-06-04', durationDays: 3 }),
      makeTask({
        id: 'B',
        status: 'blocked',
        blockingTaskIds: ['A'],
        startDate: '2026-06-01',
        dueDate: '2026-06-01',
        durationDays: 0,
      }),
    ]);
    const bAfter = cascaded.updatedTasks.find((t) => t.id === 'B')!;
    expect(bAfter.startDate).toBe('2026-06-04');
    expect(bAfter.dueDate).toBe('2026-06-04');
    expect(bAfter.durationDays).toBe(0);
  });

  it('normalizacja legacy danych zachowuje daty, przelicza durationDays i jest idempotentna', () => {
    const legacyState: any = {
      initialized: true,
      revision: 1,
      projects: [
        {
          id: 'p1',
          key: '2026-1_A',
          name: 'Legacy Projekt',
          status: 'active',
          priority: 'normal',
          startDate: '2026-01-01',
          dueDate: '2026-01-05',
          durationDays: 5,
          progress: 0,
          ownerId: 'u1',
          color: '#0284c7',
        },
        {
          id: 'p0',
          key: '2026-2_A',
          name: 'Legacy 0d Projekt',
          status: 'active',
          priority: 'normal',
          startDate: '2026-03-10',
          dueDate: '2026-03-10',
          durationDays: 1,
          progress: 0,
          ownerId: 'u1',
          color: '#0284c7',
        },
      ],
      tasks: [
        makeTask({
          id: 't1',
          startDate: '2026-01-01',
          dueDate: '2026-01-05',
          durationDays: 5,
        }),
        makeTask({
          id: 't0',
          startDate: '2026-03-10',
          dueDate: '2026-03-10',
          durationDays: 1,
        }),
      ],
    };

    const changedFirst = normalizeEntitiesDurationDays(legacyState);
    expect(changedFirst).toBe(4);
    expect(legacyState.projects[0].startDate).toBe('2026-01-01');
    expect(legacyState.projects[0].dueDate).toBe('2026-01-05');
    expect(legacyState.projects[0].durationDays).toBe(4);
    expect(legacyState.projects[1].durationDays).toBe(0);
    expect(legacyState.tasks[0].startDate).toBe('2026-01-01');
    expect(legacyState.tasks[0].dueDate).toBe('2026-01-05');
    expect(legacyState.tasks[0].durationDays).toBe(4);
    expect(legacyState.tasks[1].durationDays).toBe(0);

    // Idempotentność
    const changedSecond = normalizeEntitiesDurationDays(legacyState);
    expect(changedSecond).toBe(0);

    // normalizeStateStructure wywołuje tę samą normalizację
    const normalized = normalizeStateStructure({
      projects: [
        {
          id: 'p-s',
          startDate: '2026-10-24',
          dueDate: '2026-10-26',
          durationDays: 3,
        },
      ],
      tasks: [],
    });
    expect(normalized.projects[0].durationDays).toBe(2);
  });

  it('API zachowuje durationDays = 0 dla zadań i projektów z tym samym dniem startu i końca', async () => {
    ctx = await startServer();
    const { user, cookie } = await setupAdmin(ctx.baseUrl);

    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Projekt jednodniowy',
        ownerId: user.id,
        startDate: '2026-05-10',
        dueDate: '2026-05-10',
        durationDays: 0,
      }),
    });
    expect(projRes.status).toBe(201);
    const project = (await projRes.json()).project;
    expect(project.durationDays).toBe(0);

    const taskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Zadanie 0 dni',
        status: 'to_do',
        startDate: '2026-05-10',
        dueDate: '2026-05-10',
        durationDays: 0,
      }),
    });
    expect(taskRes.status).toBe(201);
    const task = (await taskRes.json()).task;
    expect(task.startDate).toBe('2026-05-10');
    expect(task.dueDate).toBe('2026-05-10');
    expect(task.durationDays).toBe(0);
  });
});
