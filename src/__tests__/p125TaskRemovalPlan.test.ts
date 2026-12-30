import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { createApp, type CreateAppOptions } from '../../server.js';
import type { Task, User, UserRole } from '../types/index.js';
import {
  buildTaskRemovalPlan,
  getDefaultSelection,
  normalizeSelection,
  validateRemovalSelection,
} from '../utils/taskRemovalPlan.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_PASS = 'Dab-Plan-2026!';
const USER_PASS = 'Sosna-Plan-2026!';

interface TestServerContext {
  baseUrl: string;
  dataDir: string;
  close: () => Promise<void>;
}

function makeTask(overrides: Partial<Task> & { id: string; projectId: string; code: string; title: string }): Task {
  return {
    description: '',
    type: 'task',
    priority: 'normal',
    status: 'to_do',
    reporterId: 'u-admin',
    startDate: '2026-06-01',
    dueDate: '2026-06-05',
    durationDays: 5,
    progress: 0,
    revision: 1,
    createdAt: '2026-06-01T08:00:00.000Z',
    updatedAt: '2026-06-01T08:00:00.000Z',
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
    if (raw.includes('zp_session=')) {
      return raw.split(';')[0];
    }
  }
  return '';
}

async function startServer(overrides: Partial<CreateAppOptions> = {}): Promise<TestServerContext> {
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p125-'));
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
      name: 'Admin P125',
      email: 'admin-p125@pracownia.pl',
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
  payload: { name: string; email: string; role: UserRole }
): Promise<{ user: any; cookie: string }> {
  const createRes = await fetch(`${baseUrl}/api/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      ...payload,
      password: USER_PASS,
    }),
  });
  expect(createRes.status).toBe(200);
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

async function createProject(
  baseUrl: string,
  cookie: string,
  payload: { name: string; key: string; memberIds?: string[] }
): Promise<any> {
  const res = await fetch(`${baseUrl}/api/projects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      name: payload.name,
      key: payload.key,
      status: 'active',
      startDate: '2026-06-01',
      dueDate: '2026-06-30',
      memberIds: payload.memberIds || [],
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()).project;
}

async function createTask(
  baseUrl: string,
  cookie: string,
  payload: Record<string, any>
): Promise<any> {
  const res = await fetch(`${baseUrl}/api/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(payload),
  });
  expect(res.status).toBe(201);
  return (await res.json()).task;
}

async function getState(baseUrl: string, cookie: string): Promise<any> {
  const res = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } });
  expect(res.status).toBe(200);
  const data = await res.json();
  return data.state ?? data;
}

describe('P125: taskRemovalPlan — czysta logika', () => {
  const admin: User = {
    id: 'u-admin',
    name: 'Admin',
    email: 'admin@test.pl',
    role: 'admin',
    department: 'Zarząd',
    initials: 'AD',
  };
  const owner: User = {
    id: 'u-owner',
    name: 'Owner',
    email: 'owner@test.pl',
    role: 'developer',
    department: 'Projektowanie',
    initials: 'OW',
  };
  const other: User = {
    id: 'u-other',
    name: 'Other',
    email: 'other@test.pl',
    role: 'developer',
    department: 'Projektowanie',
    initials: 'OT',
  };
  const viewer: User = {
    id: 'u-viewer',
    name: 'Viewer',
    email: 'viewer@test.pl',
    role: 'viewer',
    department: 'Obserwator',
    initials: 'VW',
  };
  const project = {
    id: 'p1',
    ownerId: 'u-admin',
    memberIds: ['u-admin', 'u-owner', 'u-other', 'u-viewer'],
  };

  it('buduje plan z podzadaniami, przechodnimi zadaniami blokowanymi, podzadaniami zależnych i obsługuje cykle', () => {
    const tasks: Task[] = [
      makeTask({ id: 'root', projectId: 'p1', code: 'P-1', title: 'Rodzic', assigneeId: 'u-owner' }),
      makeTask({ id: 'sub1', projectId: 'p1', code: 'P-2', title: 'Podzadanie 1', parentId: 'root', assigneeId: 'u-other' }),
      makeTask({ id: 'sub1-1', projectId: 'p1', code: 'P-3', title: 'Wnuk', parentId: 'sub1', assigneeId: 'u-other' }),
      makeTask({ id: 'subDone', projectId: 'p1', code: 'P-4', title: 'Ukończone', parentId: 'root', status: 'done', progress: 100 }),
      makeTask({ id: 'subCanc', projectId: 'p1', code: 'P-5', title: 'Anulowane', parentId: 'root', status: 'cancelled' }),
      // Zależne od podzadania (blockingTaskIds)
      makeTask({ id: 'dep1', projectId: 'p1', code: 'P-6', title: 'Zależne 1', blockingTaskIds: ['sub1'], status: 'blocked', assigneeId: 'u-other' }),
      // Podzadanie zależnego
      makeTask({ id: 'dep1Sub', projectId: 'p1', code: 'P-7', title: 'Podzadanie zależnego', parentId: 'dep1', assigneeId: 'u-owner' }),
      // Przechodnio zależne (dependencies) + cykl powrotny do root
      makeTask({ id: 'dep2', projectId: 'p1', code: 'P-8', title: 'Zależne 2', dependencies: ['dep1'], status: 'blocked', assigneeId: 'u-owner' }),
      // Zadanie niezwiązane
      makeTask({ id: 'unrelated', projectId: 'p1', code: 'P-9', title: 'Niezwiązane' }),
      // Zadanie z innego projektu
      makeTask({ id: 'otherProj', projectId: 'p2', code: 'X-1', title: 'Inny projekt', blockingTaskIds: ['root'] }),
    ];
    // Cykl: root zależy od dep2
    tasks[0].blockingTaskIds = ['dep2'];

    const cancelPlan = buildTaskRemovalPlan(tasks, 'root', 'cancel', owner, { project });
    const ids = cancelPlan.items.map((i) => i.id);

    expect(new Set(ids).size).toBe(ids.length); // brak duplikatów
    expect(ids).toEqual(['root', 'sub1', 'sub1-1', 'subDone', 'subCanc', 'dep1', 'dep1Sub', 'dep2']);
    expect(ids).not.toContain('unrelated');
    expect(ids).not.toContain('otherProj');

    const byId = new Map(cancelPlan.items.map((i) => [i.id, i]));
    expect(byId.get('root')).toMatchObject({ role: 'root', depth: 0, selectable: true, canAct: true, requiredWithParent: false });
    // Przypisany do rodzica zarządza podzadaniami przypisanymi do innych osób
    expect(byId.get('sub1')).toMatchObject({ role: 'subtask', depth: 1, parentInPlanId: 'root', selectable: true, canAct: true, requiredWithParent: true });
    expect(byId.get('sub1-1')).toMatchObject({ role: 'subtask', depth: 2, parentInPlanId: 'sub1', selectable: true, canAct: true, requiredWithParent: true });
    // Ukończone i anulowane w trybie cancel: widoczne, niepodlegające zaznaczeniu, niewymagane
    expect(byId.get('subDone')).toMatchObject({ role: 'subtask', selectable: false, requiredWithParent: false });
    expect(byId.get('subCanc')).toMatchObject({ role: 'subtask', selectable: false, requiredWithParent: false });
    // Zadanie zależne przypisane do innej osoby: brak uprawnień
    expect(byId.get('dep1')).toMatchObject({
      role: 'dependent',
      depth: 0,
      canAct: false,
      selectable: false,
      reason: 'Brak uprawnień do anulowania tego zadania',
    });
    // Podzadanie zależnego przypisane do ownera: ma uprawnienie
    expect(byId.get('dep1Sub')).toMatchObject({
      role: 'dependentSubtask',
      depth: 1,
      parentInPlanId: 'dep1',
      canAct: true,
      selectable: true,
      requiredWithParent: true,
    });
    expect(byId.get('dep2')).toMatchObject({ role: 'dependent', depth: 0, canAct: true, selectable: true });

    // Domyślne zaznaczenie: tylko root + jego selectable/canAct podzadania (bez zależnych)
    expect(getDefaultSelection(cancelPlan)).toEqual(['root', 'sub1', 'sub1-1']);

    // Tryb delete dla admina: wszystkie podzadania (także ukończone i anulowane) są wymagane
    const deleteAdminPlan = buildTaskRemovalPlan(tasks, 'root', 'delete', admin, { project });
    const delById = new Map(deleteAdminPlan.items.map((i) => [i.id, i]));
    expect(delById.get('subDone')).toMatchObject({ canAct: true, selectable: true, requiredWithParent: true });
    expect(delById.get('subCanc')).toMatchObject({ canAct: true, selectable: true, requiredWithParent: true });
    expect(getDefaultSelection(deleteAdminPlan)).toEqual(['root', 'sub1', 'sub1-1', 'subDone', 'subCanc']);

    // Tryb delete dla nie-admina: wszystkie z canAct=false i selectable=false
    const deleteOwnerPlan = buildTaskRemovalPlan(tasks, 'root', 'delete', owner, { project });
    expect(deleteOwnerPlan.items.every((i) => !i.canAct && !i.selectable)).toBe(true);

    // Viewer: brak uprawnień zarówno dla cancel jak i delete
    const cancelViewerPlan = buildTaskRemovalPlan(tasks, 'root', 'cancel', viewer, { project });
    expect(cancelViewerPlan.items.every((i) => !i.canAct && !i.selectable)).toBe(true);
    const deleteViewerPlan = buildTaskRemovalPlan(tasks, 'root', 'delete', viewer, { project });
    expect(deleteViewerPlan.items.every((i) => !i.canAct && !i.selectable)).toBe(true);
  });

  it('normalizeSelection odznacza rodziców kaskadowo w górę i buduje listę kept; validateRemovalSelection egzekwuje spójność', () => {
    const tasks: Task[] = [
      makeTask({ id: 'root', projectId: 'p1', code: 'P-1', title: 'Rodzic' }),
      makeTask({ id: 'sub1', projectId: 'p1', code: 'P-2', title: 'Poziom 1', parentId: 'root' }),
      makeTask({ id: 'sub1-1', projectId: 'p1', code: 'P-3', title: 'Poziom 2', parentId: 'sub1' }),
      makeTask({ id: 'done', projectId: 'p1', code: 'P-4', title: 'Ukończone', parentId: 'root', status: 'done', progress: 100 }),
    ];

    const plan = buildTaskRemovalPlan(tasks, 'root', 'cancel', admin, { project });

    // Odznaczenie wnuka odznacza sub1 oraz root kaskadowo
    const norm = normalizeSelection(plan, ['root', 'sub1']);
    expect(norm.selectedIds).toEqual([]);
    expect(norm.kept).toEqual([
      { id: 'sub1', code: 'P-2', reason: 'Zostaje, ponieważ zostaje jego podzadanie P-3' },
      { id: 'root', code: 'P-1', reason: 'Zostaje, ponieważ zostaje jego podzadanie P-2' },
    ]);

    // Puste zaznaczenie jest poprawne w czystej funkcji
    expect(validateRemovalSelection(plan, [])).toEqual({ valid: true, effectiveSelection: [] });

    // Rodzic bez wymaganego podzadania → błąd
    const invalidParent = validateRemovalSelection(plan, ['root', 'sub1']);
    expect(invalidParent.valid).toBe(false);
    expect(invalidParent.errorStatus).toBe(400);
    expect(invalidParent.error).toContain('P-2');
    expect(invalidParent.error).toContain('P-3');

    // Rodzic + wymagane podzadania bez ukończonego (cancel) → poprawne
    const validCancel = validateRemovalSelection(plan, ['root', 'sub1', 'sub1-1']);
    expect(validCancel).toEqual({ valid: true, effectiveSelection: ['root', 'sub1', 'sub1-1'] });

    // Próba zaznaczenia ukończonego w trybie cancel → błąd
    const invalidDone = validateRemovalSelection(plan, ['done']);
    expect(invalidDone.valid).toBe(false);
    expect(invalidDone.errorStatus).toBe(400);

    // ID spoza planu → błąd
    const invalidForeign = validateRemovalSelection(plan, ['ghost']);
    expect(invalidForeign.valid).toBe(false);
    expect(invalidForeign.errorStatus).toBe(400);

    // Tryb delete wymaga także ukończonego podzadania
    const delPlan = buildTaskRemovalPlan(tasks, 'root', 'delete', admin, { project });
    const invalidDel = validateRemovalSelection(delPlan, ['root', 'sub1', 'sub1-1']);
    expect(invalidDel.valid).toBe(false);
    expect(invalidDel.error).toContain('P-1');
    expect(invalidDel.error).toContain('P-4');
  });
});

describe('P125: endpointy POST /api/tasks/:id/cancel (taskIds) i POST /api/tasks/:id/delete-selected', () => {
  const servers: TestServerContext[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('cancel z taskIds: anuluje same podzadania (rodzic zostaje i aktualizuje postęp), obsługuje zależne, błędy 400/403/409 i zgodność wsteczną', async () => {
    const ctx = await startServer();
    servers.push(ctx);
    const admin = await setupAdmin(ctx.baseUrl);
    const alice = await createApprovedUserAndLogin(ctx.baseUrl, admin.cookie, {
      name: 'Alice',
      email: 'alice@pracownia.pl',
      role: 'developer',
    });
    const bob = await createApprovedUserAndLogin(ctx.baseUrl, admin.cookie, {
      name: 'Bob',
      email: 'bob@pracownia.pl',
      role: 'developer',
    });
    const project = await createProject(ctx.baseUrl, admin.cookie, {
      name: 'Projekt Cancel',
      key: 'PCN',
      memberIds: [alice.user.id, bob.user.id],
    });

    const parent = await createTask(ctx.baseUrl, admin.cookie, {
      projectId: project.id,
      title: 'Rodzic',
      assigneeId: alice.user.id,
    });
    const childDone = await createTask(ctx.baseUrl, admin.cookie, {
      projectId: project.id,
      title: 'Dziecko done',
      parentId: parent.id,
      status: 'done',
      progress: 100,
      assigneeId: bob.user.id,
    });
    const childTodo = await createTask(ctx.baseUrl, admin.cookie, {
      projectId: project.id,
      title: 'Dziecko todo',
      parentId: parent.id,
      status: 'to_do',
      assigneeId: bob.user.id,
    });
    const depBob = await createTask(ctx.baseUrl, admin.cookie, {
      projectId: project.id,
      title: 'Zależne Boba',
      blockingTaskIds: [childTodo.id],
      status: 'blocked',
      assigneeId: bob.user.id,
    });
    const depAlice = await createTask(ctx.baseUrl, admin.cookie, {
      projectId: project.id,
      title: 'Zależne Alice',
      blockingTaskIds: [parent.id],
      status: 'blocked',
      assigneeId: alice.user.id,
    });
    const unrelated = await createTask(ctx.baseUrl, admin.cookie, {
      projectId: project.id,
      title: 'Niezwiązane',
      assigneeId: alice.user.id,
    });

    // 1. Puste taskIds → 400
    const emptyRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ taskIds: [] }),
    });
    expect(emptyRes.status).toBe(400);

    // 2. Rodzic bez wymaganego podzadania → 400 z kodem zadania
    const missingChildRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ taskIds: [parent.id] }),
    });
    expect(missingChildRes.status).toBe(400);
    const missingChildData = await missingChildRes.json();
    expect(missingChildData.error).toContain(parent.code);
    expect(missingChildData.error).toContain(childTodo.code);

    // 3. ID spoza planu → 400
    const foreignRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ taskIds: [parent.id, childTodo.id, unrelated.id] }),
    });
    expect(foreignRes.status).toBe(400);

    // 4. Alice próbuje anulować zależne Boba → 403
    const forbiddenDepRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ taskIds: [childTodo.id, depBob.id] }),
    });
    expect(forbiddenDepRes.status).toBe(403);

    // 5. Konflikt wersji expectedRevisions → 409
    const conflictRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({
        taskIds: [childTodo.id],
        expectedRevisions: { [childTodo.id]: 999 },
      }),
    });
    expect(conflictRes.status).toBe(409);

    // 6. Anuluj wyłącznie childTodo (rodzic zostaje, childTodo jest Boba ale Alice ma rodzica)
    const childOnlyRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({
        taskIds: [childTodo.id],
        reason: 'Zmiana zakresu',
      }),
    });
    expect(childOnlyRes.status).toBe(200);
    const childOnlyData = await childOnlyRes.json();
    expect(childOnlyData.cancelledIds).toEqual([childTodo.id]);

    // Sprawdź stan: rodzic NIE jest anulowany, postęp 100%, status done (bo jedyne aktywne podzadanie jest done), depBob odblokowane!
    const stateAfter1 = await getState(ctx.baseUrl, admin.cookie);
    const tParent1 = stateAfter1.tasks.find((t: any) => t.id === parent.id);
    const tChildTodo1 = stateAfter1.tasks.find((t: any) => t.id === childTodo.id);
    const tChildDone1 = stateAfter1.tasks.find((t: any) => t.id === childDone.id);
    const tDepBob1 = stateAfter1.tasks.find((t: any) => t.id === depBob.id);

    expect(tChildTodo1.status).toBe('cancelled');
    expect(tChildTodo1.cancelledWithParentId).toBeUndefined();
    expect(tChildDone1.status).toBe('done');
    expect(tParent1.status).toBe('done');
    expect(tParent1.progress).toBe(100);
    expect(tDepBob1.status).toBe('to_do');

    // Przywróć childTodo, aby sprawdzić scenariusz: rodzic + wszystkie wymagane podzadania + zadanie zależne
    const restoreChild = await fetch(`${ctx.baseUrl}/api/tasks/${childTodo.id}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({}),
    });
    expect(restoreChild.status).toBe(200);

    // Anuluj parent + childTodo + depAlice (bez childDone, bo jest ukończone)
    const cancelGroupRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({
        taskIds: [parent.id, childTodo.id, depAlice.id],
        reason: 'Rezygnacja klienta',
      }),
    });
    expect(cancelGroupRes.status).toBe(200);
    const cancelGroupData = await cancelGroupRes.json();
    expect(new Set(cancelGroupData.cancelledIds)).toEqual(new Set([parent.id, childTodo.id, depAlice.id]));

    const stateAfter2 = await getState(ctx.baseUrl, admin.cookie);
    const tChildTodo2 = stateAfter2.tasks.find((t: any) => t.id === childTodo.id);
    const tDepAlice2 = stateAfter2.tasks.find((t: any) => t.id === depAlice.id);
    expect(tChildTodo2.cancelledWithParentId).toBe(parent.id);
    // Zależne anulowane razem nie ma powiązania cancelledWithParentId — można je przywrócić osobno!
    expect(tDepAlice2.cancelledWithParentId).toBeUndefined();

    const restoreDepAlone = await fetch(`${ctx.baseUrl}/api/tasks/${depAlice.id}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({}),
    });
    expect(restoreDepAlone.status).toBe(200);

    // Audit log zawiera tryb cancel_selected i kody zadań
    const secRes = await fetch(`${ctx.baseUrl}/api/security/events?type=task_cancelled`, {
      headers: { Cookie: admin.cookie },
    });
    expect(secRes.status).toBe(200);
    const secEvents = (await secRes.json()).events || [];
    expect(
      secEvents.some(
        (e: any) =>
          e.details?.mode === 'cancel_selected' &&
          Array.isArray(e.details?.taskKeys) &&
          e.details.taskKeys.includes(depAlice.code)
      )
    ).toBe(true);

    // Zgodność wsteczna: cancel bez taskIds
    const legacyParent = await createTask(ctx.baseUrl, admin.cookie, {
      projectId: project.id,
      title: 'Legacy Parent',
      assigneeId: alice.user.id,
    });
    const legacyChild = await createTask(ctx.baseUrl, admin.cookie, {
      projectId: project.id,
      title: 'Legacy Child',
      parentId: legacyParent.id,
      assigneeId: bob.user.id,
    });
    const legacyRes = await fetch(`${ctx.baseUrl}/api/tasks/${legacyParent.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ reason: 'Legacy' }),
    });
    expect(legacyRes.status).toBe(200);
    const stateLegacy = await getState(ctx.baseUrl, admin.cookie);
    expect(stateLegacy.tasks.find((t: any) => t.id === legacyParent.id).status).toBe('cancelled');
    expect(stateLegacy.tasks.find((t: any) => t.id === legacyChild.id).cancelledWithParentId).toBe(legacyParent.id);

    // Zgodność importu POST /api/state
    const importRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify(stateLegacy),
    });
    expect(importRes.status).toBe(200);
  });

  it('delete-selected: tylko admin, waliduje całe poddrzewo, usuwa wybrane do kosza, czyści referencje blokad i odblokowuje zależne', async () => {
    const ctx = await startServer();
    servers.push(ctx);
    const admin = await setupAdmin(ctx.baseUrl);
    const dev = await createApprovedUserAndLogin(ctx.baseUrl, admin.cookie, {
      name: 'Dev',
      email: 'dev@pracownia.pl',
      role: 'developer',
    });
    const project = await createProject(ctx.baseUrl, admin.cookie, {
      name: 'Projekt Delete',
      key: 'PDL',
      memberIds: [dev.user.id],
    });

    const parent = await createTask(ctx.baseUrl, admin.cookie, {
      projectId: project.id,
      title: 'Rodzic do usunięcia',
      assigneeId: dev.user.id,
    });
    const childDone = await createTask(ctx.baseUrl, admin.cookie, {
      projectId: project.id,
      title: 'Ukończone dziecko',
      parentId: parent.id,
      status: 'done',
      progress: 100,
    });
    const childTodo = await createTask(ctx.baseUrl, admin.cookie, {
      projectId: project.id,
      title: 'Aktywne dziecko',
      parentId: parent.id,
      status: 'to_do',
    });
    const dep = await createTask(ctx.baseUrl, admin.cookie, {
      projectId: project.id,
      title: 'Zależne od rodzica',
      blockingTaskIds: [parent.id],
      status: 'blocked',
    });

    // Nie-admin → 403
    const nonAdminRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/delete-selected`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: dev.cookie },
      body: JSON.stringify({ taskIds: [childTodo.id] }),
    });
    expect(nonAdminRes.status).toBe(403);

    // Rodzic bez ukończonego podzadania → 400 (w trybie delete wymagane jest całe poddrzewo)
    const missingDoneRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/delete-selected`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ taskIds: [parent.id, childTodo.id] }),
    });
    expect(missingDoneRes.status).toBe(400);
    const missingDoneData = await missingDoneRes.json();
    expect(missingDoneData.error).toContain(parent.code);
    expect(missingDoneData.error).toContain(childDone.code);

    // Usuń samo podzadanie (rodzic zostaje i przelicza postęp)
    const delChildRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/delete-selected`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ taskIds: [childTodo.id] }),
    });
    expect(delChildRes.status).toBe(200);
    const delChildData = await delChildRes.json();
    expect(delChildData.removedIds).toEqual([childTodo.id]);

    const stateMid = await getState(ctx.baseUrl, admin.cookie);
    expect(stateMid.tasks.some((t: any) => t.id === childTodo.id)).toBe(false);
    expect(stateMid.tasks.find((t: any) => t.id === parent.id).status).toBe('to_do');
    expect(stateMid.tasks.find((t: any) => t.id === parent.id).progress).toBe(99);

    // Usuń rodzica z całym pozostałym poddrzewem (bez niezaznaczonego dep)
    const delTreeRes = await fetch(`${ctx.baseUrl}/api/tasks/${parent.id}/delete-selected`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ taskIds: [parent.id, childDone.id] }),
    });
    expect(delTreeRes.status).toBe(200);
    const delTreeData = await delTreeRes.json();
    expect(new Set(delTreeData.removedIds)).toEqual(new Set([parent.id, childDone.id]));
    expect(delTreeData.trashIds).toHaveLength(2);

    // Niezaznaczone zadanie zależne zostało zachowane, ma wyczyszczone blockingTaskIds i jest odblokowane
    const stateAfter = await getState(ctx.baseUrl, admin.cookie);
    expect(stateAfter.tasks.some((t: any) => t.id === parent.id)).toBe(false);
    expect(stateAfter.tasks.some((t: any) => t.id === childDone.id)).toBe(false);
    const depAfter = stateAfter.tasks.find((t: any) => t.id === dep.id);
    expect(depAfter).toBeDefined();
    expect(depAfter.blockingTaskIds || []).toEqual([]);
    expect(depAfter.status).toBe('to_do');
    expect(depAfter.revision).toBeGreaterThan(dep.revision);

    // Kosz zawiera wszystkie 3 usunięte zadania
    const trashRes = await fetch(`${ctx.baseUrl}/api/trash`, { headers: { Cookie: admin.cookie } });
    expect(trashRes.status).toBe(200);
    const trashItems = (await trashRes.json()).items || [];
    const trashedCodes = new Set(trashItems.map((i: any) => i.code));
    expect(trashedCodes.has(parent.code)).toBe(true);
    expect(trashedCodes.has(childDone.code)).toBe(true);
    expect(trashedCodes.has(childTodo.code)).toBe(true);

    // Audit log zawiera delete_selected i kody usuniętych zadań
    const secRes = await fetch(`${ctx.baseUrl}/api/security/events?type=task_deleted`, {
      headers: { Cookie: admin.cookie },
    });
    expect(secRes.status).toBe(200);
    const secEvents = (await secRes.json()).events || [];
    expect(
      secEvents.some(
        (e: any) =>
          e.details?.mode === 'delete_selected' &&
          Array.isArray(e.details?.taskKeys) &&
          e.details.taskKeys.includes(parent.code) &&
          e.details.taskKeys.includes(childDone.code)
      )
    ).toBe(true);

    // Zgodność wsteczna: DELETE /api/tasks/:id nadal działa dla admina
    const single = await createTask(ctx.baseUrl, admin.cookie, {
      projectId: project.id,
      title: 'Pojedyncze DELETE',
    });
    const legacyDelRes = await fetch(`${ctx.baseUrl}/api/tasks/${single.id}`, {
      method: 'DELETE',
      headers: { Cookie: admin.cookie },
    });
    expect(legacyDelRes.status).toBe(200);
  });
});
