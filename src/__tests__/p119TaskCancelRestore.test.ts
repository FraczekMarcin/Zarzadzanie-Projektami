import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { createApp, type CreateAppOptions } from '../../server.js';
import type { Permission, Project, Task, User, UserRole } from '../types/index.js';
import { canCancelTask, canRestoreCancelledTask } from '../utils/access.js';
import { isApproachingOfficialDeadline } from '../utils/businessDays.js';
import { addCalendarDaysIso, getTodayIsoInTimezone } from '../utils/deadlines.js';
import { buildEventPayload } from '../utils/googleCalendar.js';
import { buildIcs } from '../utils/icsBuilder.js';
import { computeProjectProgress } from '../utils/progress.js';
import { buildDigests, type ReminderSettings } from '../utils/reminders.js';
import { normalizeStateStructure } from '../utils/stateStore.js';
import {
  DEFAULT_TASK_STATUSES,
  getSelectableTaskStatuses,
  isTaskCancelled,
  isTaskCompleted,
  normalizeTaskStatuses,
} from '../utils/taskMeta.js';
import { buildWeeklySummary, type WeeklySummarySettings } from '../utils/weeklySummary.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_PASS = 'Dab-Anulowanie-2026!';
const USER_PASS = 'Sosna-Anulowanie-2026!';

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
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p119-'));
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
      name: 'Admin P119',
      email: 'admin-p119@pracownia.pl',
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  const data = await res.json();
  return { user: data.user, cookie: extractSessionCookie(res) };
}

async function createApprovedUserAndLogin(
  baseUrl: string,
  adminCookie: string,
  payload: {
    name: string;
    email: string;
    role: UserRole;
    permissionDenials?: string[];
  }
): Promise<{ user: any; cookie: string }> {
  const createRes = await fetch(`${baseUrl}/api/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      name: payload.name,
      email: payload.email,
      role: payload.role,
      department: 'Pracownia',
      password: USER_PASS,
    }),
  });
  expect([200, 201]).toContain(createRes.status);
  const createdUser = (await createRes.json()).user;

  if (payload.permissionDenials && payload.permissionDenials.length > 0) {
    const permRes = await fetch(`${baseUrl}/api/users/${createdUser.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ permissionDenials: payload.permissionDenials }),
    });
    expect(permRes.status).toBe(200);
  }

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: payload.email,
      password: USER_PASS,
    }),
  });
  expect(loginRes.status).toBe(200);
  const loginData = await loginRes.json();
  return { user: loginData.user, cookie: extractSessionCookie(loginRes) };
}

describe('P119: Anulowanie i przywracanie zadań', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('definiuje stan systemowy cancelled oraz czyste helpery isTaskCancelled, isTaskCompleted i getSelectableTaskStatuses', () => {
    const cancelledMeta = DEFAULT_TASK_STATUSES.find((s) => s.id === 'cancelled');
    expect(cancelledMeta).toBeTruthy();
    expect(cancelledMeta?.label).toBe('Anulowane');
    expect(cancelledMeta?.color).toBe('slate');
    expect(cancelledMeta?.isClosed).toBe(true);
    expect(cancelledMeta?.isDefault).toBe(false);
    expect(cancelledMeta?.isSystem).toBe(true);
    expect(DEFAULT_TASK_STATUSES[DEFAULT_TASK_STATUSES.length - 1].id).toBe('cancelled');

    // Legacy konfiguracja bez cancelled zostaje uzupełniona, a próba wymuszenia isClosed=false lub isDefault=true jest korygowana
    const normalized = normalizeTaskStatuses([
      { id: 'to_do', label: 'Do zrobienia', color: 'sky', order: 1, isDefault: true, isClosed: false },
      { id: 'done', label: 'Ukończone', color: 'emerald', order: 2, isDefault: false, isClosed: true },
    ]);
    const backfilledCancelled = normalized.find((s) => s.id === 'cancelled');
    expect(backfilledCancelled?.isClosed).toBe(true);
    expect(backfilledCancelled?.isDefault).toBe(false);
    expect(backfilledCancelled?.isSystem).toBe(true);

    const forcedCancelled = normalizeTaskStatuses([
      ...DEFAULT_TASK_STATUSES.map((s) =>
        s.id === 'cancelled'
          ? { ...s, isClosed: false, isDefault: true, isSystem: false }
          : { ...s, isDefault: false }
      ),
    ]);
    expect(forcedCancelled.find((s) => s.id === 'cancelled')?.isClosed).toBe(true);
    expect(forcedCancelled.find((s) => s.id === 'cancelled')?.isDefault).toBe(false);
    expect(forcedCancelled.find((s) => s.id === 'cancelled')?.isSystem).toBe(true);

    // Helpery
    expect(isTaskCancelled({ status: 'cancelled' })).toBe(true);
    expect(isTaskCancelled('cancelled')).toBe(true);
    expect(isTaskCancelled({ status: 'done' })).toBe(false);
    expect(isTaskCompleted({ status: 'done' })).toBe(true);
    expect(isTaskCompleted({ status: 'cancelled' })).toBe(false);

    const customStatuses = [
      ...DEFAULT_TASK_STATUSES,
      {
        id: 'accepted_client',
        label: 'Odebrane przez klienta',
        color: 'emerald' as const,
        order: 8,
        isDefault: false,
        isClosed: true,
      },
    ];
    expect(isTaskCompleted({ status: 'accepted_client' }, customStatuses)).toBe(true);
    expect(isTaskCompleted({ status: 'cancelled' }, customStatuses)).toBe(false);

    const selectable = getSelectableTaskStatuses(customStatuses);
    expect(selectable.some((s) => s.id === 'cancelled')).toBe(false);
    expect(selectable.some((s) => s.id === 'accepted_client')).toBe(true);
  });

  it('egzekwuje uprawnienia canCancelTask i canRestoreCancelledTask (wyłącznie admin lub przypisany wykonawca z tasks.edit != viewer)', () => {
    const project: Project = {
      id: 'prj-1',
      key: '2026-01',
      name: 'Projekt uprawnień',
      description: '',
      status: 'active',
      priority: 'normal',
      startDate: '2026-05-01',
      dueDate: '2026-05-31',
      durationDays: 31,
      progress: 0,
      ownerId: 'usr-owner',
      memberIds: ['usr-admin', 'usr-owner', 'usr-pm', 'usr-dev', 'usr-reporter', 'usr-viewer', 'usr-denied'],
      color: '#0284c7',
    };

    const task: Task = {
      id: 'tsk-1',
      projectId: 'prj-1',
      code: '2026-01-01',
      title: 'Zadanie testowe',
      description: '',
      type: 'task',
      priority: 'normal',
      status: 'to_do',
      assigneeId: 'usr-dev',
      reporterId: 'usr-reporter',
      startDate: '2026-05-01',
      dueDate: '2026-05-05',
      durationDays: 5,
      progress: 20,
      createdAt: '2026-05-01T00:00:00.000Z',
      updatedAt: '2026-05-01T00:00:00.000Z',
    };

    const makeUser = (id: string, role: UserRole, permissionDenials?: Permission[]): User => ({
      id,
      name: id,
      email: `${id}@pracownia.pl`,
      initials: id.slice(0, 2).toUpperCase(),
      department: 'Pracownia',
      role,
      isApproved: true,
      permissionDenials,
    });

    const admin = makeUser('usr-admin', 'admin');
    const assignedDev = makeUser('usr-dev', 'developer');
    const unassignedPm = makeUser('usr-pm', 'project_manager');
    const unassignedOwner = makeUser('usr-owner', 'project_manager');
    const unassignedReporter = makeUser('usr-reporter', 'developer');
    const assignedViewer = makeUser('usr-viewer', 'viewer');
    const assignedDenied = makeUser('usr-denied', 'developer', ['tasks.edit']);

    expect(canCancelTask(admin, task, project)).toBe(true);
    expect(canRestoreCancelledTask(admin, { ...task, status: 'cancelled' }, project)).toBe(true);

    expect(canCancelTask(assignedDev, task, project)).toBe(true);
    expect(canRestoreCancelledTask(assignedDev, { ...task, status: 'cancelled' }, project)).toBe(true);

    expect(canCancelTask(unassignedPm, task, project)).toBe(false);
    expect(canRestoreCancelledTask(unassignedPm, { ...task, status: 'cancelled' }, project)).toBe(false);

    expect(canCancelTask(unassignedOwner, task, project)).toBe(false);
    expect(canCancelTask(unassignedReporter, task, project)).toBe(false);

    expect(canCancelTask(assignedViewer, { ...task, assigneeId: 'usr-viewer' }, project)).toBe(false);
    expect(
      canRestoreCancelledTask(
        assignedViewer,
        { ...task, status: 'cancelled', assigneeId: 'usr-viewer' },
        project
      )
    ).toBe(false);

    expect(canCancelTask(assignedDenied, { ...task, assigneeId: 'usr-denied' }, project)).toBe(false);
    expect(
      canRestoreCancelledTask(
        assignedDenied,
        { ...task, status: 'cancelled', assigneeId: 'usr-denied' },
        project
      )
    ).toBe(false);
  });

  it('PUT /api/admin/variables odrzuca isClosed: false, isDefault: true i usunięcie stanu cancelled; POST/PATCH /api/tasks blokują status cancelled', async () => {
    ctx = await startServer();
    const { cookie: adminCookie, user: adminUser } = await setupAdmin(ctx.baseUrl);

    const badClosedRes = await fetch(`${ctx.baseUrl}/api/admin/variables`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        taskStatuses: DEFAULT_TASK_STATUSES.map((s) =>
          s.id === 'cancelled' ? { ...s, isClosed: false } : s
        ),
      }),
    });
    expect(badClosedRes.status).toBe(400);

    const badDefaultRes = await fetch(`${ctx.baseUrl}/api/admin/variables`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        taskStatuses: DEFAULT_TASK_STATUSES.map((s) =>
          s.id === 'cancelled' ? { ...s, isDefault: true } : { ...s, isDefault: false }
        ),
      }),
    });
    expect(badDefaultRes.status).toBe(400);

    const delCancelledRes = await fetch(`${ctx.baseUrl}/api/admin/variables`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        taskStatuses: DEFAULT_TASK_STATUSES.filter((s) => s.id !== 'cancelled'),
      }),
    });
    expect(delCancelledRes.status).toBe(400);

    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ key: '2026-C1', name: 'Projekt Walidacja' }),
    });
    expect(projRes.status).toBe(201);
    const project = (await projRes.json()).project;

    // POST z status: 'cancelled' -> 400 + oczekiwany komunikat
    const postCancelledRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Próba utworzenia anulowanego',
        status: 'cancelled',
      }),
    });
    expect(postCancelledRes.status).toBe(400);
    const postCancelledJson = await postCancelledRes.json();
    expect(postCancelledJson.error).toBe('Użyj akcji Anuluj/Przywróć zadanie.');

    // POST ze sfałszowanymi polami anulowania ignoruje je
    const createRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Normalne zadanie',
        assigneeId: adminUser.id,
        cancelledAt: '2020-01-01T00:00:00.000Z',
        cancelledBy: 'spoof',
        cancelReason: 'spoof',
        cancelledWithParentId: 'spoof-parent',
      }),
    });
    expect(createRes.status).toBe(201);
    const createdTask = (await createRes.json()).task;
    expect(createdTask.cancelledAt).toBeUndefined();
    expect(createdTask.cancelledBy).toBeUndefined();
    expect(createdTask.cancelReason).toBeUndefined();
    expect(createdTask.cancelledWithParentId).toBeUndefined();

    // PATCH na status: 'cancelled' -> 400
    const patchToCancelled = await fetch(`${ctx.baseUrl}/api/tasks/${createdTask.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ status: 'cancelled' }),
    });
    expect(patchToCancelled.status).toBe(400);
    expect((await patchToCancelled.json()).error).toBe('Użyj akcji Anuluj/Przywróć zadanie.');

    // Anuluj przez dedykowany endpoint, a następnie PATCH na inny status -> 400
    const cancelRes = await fetch(`${ctx.baseUrl}/api/tasks/${createdTask.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ expectedRevision: createdTask.revision, reason: 'Rezygnacja' }),
    });
    expect(cancelRes.status).toBe(200);
    const cancelledTask = (await cancelRes.json()).task;

    const patchFromCancelled = await fetch(`${ctx.baseUrl}/api/tasks/${createdTask.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ status: 'to_do', expectedRevision: cancelledTask.revision }),
    });
    expect(patchFromCancelled.status).toBe(400);
    expect((await patchFromCancelled.json()).error).toBe('Użyj akcji Anuluj/Przywróć zadanie.');
  });

  it('POST /api/tasks/:id/cancel i /restore egzekwuje 403/409/400, kaskaduje poddrzewo, przelicza postęp, odblokowuje następniki i zapisuje log bezpieczeństwa', async () => {
    ctx = await startServer();
    const { cookie: adminCookie, user: adminUser } = await setupAdmin(ctx.baseUrl);
    const todayIso = getTodayIsoInTimezone('Europe/Warsaw');

    const { user: pmOwner, cookie: pmCookie } = await createApprovedUserAndLogin(
      ctx.baseUrl,
      adminCookie,
      { name: 'Kierownik Nieprzypisany', email: 'pm-p119@pracownia.pl', role: 'project_manager' }
    );
    const { user: devAssignee, cookie: devCookie } = await createApprovedUserAndLogin(
      ctx.baseUrl,
      adminCookie,
      { name: 'Wykonawca Przypisany', email: 'dev-p119@pracownia.pl', role: 'developer' }
    );
    const { user: reporterDev, cookie: reporterCookie } = await createApprovedUserAndLogin(
      ctx.baseUrl,
      adminCookie,
      { name: 'Autor Nieprzypisany', email: 'rep-p119@pracownia.pl', role: 'developer' }
    );
    const { user: viewerUser, cookie: viewerCookie } = await createApprovedUserAndLogin(
      ctx.baseUrl,
      adminCookie,
      { name: 'Obserwator Przypisany', email: 'view-p119@pracownia.pl', role: 'viewer' }
    );

    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        key: '2026-C2',
        name: 'Projekt Anulowania',
        ownerId: pmOwner.id,
        memberIds: [adminUser.id, pmOwner.id, devAssignee.id, reporterDev.id, viewerUser.id],
      }),
    });
    expect(projRes.status).toBe(201);
    const project = (await projRes.json()).project;

    const createTask = async (cookie: string, payload: Record<string, any>) => {
      const r = await fetch(`${ctx!.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ projectId: project.id, ...payload }),
      });
      expect(r.status).toBe(201);
      return (await r.json()).task as Task;
    };

    // Drzewo: parent (z podzadaniami: childOpen 40%, childDone 100%, grandChildOpen 20%)
    const parent = await createTask(adminCookie, {
      title: 'Etap główny',
      assigneeId: devAssignee.id,
      reporterId: reporterDev.id,
      estimatedHours: 10,
      startDate: '2026-05-01',
      dueDate: '2026-05-10',
      durationDays: 10,
    });
    const childOpen = await createTask(adminCookie, {
      parentId: parent.id,
      title: 'Podzadanie otwarte',
      assigneeId: devAssignee.id,
      progress: 40,
      estimatedHours: 10,
      startDate: '2026-05-01',
      dueDate: '2026-05-05',
      durationDays: 5,
    });
    const grandChildOpen = await createTask(adminCookie, {
      parentId: childOpen.id,
      title: 'Wnuk otwarty',
      assigneeId: devAssignee.id,
      progress: 20,
      estimatedHours: 10,
      startDate: '2026-05-01',
      dueDate: '2026-05-03',
      durationDays: 3,
    });
    const childDone = await createTask(adminCookie, {
      parentId: parent.id,
      title: 'Podzadanie ukończone',
      status: 'done',
      assigneeId: devAssignee.id,
      progress: 100,
      estimatedHours: 10,
      startDate: '2026-05-01',
      dueDate: '2026-05-04',
      durationDays: 4,
    });

    // Zadanie ukończone nie może zostać anulowane -> 400
    const cancelDoneRes = await fetch(`${ctx.baseUrl}/api/tasks/${childDone.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: JSON.stringify({ expectedRevision: childDone.revision }),
    });
    expect(cancelDoneRes.status).toBe(400);
    expect((await cancelDoneRes.json()).error).toBe('Zadania ukończonego nie można anulować.');

    // Nieuprawnione role -> 403 (nieprzypisany PM/owner, nieprzypisany autor, viewer)
    for (const badCookie of [pmCookie, reporterCookie, viewerCookie]) {
      const r = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: badCookie },
        body: JSON.stringify({ reason: 'Brak uprawnień' }),
      });
      expect(r.status).toBe(403);
    }

    // Przypisany viewer też -> 403
    const viewerAssignedTask = await createTask(adminCookie, {
      title: 'Zadanie obserwatora',
      assigneeId: viewerUser.id,
    });
    const cancelViewerRes = await fetch(
      `${ctx.baseUrl}/api/tasks/${viewerAssignedTask.id}/cancel`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
        body: JSON.stringify({ expectedRevision: viewerAssignedTask.revision }),
      }
    );
    expect(cancelViewerRes.status).toBe(403);

    // Walidacja długości powodu > 300 znaków -> 400
    const longReasonRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: JSON.stringify({ reason: 'x'.repeat(301) }),
    });
    expect(longReasonRes.status).toBe(400);

    // Konflikt rewizji -> 409
    const latestParentRes = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: adminCookie },
    });
    const latestParent = (await latestParentRes.json()).state.tasks.find(
      (t: Task) => t.id === parent.id
    ) as Task;
    const conflictRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: JSON.stringify({ expectedRevision: (latestParent.revision || 1) + 99 }),
    });
    expect(conflictRes.status).toBe(409);

    // Zależności:
    // 1) soleBlocker -> blockedAfterSole (powinien odblokować się na todayIso)
    const soleBlocker = await createTask(adminCookie, {
      title: 'Jedyny bloker',
      assigneeId: devAssignee.id,
      status: 'to_do',
      startDate: '2026-04-01',
      dueDate: '2026-04-05',
      durationDays: 5,
    });
    const blockedAfterSole = await createTask(adminCookie, {
      title: 'Zablokowane przez jedynego',
      status: 'blocked',
      blockingTaskIds: [soleBlocker.id],
      startDate: '2026-04-06',
      dueDate: '2026-04-09',
      durationDays: 4,
    });
    // 2) [doneBlocker, secondBlocker] -> blockedAfterMixed (po anulowaniu secondBlocker ma startDate = doneBlocker.dueDate)
    const doneBlocker = await createTask(adminCookie, {
      title: 'Bloker ukończony',
      status: 'done',
      progress: 100,
      startDate: '2026-04-01',
      dueDate: '2026-04-12',
      durationDays: 12,
    });
    const secondBlocker = await createTask(adminCookie, {
      title: 'Bloker do anulowania',
      assigneeId: devAssignee.id,
      status: 'to_do',
      startDate: '2026-04-01',
      dueDate: '2026-04-20',
      durationDays: 20,
    });
    const blockedAfterMixed = await createTask(adminCookie, {
      title: 'Zablokowane przez dwa',
      status: 'blocked',
      blockingTaskIds: [doneBlocker.id, secondBlocker.id],
      startDate: '2026-04-21',
      dueDate: '2026-04-25',
      durationDays: 5,
    });

    // Anuluj soleBlocker -> blockedAfterSole odblokowane ze startDate = todayIso
    const cancelSoleRes = await fetch(`${ctx.baseUrl}/api/tasks/${soleBlocker.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: JSON.stringify({ reason: '  Zmiana koncepcji  ' }),
    });
    expect(cancelSoleRes.status).toBe(200);
    const cancelSoleJson = await cancelSoleRes.json();
    expect(cancelSoleJson.task.status).toBe('cancelled');
    expect(cancelSoleJson.task.cancelReason).toBe('Zmiana koncepcji');
    expect(cancelSoleJson.task.cancelledBy).toBe(devAssignee.id);
    expect(cancelSoleJson.task.cancelledAt).toBeTruthy();

    const unblockedSole = (cancelSoleJson.affectedTasks || []).find(
      (t: Task) => t.id === blockedAfterSole.id
    );
    expect(unblockedSole).toBeTruthy();
    expect(unblockedSole.status).toBe('to_do');
    expect(unblockedSole.startDate).toBe(todayIso);
    expect(unblockedSole.dueDate).toBe(addCalendarDaysIso(todayIso, 3));

    // Anuluj secondBlocker -> blockedAfterMixed odblokowane z startDate = doneBlocker.dueDate ('2026-04-12')
    const cancelSecondRes = await fetch(`${ctx.baseUrl}/api/tasks/${secondBlocker.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: JSON.stringify({}),
    });
    expect(cancelSecondRes.status).toBe(200);
    const cancelSecondJson = await cancelSecondRes.json();
    const unblockedMixed = (cancelSecondJson.affectedTasks || []).find(
      (t: Task) => t.id === blockedAfterMixed.id
    );
    expect(unblockedMixed).toBeTruthy();
    expect(unblockedMixed.status).toBe('to_do');
    expect(unblockedMixed.startDate).toBe('2026-04-12');
    expect(unblockedMixed.dueDate).toBe('2026-04-16');

    // Anuluj parent -> kaskada na childOpen i grandChildOpen (z cancelledWithParentId === parent.id), ale childDone zostaje done!
    const stateBeforeParentCancel = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })
    ).json();
    const freshParent = stateBeforeParentCancel.state.tasks.find(
      (t: Task) => t.id === parent.id
    ) as Task;
    const cancelParentRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: JSON.stringify({ expectedRevision: freshParent.revision, reason: 'Etap wstrzymany' }),
    });
    expect(cancelParentRes.status).toBe(200);
    const cancelParentJson = await cancelParentRes.json();
    expect(cancelParentJson.task.status).toBe('cancelled');
    expect(cancelParentJson.task.cancelledWithParentId).toBeUndefined();

    const stateAfterParentCancel = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })
    ).json();
    const tasksAfterCancel: Task[] = stateAfterParentCancel.state.tasks;
    const childOpenAfter = tasksAfterCancel.find((t) => t.id === childOpen.id)!;
    const grandChildAfter = tasksAfterCancel.find((t) => t.id === grandChildOpen.id)!;
    const childDoneAfter = tasksAfterCancel.find((t) => t.id === childDone.id)!;

    expect(childOpenAfter.status).toBe('cancelled');
    expect(childOpenAfter.cancelledWithParentId).toBe(parent.id);
    expect(grandChildAfter.status).toBe('cancelled');
    expect(grandChildAfter.progress).toBe(20); // zachowany postęp
    expect(grandChildAfter.cancelledWithParentId).toBe(parent.id);
    expect(childDoneAfter.status).toBe('done');
    expect(childDoneAfter.cancelledWithParentId).toBeUndefined();

    // Próba ponownego anulowania już anulowanego -> 400
    const cancelAgainRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });
    expect(cancelAgainRes.status).toBe(400);

    // Próba przywrócenia childOpen podczas gdy parent jest anulowany -> 400
    const restoreChildEarlyRes = await fetch(`${ctx.baseUrl}/api/tasks/${childOpen.id}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: JSON.stringify({ expectedRevision: childOpenAfter.revision }),
    });
    expect(restoreChildEarlyRes.status).toBe(400);

    // Nieuprawnione przywrócenie parent -> 403
    const restoreForbiddenRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: pmCookie },
      body: JSON.stringify({}),
    });
    expect(restoreForbiddenRes.status).toBe(403);

    // Przywrócenie parenta przywraca parent, childOpen i grandChildOpen oraz czyści pola anulowania
    const restoreParentRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: JSON.stringify({ expectedRevision: cancelParentJson.task.revision }),
    });
    expect(restoreParentRes.status).toBe(200);
    const restoreParentJson = await restoreParentRes.json();
    expect(restoreParentJson.task.status).not.toBe('cancelled');
    expect(restoreParentJson.task.cancelledAt).toBeUndefined();
    expect(restoreParentJson.task.cancelledBy).toBeUndefined();
    expect(restoreParentJson.task.cancelReason).toBeUndefined();
    expect(restoreParentJson.task.cancelledWithParentId).toBeUndefined();

    const stateAfterRestore = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })
    ).json();
    const tasksAfterRestore: Task[] = stateAfterRestore.state.tasks;
    const childOpenRestored = tasksAfterRestore.find((t) => t.id === childOpen.id)!;
    const grandChildRestored = tasksAfterRestore.find((t) => t.id === grandChildOpen.id)!;
    expect(childOpenRestored.status).toBe('to_do');
    expect(childOpenRestored.cancelledAt).toBeUndefined();
    expect(childOpenRestored.cancelledWithParentId).toBeUndefined();
    expect(grandChildRestored.status).toBe('to_do');
    expect(grandChildRestored.progress).toBe(20);
    expect(grandChildRestored.cancelledWithParentId).toBeUndefined();

    // Przywrócenie nieanulowanego -> 400
    const restoreActiveRes = await fetch(`${ctx.baseUrl}/api/tasks/${childOpen.id}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({}),
    });
    expect(restoreActiveRes.status).toBe(400);

    // Logi bezpieczeństwa zawierają task_cancelled i task_restored
    const secRes = await fetch(`${ctx.baseUrl}/api/security/events?limit=50`, {
      headers: { Cookie: adminCookie },
    });
    expect(secRes.status).toBe(200);
    const secEvents: Array<{ type: string; details?: Record<string, any> }> = (await secRes.json())
      .events;
    expect(secEvents.some((e) => e.type === 'task_cancelled')).toBe(true);
    expect(secEvents.some((e) => e.type === 'task_restored')).toBe(true);

    // Scenariusz: parent z WSZYSTKIMI podzadaniami anulowanymi NIE oznacza się jako ukończony;
    // parent z 1 podzadaniem done i 1 anulowanym oznacza się jako ukończony
    const allCancelParent = await createTask(adminCookie, {
      title: 'Rodzic wszystkich anulowanych',
      assigneeId: devAssignee.id,
    });
    const subA = await createTask(adminCookie, {
      parentId: allCancelParent.id,
      title: 'Pod A',
      assigneeId: devAssignee.id,
      progress: 50,
    });
    const subB = await createTask(adminCookie, {
      parentId: allCancelParent.id,
      title: 'Pod B',
      assigneeId: devAssignee.id,
      progress: 0,
    });
    expect((await fetch(`${ctx.baseUrl}/api/tasks/${subA.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: JSON.stringify({}),
    })).status).toBe(200);
    expect((await fetch(`${ctx.baseUrl}/api/tasks/${subB.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: JSON.stringify({}),
    })).status).toBe(200);

    const afterAllCancelState = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })
    ).json();
    const allCancelParentAfter = afterAllCancelState.state.tasks.find(
      (t: Task) => t.id === allCancelParent.id
    ) as Task;
    expect(allCancelParentAfter.status).not.toBe('done');
    expect(isTaskCompleted(allCancelParentAfter)).toBe(false);

    // Przywróć subA i oznacz go jako done -> teraz subA=done, subB=cancelled -> rodzic staje się done!
    expect((await fetch(`${ctx.baseUrl}/api/tasks/${subA.id}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: JSON.stringify({}),
    })).status).toBe(200);
    const doneSubARes = await fetch(`${ctx.baseUrl}/api/tasks/${subA.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: devCookie },
      body: JSON.stringify({ status: 'done' }),
    });
    expect(doneSubARes.status).toBe(200);
    const afterMixedSubState = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })
    ).json();
    const mixedParentAfter = afterMixedSubState.state.tasks.find(
      (t: Task) => t.id === allCancelParent.id
    ) as Task;
    expect(mixedParentAfter.status).toBe('done');
    expect(isTaskCompleted(mixedParentAfter)).toBe(true);

    // Zgodność z koszem i POST /api/state: anulowane zadanie zachowuje swoje pola po DELETE i przywróceniu z kosza
    const trashRes = await fetch(`${ctx.baseUrl}/api/tasks/${soleBlocker.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(trashRes.status).toBe(200);
    const trashEntryId = (await trashRes.json()).trashId;
    expect(trashEntryId).toBeTruthy();

    const restoreTrashRes = await fetch(`${ctx.baseUrl}/api/trash/${trashEntryId}/restore`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(restoreTrashRes.status).toBe(200);
    const restoredFromTrash = (await restoreTrashRes.json()).restored.task as Task;
    expect(restoredFromTrash.status).toBe('cancelled');
    expect(restoredFromTrash.cancelReason).toBe('Zmiana koncepcji');
    expect(restoredFromTrash.cancelledBy).toBe(devAssignee.id);
    expect(restoredFromTrash.cancelledAt).toBeTruthy();

    // POST /api/state zachowuje pola anulowania
    const stateBeforeSync = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })
    ).json();
    const syncRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        expectedRevision: stateBeforeSync.state.revision,
        projects: stateBeforeSync.state.projects,
        tasks: stateBeforeSync.state.tasks,
      }),
    });
    expect(syncRes.status).toBe(200);
    const stateAfterSync = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })
    ).json();
    const syncedCancelled = stateAfterSync.state.tasks.find(
      (t: Task) => t.id === soleBlocker.id
    ) as Task;
    expect(syncedCancelled.status).toBe('cancelled');
    expect(syncedCancelled.cancelReason).toBe('Zmiana koncepcji');
    expect(syncedCancelled.cancelledBy).toBe(devAssignee.id);
  });

  it('wyklucza zadania anulowane z deadline warning, przypomnień, podsumowań i postępu, zachowując status CANCELLED w kalendarzu/ICS', () => {
    const project: Project = {
      id: 'prj-cal',
      key: '2026-CAL',
      name: 'Projekt Kalendarz',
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

    const today = '2026-05-11';
    const cancelledTask: Task = {
      id: 't-canc',
      projectId: 'prj-cal',
      code: '2026-CAL-01',
      title: 'Anulowane zadanie',
      description: '',
      type: 'task',
      priority: 'critical',
      status: 'cancelled',
      assigneeId: 'usr-1',
      reporterId: 'usr-1',
      startDate: '2026-05-01',
      dueDate: '2026-05-11',
      durationDays: 5,
      progress: 25,
      isOfficialDeadline: true,
      cancelledAt: '2026-05-10T10:00:00.000Z',
      cancelledBy: 'usr-1',
      cancelReason: 'Powód testowy',
      createdAt: '2026-05-01T00:00:00.000Z',
      updatedAt: '2026-05-10T10:00:00.000Z',
    };
    const openTask: Task = {
      id: 't-open',
      projectId: 'prj-cal',
      code: '2026-CAL-02',
      title: 'Aktywne zadanie',
      description: '',
      type: 'task',
      priority: 'normal',
      status: 'in_progress',
      assigneeId: 'usr-1',
      reporterId: 'usr-1',
      startDate: '2026-05-10',
      dueDate: '2026-05-12',
      durationDays: 3,
      progress: 50,
      isOfficialDeadline: true,
      createdAt: '2026-05-01T00:00:00.000Z',
      updatedAt: '2026-05-01T00:00:00.000Z',
    };

    // Wykluczenie z terminów urzędowych, przypomnień, podsumowania i postępu
    expect(isApproachingOfficialDeadline(cancelledTask, today)).toBe(false);
    expect(isApproachingOfficialDeadline(openTask, today)).toBe(true);

    const reminderSettings: ReminderSettings = {
      enabled: true,
      sendHour: 8,
      timezone: 'Europe/Warsaw',
      daysBefore: [0, 1, 2, 3],
      notifyOverdue: true,
      appBaseUrl: 'http://localhost:3000',
    };
    const digests = buildDigests(
      [cancelledTask, openTask],
      [project],
      [user],
      Date.parse('2026-05-11T09:00:00Z'),
      reminderSettings
    );
    expect(digests).toHaveLength(1);
    expect(digests[0].sections.flatMap((s) => s.tasks.map((t) => t.id))).toEqual(['t-open']);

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
      [cancelledTask, openTask],
      [project],
      [user],
      Date.parse('2026-05-11T09:00:00Z'),
      weeklySettings
    );
    expect(summaries).toHaveLength(1);
    expect(summaries[0].totalOpen).toBe(1);
    expect(summaries[0].projects[0].upcomingItems.map((t) => t.id)).toEqual(['t-open']);

    // Postęp projektu pomija zadanie anulowane
    expect(
      computeProjectProgress([cancelledTask, { ...openTask, status: 'done', progress: 100 }])
    ).toBe(100);
    expect(computeProjectProgress([cancelledTask, openTask])).toBe(50);

    // Kalendarz / ICS zachowuje status CANCELLED
    const gcalEvent = buildEventPayload(cancelledTask, project);
    expect(gcalEvent.status).toBe('cancelled');
    const ics = buildIcs([cancelledTask], 'Kalendarz', new Map([[project.id, project]]));
    expect(ics).toContain('STATUS:CANCELLED');

    // normalizeStateStructure zachowuje pola anulowania i stan cancelled
    const normalized = normalizeStateStructure({
      initialized: true,
      revision: 1,
      projects: [project],
      tasks: [cancelledTask],
    });
    expect(normalized.tasks[0].status).toBe('cancelled');
    expect(normalized.tasks[0].cancelReason).toBe('Powód testowy');
    expect(normalized.tasks[0].cancelledBy).toBe('usr-1');
  });
});
