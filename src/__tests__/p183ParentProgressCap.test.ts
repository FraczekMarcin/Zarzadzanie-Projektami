import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createApp, type CreateAppOptions } from '../server/app.js';
import type { Task } from '../types/index.js';
import { DEFAULT_TASK_STATUSES } from '../utils/taskMeta.js';
import {
  computeProgressMap,
  computeProjectProgress,
  recomputeProjectProgress,
  reconcileLeafTaskConsistency,
  reconcileLeafTasksConsistency,
} from '../utils/progress.js';
import { applyDependencyRules } from '../utils/taskDependencies.js';
import { normalizeStateStructure } from '../utils/stateStore.js';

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
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p183-'));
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
      name: 'Admin P183',
      email: 'admin-p183@pracownia.pl',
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
    type: 'projekt',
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

describe('P183: limit 99% dla niezakończonych zadań (nadrzędnych i zwykłych)', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('jednostkowo: rodzic z ukończonymi podzadaniami po zmianie statusu na in_progress/review/to_do ma 99%', () => {
    for (const openStatus of ['in_progress', 'review', 'to_do'] as const) {
      const parent = makeTask({
        id: 'P',
        status: openStatus,
        progress: 100,
        completedAt: '2026-04-05T10:00:00.000Z',
      });
      const sub1 = makeTask({ id: 'S1', parentId: 'P', status: 'done', progress: 100 });
      const sub2 = makeTask({ id: 'S2', parentId: 'P', status: 'done', progress: 100 });

      const map = computeProgressMap([parent, sub1, sub2], {
        weighting: 'estimate',
        taskStatuses: DEFAULT_TASK_STATUSES,
      });
      expect(map.get('P'), `computeProgressMap for parent status=${openStatus}`).toBe(99);
      expect(computeProjectProgress([parent, sub1, sub2], { taskStatuses: DEFAULT_TASK_STATUSES })).toBe(99);

      const state = { projects: [{ id: 'p1', progress: 100 }], tasks: [parent, sub1, sub2] };
      recomputeProjectProgress(state, 'p1', { taskStatuses: DEFAULT_TASK_STATUSES });
      expect(parent.progress).toBe(99);
      expect(state.projects[0].progress).toBe(99);

      const depRes = applyDependencyRules([parent, sub1, sub2], {
        today: '2026-04-06',
        statuses: DEFAULT_TASK_STATUSES,
        previousTasks: [parent, sub1, sub2],
      });
      const parentAfterDep = depRes.updatedTasks.find((t) => t.id === 'P')!;
      expect(parentAfterDep.status).toBe(openStatus);
      expect(parentAfterDep.progress).toBe(99);
      expect(parentAfterDep.completedAt).toBeUndefined();
    }
  });

  it('jednostkowo: zadanie zwykłe ze statusem in_progress/review/to_do nigdy nie ma więcej niż 99%, anulowane bez zmian', () => {
    for (const openStatus of ['in_progress', 'review', 'to_do'] as const) {
      const leaf = makeTask({
        id: 'L',
        status: openStatus,
        progress: 100,
        completedAt: '2026-04-05T10:00:00.000Z',
      });
      expect(computeProgressMap([leaf], { taskStatuses: DEFAULT_TASK_STATUSES }).get('L')).toBe(99);

      const rec = reconcileLeafTaskConsistency(leaf, {
        previousStatus: openStatus,
        previousProgress: 100,
        hasSubtasks: false,
        taskStatuses: DEFAULT_TASK_STATUSES,
      });
      expect(rec.changed).toBe(true);
      expect(leaf.status).toBe(openStatus);
      expect(leaf.progress).toBe(99);
      expect(leaf.completedAt).toBeUndefined();
    }

    const cancelled = makeTask({ id: 'C', status: 'cancelled', progress: 100 });
    expect(reconcileLeafTaskConsistency(cancelled, { hasSubtasks: false }).changed).toBe(false);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.progress).toBe(100);
  });

  it('jednostkowo: normalizeStateStructure i reconcileLeafTasksConsistency poprawiają stare dane (100% + completedAt -> 99%)', () => {
    const legacyState = normalizeStateStructure({
      projects: [{ id: 'p1', progress: 100 }],
      tasks: [
        makeTask({
          id: 'P-legacy',
          status: 'in_progress',
          progress: 100,
          completedAt: '2026-04-01T10:00:00.000Z',
        }),
        makeTask({
          id: 'S-legacy',
          parentId: 'P-legacy',
          status: 'done',
          progress: 100,
          completedAt: '2026-04-01T09:00:00.000Z',
        }),
        makeTask({
          id: 'L-legacy',
          status: 'review',
          progress: 100,
          completedAt: '2026-04-01T10:00:00.000Z',
        }),
        makeTask({
          id: 'C-legacy',
          status: 'cancelled',
          progress: 100,
          completedAt: '2026-04-01T10:00:00.000Z',
        }),
      ],
    });

    const pLeg = legacyState.tasks.find((t: Task) => t.id === 'P-legacy');
    const lLeg = legacyState.tasks.find((t: Task) => t.id === 'L-legacy');
    const cLeg = legacyState.tasks.find((t: Task) => t.id === 'C-legacy');

    expect(pLeg.status).toBe('in_progress');
    expect(pLeg.progress).toBe(99);
    expect(pLeg.completedAt).toBeUndefined();

    expect(lLeg.status).toBe('review');
    expect(lLeg.progress).toBe(99);
    expect(lLeg.completedAt).toBeUndefined();

    expect(cLeg.status).toBe('cancelled');
    expect(cLeg.progress).toBe(100);

    const batch: any[] = [
      makeTask({ id: 'L-batch', status: 'to_do', progress: 100, completedAt: '2026-04-01T00:00:00.000Z' }),
    ];
    const batchRes = reconcileLeafTasksConsistency(batch, { taskStatuses: DEFAULT_TASK_STATUSES });
    expect(batchRes.fixedCount).toBe(1);
    expect(batch[0].status).toBe('to_do');
    expect(batch[0].progress).toBe(99);
    expect(batch[0].completedAt).toBeUndefined();
  });

  it('HTTP: rodzic po zmianie na in_progress ma 99% po przeliczeniu i przeładowaniu, ponowne ukończenie podzadania daje 100% i cofnięcie historii zachowuje regułę', async () => {
    ctx = await startServer();
    const { user, cookie } = await setupAdmin(ctx.baseUrl);

    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'Projekt P183',
        ownerId: user.id,
        startDate: '2026-04-01',
        dueDate: '2026-04-20',
        durationDays: 19,
      }),
    });
    expect(projRes.status).toBe(201);
    const project = (await projRes.json()).project;

    const createTask = async (payload: Record<string, unknown>): Promise<Task> => {
      const r = await fetch(`${ctx!.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          projectId: project.id,
          startDate: '2026-04-01',
          dueDate: '2026-04-10',
          durationDays: 9,
          ...payload,
        }),
      });
      expect(r.status).toBe(201);
      return (await r.json()).task;
    };

    const parent = await createTask({ title: 'Rodzic P183', status: 'in_progress', progress: 0 });
    const sub1 = await createTask({ title: 'Podzadanie 1', parentId: parent.id, status: 'done', progress: 100 });
    const sub2 = await createTask({ title: 'Podzadanie 2', parentId: parent.id, status: 'in_progress', progress: 50 });
    expect(sub1.status).toBe('done');

    // Ukończenie drugiego podzadania -> rodzic automatycznie done / 100%
    const finishSub2 = await fetch(`${ctx.baseUrl}/api/tasks/${sub2.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ progress: 100 }),
    });
    expect(finishSub2.status).toBe(200);
    const afterSubDone = (await (await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json()).state;
    const parentDone = afterSubDone.tasks.find((t: Task) => t.id === parent.id);
    expect(parentDone.status).toBe('done');
    expect(parentDone.progress).toBe(100);

    // Ręczna zmiana statusu rodzica z done na in_progress -> 99% i brak completedAt
    const reopenParentRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'in_progress' }),
    });
    expect(reopenParentRes.status).toBe(200);
    const reopenParentJson = await reopenParentRes.json();
    expect(reopenParentJson.task.status).toBe('in_progress');
    expect(reopenParentJson.task.progress).toBe(99);
    expect(reopenParentJson.task.completedAt).toBeUndefined();
    const reopenLogId = reopenParentJson.activityLog.id;

    // Kolejna edycja (np. zmiana tytułu) i przeładowanie stanu nadal utrzymują in_progress + 99%
    const editTitleRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: 'Rodzic P183 po edycji' }),
    });
    expect(editTitleRes.status).toBe(200);
    const editedParent = (await editTitleRes.json()).task;
    expect(editedParent.status).toBe('in_progress');
    expect(editedParent.progress).toBe(99);

    const reloaded = (await (await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json()).state;
    const reloadedParent = reloaded.tasks.find((t: Task) => t.id === parent.id);
    expect(reloadedParent.status).toBe('in_progress');
    expect(reloadedParent.progress).toBe(99);
    expect(reloadedParent.completedAt).toBeUndefined();

    // Cofnięcie zmiany statusu (in_progress -> done) przywraca done i 100%
    const undoReopenRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/history/${reopenLogId}/undo`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'If-Match': String(reloadedParent.revision),
      },
      body: JSON.stringify({ expectedRevision: reloadedParent.revision }),
    });
    expect(undoReopenRes.status).toBe(200);
    const undoneParent = (await undoReopenRes.json()).task;
    expect(undoneParent.status).toBe('done');
    expect(undoneParent.progress).toBe(100);

    // Ponowna zmiana statusu na review -> 99%, potem cofnięcie innej zmiany (auto-done na sub2) też przestrzega reguły 99%
    const toReviewRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'review' }),
    });
    expect(toReviewRes.status).toBe(200);
    const reviewParent = (await toReviewRes.json()).task;
    expect(reviewParent.status).toBe('review');
    expect(reviewParent.progress).toBe(99);

    // Ponowne otwarcie podzadania i ponowne ukończenie -> rodzic znowu automatycznie done / 100%
    const reopenSub2 = await fetch(`${ctx.baseUrl}/api/tasks/${sub2.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'in_progress', progress: 50 }),
    });
    expect(reopenSub2.status).toBe(200);

    const completeSub2Again = await fetch(`${ctx.baseUrl}/api/tasks/${sub2.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'done', progress: 100 }),
    });
    expect(completeSub2Again.status).toBe(200);

    const finalState = (await (await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json()).state;
    const finalParent = finalState.tasks.find((t: Task) => t.id === parent.id);
    expect(finalParent.status).toBe('done');
    expect(finalParent.progress).toBe(100);

    // Zadanie zwykłe: zmiana done -> to_do / review / in_progress daje 99%
    const leaf = await createTask({ title: 'Liść P183', status: 'done', progress: 100 });
    for (const s of ['in_progress', 'review', 'to_do'] as const) {
      const res = await fetch(`${ctx.baseUrl}/api/tasks/${leaf.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ status: s }),
      });
      expect(res.status).toBe(200);
      const t = (await res.json()).task;
      expect(t.status).toBe(s);
      expect(t.progress).toBe(99);
      expect(t.completedAt).toBeUndefined();
    }

    // Cofnięcie zmiany statusu na zadaniu zwykłym z 100% na otwarty również stosuje limit 99%
    const leafDoneAgain = await fetch(`${ctx.baseUrl}/api/tasks/${leaf.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'done' }),
    });
    expect(leafDoneAgain.status).toBe(200);
    const leafDoneJson = await leafDoneAgain.json();
    expect(leafDoneJson.task.progress).toBe(100);

    const undoLeafDone = await fetch(
      `${ctx.baseUrl}/api/tasks/${leaf.id}/history/${leafDoneJson.activityLog.id}/undo`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          'If-Match': String(leafDoneJson.task.revision),
        },
        body: JSON.stringify({ expectedRevision: leafDoneJson.task.revision }),
      }
    );
    expect(undoLeafDone.status).toBe(200);
    const leafUndone = (await undoLeafDone.json()).task;
    expect(leafUndone.status).toBe('to_do');
    expect(leafUndone.progress).toBe(99);
    expect(leafUndone.completedAt).toBeUndefined();
  });
});
