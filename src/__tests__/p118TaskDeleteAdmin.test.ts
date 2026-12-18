import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { createApp, type CreateAppOptions } from '../../server.js';
import type { UserRole } from '../types/index.js';
import { canDeleteTasks } from '../utils/access.js';
import { getTodayIsoInTimezone } from '../utils/deadlines.js';
import { ALL_PERMISSIONS, PERMISSION_CATALOG } from '../utils/permissions.js';
import { analyzeServerImportGraph, findForbiddenUiPackageImports } from './serverImports.test.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_PASS = 'Dab-Kaskada-2026!';
const USER_PASS = 'Sosna-Zaleznosc-2026!';
const EXPECTED_FORBIDDEN_MSG =
  'Usuwanie zadań jest dostępne tylko dla administratora. Jeśli jesteś przypisany do zadania, możesz je anulować.';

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
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p118-'));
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
      name: 'Admin P118',
      email: 'admin-p118@pracownia.pl',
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
      department: 'Pracownia',
      password: USER_PASS,
    }),
  });
  expect([200, 201]).toContain(createRes.status);
  const createdUser = (await createRes.json()).user;

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: payload.email,
      password: USER_PASS,
    }),
  });
  expect(loginRes.status).toBe(200);
  return { user: createdUser, cookie: extractSessionCookie(loginRes) };
}

describe('P118: Usuwanie zadań wyłącznie przez administratora', () => {
  const contexts: TestServerContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop();
      if (ctx) await ctx.close();
    }
  });

  it('canDeleteTasks zwraca true wyłącznie dla role === "admin" i brak osobnego uprawnienia w katalogu', () => {
    expect(canDeleteTasks({ role: 'admin' })).toBe(true);
    expect(canDeleteTasks({ role: 'project_manager' })).toBe(false);
    expect(canDeleteTasks({ role: 'developer' })).toBe(false);
    expect(canDeleteTasks({ role: 'tester' })).toBe(false);
    expect(canDeleteTasks({ role: 'viewer' })).toBe(false);
    expect(canDeleteTasks({})).toBe(false);
    expect(canDeleteTasks(null)).toBe(false);
    expect(canDeleteTasks(undefined)).toBe(false);

    expect((ALL_PERMISSIONS as readonly string[])).not.toContain('tasks.delete');
    expect(PERMISSION_CATALOG.some((p) => (p.key as string) === 'tasks.delete')).toBe(false);
  });

  it('współdzielone narzędzie access.ts jest wolne od importów react i lucide-react', () => {
    const analysis = analyzeServerImportGraph();
    expect(analysis.sharedUtilsFiles).toContain('src/utils/access.ts');
    const accessAbs = path.resolve(process.cwd(), 'src/utils/access.ts');
    expect(findForbiddenUiPackageImports([accessAbs])).toEqual([]);
  });

  it('HTTP: wyłącznie admin usuwa zadania (401 bez sesji, 403 dla ról/właściciela/zgłaszającego/przypisanego/grantów, 404 dla nieistniejącego)', async () => {
    const ctx = await startServer();
    contexts.push(ctx);
    const { user: admin, cookie: adminCookie } = await setupAdmin(ctx.baseUrl);

    const pm = await createApprovedUserAndLogin(ctx.baseUrl, adminCookie, {
      name: 'Kierownik P118',
      email: 'pm-p118@pracownia.pl',
      role: 'project_manager',
    });
    const dev = await createApprovedUserAndLogin(ctx.baseUrl, adminCookie, {
      name: 'Deweloper P118',
      email: 'dev-p118@pracownia.pl',
      role: 'developer',
    });
    const tester = await createApprovedUserAndLogin(ctx.baseUrl, adminCookie, {
      name: 'Tester P118',
      email: 'tester-p118@pracownia.pl',
      role: 'tester',
    });
    const viewer = await createApprovedUserAndLogin(ctx.baseUrl, adminCookie, {
      name: 'Obserwator P118',
      email: 'viewer-p118@pracownia.pl',
      role: 'viewer',
    });

    // Utwórz grupę z tasks.edit oraz firmę i przypisz dev do obu
    const groupRes = await fetch(`${ctx.baseUrl}/api/admin/permission-groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Edycja zadań P118',
        permissions: ['tasks.edit', 'projects.edit'],
      }),
    });
    expect(groupRes.status).toBe(201);
    const groupId = (await groupRes.json()).group.id;

    const compRes = await fetch(`${ctx.baseUrl}/api/companies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Pracownia P118', letter: 'P' }),
    });
    expect([200, 201]).toContain(compRes.status);
    const companyId = (await compRes.json()).company.id;

    const devAccessRes = await fetch(`${ctx.baseUrl}/api/admin/users/${dev.user.id}/access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        permissionGrants: ['tasks.edit'],
        groupIds: [groupId],
        companyIds: [companyId],
      }),
    });
    expect(devAccessRes.status).toBe(200);

    // Projekt którego właścicielem jest PM, a członkami wszyscy
    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt P118',
        key: 'P118',
        ownerId: pm.user.id,
        companyId,
        memberIds: [admin.id, pm.user.id, dev.user.id, tester.user.id, viewer.user.id],
      }),
    });
    expect([200, 201]).toContain(projRes.status);
    const project = (await projRes.json()).project;

    // Zadanie zgłoszone przez dev i przypisane do dev
    const devTaskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: dev.cookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Zadanie własne dewelopera',
        assigneeId: dev.user.id,
        progress: 50,
        status: 'in_progress',
      }),
    });
    expect([200, 201]).toContain(devTaskRes.status);
    const devTask = (await devTaskRes.json()).task;

    // Zadanie zgłoszone przez PM i przypisane do testera
    const pmTaskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: pm.cookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Zadanie kierownika',
        assigneeId: tester.user.id,
        progress: 0,
        status: 'to_do',
      }),
    });
    expect([200, 201]).toContain(pmTaskRes.status);
    const pmTask = (await pmTaskRes.json()).task;

    // 1. Niezalogowany -> 401
    const unauthRes = await fetch(`${ctx.baseUrl}/api/tasks/${devTask.id}`, {
      method: 'DELETE',
    });
    expect(unauthRes.status).toBe(401);

    // 2. Wszystkie role nie-adminowe -> 403 z dokładnym komunikatem
    for (const actor of [pm, dev, tester, viewer]) {
      for (const targetTaskId of [devTask.id, pmTask.id]) {
        const res = await fetch(`${ctx.baseUrl}/api/tasks/${targetTaskId}`, {
          method: 'DELETE',
          headers: { Cookie: actor.cookie },
        });
        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.error).toBe(EXPECTED_FORBIDDEN_MSG);
      }
    }

    // Zadania nadal istnieją po odrzuconych próbach
    const stateMid = (
      await (await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })).json()
    ).state;
    expect(stateMid.tasks.some((t: any) => t.id === devTask.id)).toBe(true);
    expect(stateMid.tasks.some((t: any) => t.id === pmTask.id)).toBe(true);

    // 3. Nieistniejące zadanie (admin) -> 404
    const notFoundRes = await fetch(`${ctx.baseUrl}/api/tasks/non-existent-id`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(notFoundRes.status).toBe(404);

    // 4. Admin usuwa zadanie -> 200, trafia do kosza, przelicza postęp projektu i loguje security_log
    const adminDelRes = await fetch(`${ctx.baseUrl}/api/tasks/${devTask.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(adminDelRes.status).toBe(200);
    const adminDelBody = await adminDelRes.json();
    expect(adminDelBody.success).toBe(true);
    expect(typeof adminDelBody.trashId).toBe('string');

    const stateAfter = (
      await (await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })).json()
    ).state;
    expect(stateAfter.tasks.some((t: any) => t.id === devTask.id)).toBe(false);
    // Zostało tylko pmTask (0% postępu), więc postęp projektu spada z 25% do 0%
    expect(stateAfter.projects.find((p: any) => p.id === project.id).progress).toBe(0);

    const trashRes = await fetch(`${ctx.baseUrl}/api/trash`, {
      headers: { Cookie: adminCookie },
    });
    const trashJson = await trashRes.json();
    expect(trashJson.items.some((item: any) => item.id === adminDelBody.trashId)).toBe(true);

    const secEventsRes = await fetch(`${ctx.baseUrl}/api/security/events?type=task_deleted`, {
      headers: { Cookie: adminCookie },
    });
    expect(secEventsRes.status).toBe(200);
    const secEventsJson = await secEventsRes.json();
    expect(secEventsJson.events.length).toBeGreaterThanOrEqual(1);
    const logEntry = secEventsJson.events[0];
    expect(logEntry.userId).toBe(admin.id);
    expect(logEntry.details?.taskId).toBe(devTask.id);
    expect(logEntry.details?.taskKey).toBe(devTask.code);
    expect(logEntry.details?.title).toBe(devTask.title);
    expect(logEntry.details?.projectId).toBe(project.id);
    expect(logEntry.details?.projectKey).toBe('P118');
  });

  it('HTTP: admin usuwa zadanie blokujące i odblokowuje następnika (affectedTasks, events) oraz usuwa zadanie anulowane', async () => {
    const ctx = await startServer();
    contexts.push(ctx);
    const { user: admin, cookie: adminCookie } = await setupAdmin(ctx.baseUrl);
    const dev = await createApprovedUserAndLogin(ctx.baseUrl, adminCookie, {
      name: 'Deweloper Anulowane',
      email: 'dev-cancel@pracownia.pl',
      role: 'developer',
    });

    const today = getTodayIsoInTimezone('Europe/Warsaw');
    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt Zależności P118',
        key: 'DEP',
        ownerId: admin.id,
        memberIds: [admin.id, dev.user.id],
      }),
    });
    expect([200, 201]).toContain(projRes.status);
    const project = (await projRes.json()).project;

    const blockerRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Bloker do usunięcia',
        status: 'in_progress',
        startDate: today,
        dueDate: today,
        durationDays: 1,
      }),
    });
    const blocker = (await blockerRes.json()).task;

    const blockedRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Następnik zablokowany',
        status: 'blocked',
        blockingTaskIds: [blocker.id],
        startDate: today,
        dueDate: today,
        durationDays: 3,
      }),
    });
    const blocked = (await blockedRes.json()).task;

    // Usunięcie blokera przez admina odblokowuje następnika i zwraca affectedTasks + events
    const delBlockerRes = await fetch(`${ctx.baseUrl}/api/tasks/${blocker.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(delBlockerRes.status).toBe(200);
    const delBlockerBody = await delBlockerRes.json();
    expect(Array.isArray(delBlockerBody.affectedTasks)).toBe(true);
    const unlockedTask = delBlockerBody.affectedTasks.find((t: any) => t.id === blocked.id);
    expect(unlockedTask).toBeDefined();
    expect(unlockedTask.status).toBe('to_do');
    expect(delBlockerBody.events?.some((e: string) => e.includes('Odblokowano zadanie'))).toBe(true);

    // Zadanie anulowane: przypisany developer -> 403, admin -> 200
    const createForCancelRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Zadanie anulowane',
        assigneeId: dev.user.id,
      }),
    });
    expect([200, 201]).toContain(createForCancelRes.status);
    const createdForCancel = (await createForCancelRes.json()).task;

    const cancelTaskRes = await fetch(`${ctx.baseUrl}/api/tasks/${createdForCancel.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ expectedRevision: createdForCancel.revision }),
    });
    expect(cancelTaskRes.status).toBe(200);
    const cancelledTask = (await cancelTaskRes.json()).task;

    const devDelCancelRes = await fetch(`${ctx.baseUrl}/api/tasks/${cancelledTask.id}`, {
      method: 'DELETE',
      headers: { Cookie: dev.cookie },
    });
    expect(devDelCancelRes.status).toBe(403);
    expect((await devDelCancelRes.json()).error).toBe(EXPECTED_FORBIDDEN_MSG);

    const adminDelCancelRes = await fetch(`${ctx.baseUrl}/api/tasks/${cancelledTask.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(adminDelCancelRes.status).toBe(200);

    // Parent z podzadaniami: zachowanie moveTaskToTrash odłącza podzadania na poziom główny bez ich kasowania
    const parentRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Zadanie nadrzędne',
      }),
    });
    const parentTask = (await parentRes.json()).task;

    const childRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Podzadanie zachowane',
        parentId: parentTask.id,
      }),
    });
    const childTask = (await childRes.json()).task;

    const delParentRes = await fetch(`${ctx.baseUrl}/api/tasks/${parentTask.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(delParentRes.status).toBe(200);

    const stateEnd = (
      await (await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })).json()
    ).state;
    const remainingChild = stateEnd.tasks.find((t: any) => t.id === childTask.id);
    expect(remainingChild).toBeDefined();
    expect(remainingChild.parentId).toBeUndefined();
  });
});
