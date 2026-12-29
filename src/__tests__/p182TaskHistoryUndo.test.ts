import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import { createApp } from '../../server.js';
import {
  UNDOABLE_TASK_FIELDS,
  buildTaskChangeActivityText,
  computeUndoableTaskChanges,
  findUndoConflicts,
  formatUndoneMetaLabel,
  isUndoableActivityLog,
  validateActivityLogChangesAndUndone,
} from '../utils/taskHistoryUndo.js';
import { validateImportedState } from '../utils/stateImportValidation.js';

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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p182-test-'));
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

describe('P182 — narzędzia pomocnicze i walidacja historii zmian', () => {
  it('obejmuje dokładnie 12 cofalnych pól i ignoruje pola spoza zakresu', () => {
    expect(UNDOABLE_TASK_FIELDS).toEqual([
      'status',
      'progress',
      'priority',
      'title',
      'description',
      'startDate',
      'dueDate',
      'durationDays',
      'assigneeId',
      'type',
      'parentId',
      'blockingTaskIds',
    ]);

    const before = {
      id: 't1',
      title: 'Tytuł A',
      status: 'to_do',
      events: [],
      costIds: ['c1'],
      cancelReason: 'a',
      blockingTaskIds: ['b1', 'b2'],
    };
    const after = {
      id: 't1',
      title: 'Tytuł A',
      status: 'in_progress',
      events: [{ id: 'e1' }],
      costIds: ['c2'],
      cancelReason: 'b',
      blockingTaskIds: ['b2', 'b1'],
    };
    const changes = computeUndoableTaskChanges(before as any, after as any);
    expect(changes).toEqual([{ field: 'status', before: 'to_do', after: 'in_progress' }]);
  });

  it('wykrywa konflikty oraz normalizuje puste wartości opcjonalne', () => {
    const conflicts = findUndoConflicts(
      { assigneeId: undefined, description: '', priority: 'critical' },
      [
        { field: 'assigneeId', before: 'u1', after: null },
        { field: 'description', before: 'stary', after: null },
        { field: 'priority', before: 'normal', after: 'high' },
      ]
    );
    expect(conflicts.map((c) => c.field)).toEqual(['priority']);
    expect(conflicts[0].label).toBe('Priorytet');
  });

  it('zachowuje zgodność ze starszymi wpisami bez changes i odrzuca uszkodzone changes/undone', () => {
    expect(
      isUndoableActivityLog({
        id: 'legacy-1',
        taskId: 't1',
        userId: 'u1',
        action: 'Stary wpis',
        timestamp: '2026-01-01T10:00:00.000Z',
      })
    ).toBe(false);

    expect(
      validateActivityLogChangesAndUndone(
        { id: 'legacy-1', action: 'Stary wpis' },
        'activityLogs[0]'
      )
    ).toBeNull();

    expect(
      validateActivityLogChangesAndUndone(
        {
          id: 'new-1',
          changes: [{ field: 'status', before: 'to_do', after: 'in_progress' }],
          undone: { at: '2026-04-10T12:00:00.000Z', by: 'Jan Kowalski', byUserId: 'u1' },
        },
        'activityLogs[0]'
      )
    ).toBeNull();

    expect(
      validateActivityLogChangesAndUndone(
        { id: 'bad-1', changes: [{ field: 'events', before: null, after: null }] },
        'activityLogs[0]'
      )
    ).toContain('Nieprawidłowa nazwa pola');

    expect(
      validateActivityLogChangesAndUndone(
        {
          id: 'bad-2',
          changes: [
            { field: 'title', before: 'A', after: 'B' },
            { field: 'title', before: 'B', after: 'C' },
          ],
        },
        'activityLogs[0]'
      )
    ).toContain('Zduplikowane pole');

    expect(
      validateImportedState({
        activityLogs: [
          {
            id: 'legacy',
            action: 'Legacy log',
            timestamp: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'undoable',
            action: 'Nowy wpis',
            timestamp: '2026-04-10T10:00:00.000Z',
            changes: [{ field: 'priority', before: 'normal', after: 'high' }],
          },
        ],
      }).ok
    ).toBe(true);

    expect(
      validateImportedState({
        activityLogs: [
          {
            id: 'invalid',
            action: 'Zły wpis',
            timestamp: '2026-04-10T10:00:00.000Z',
            changes: [{ field: 'costIds', before: null, after: null }],
          },
        ],
      }).ok
    ).toBe(false);
  });

  it('zachowuje czytelne etykiety i kompatybilność tekstu historii dla statusu done i priorytetu', () => {
    const prio = buildTaskChangeActivityText({
      actorName: 'Anna',
      taskCode: 'PRJ-1',
      changes: [{ field: 'priority', before: 'normal', after: 'critical' }],
    });
    expect(prio.action).toContain('zmienił priorytet zadania');
    expect(prio.details).toContain('Krytyczny (P1)');

    const doneMulti = buildTaskChangeActivityText({
      actorName: 'Anna',
      taskCode: 'PRJ-1',
      changes: [
        { field: 'status', before: 'in_progress', after: 'done' },
        { field: 'progress', before: 50, after: 100 },
      ],
    });
    expect(doneMulti.action).toContain('"done"');

    expect(
      formatUndoneMetaLabel({ at: '2026-04-10T12:34:56.000Z', by: 'Anna Nowak' })
    ).toBe('Cofnięte przez Anna Nowak, 2026-04-10 12:34');
  });
});

describe('P182 — integracja HTTP cofania zmian zadania', () => {
  let srv: Awaited<ReturnType<typeof startTestServer>> | null = null;

  afterEach(async () => {
    if (srv) {
      await srv.close();
      srv = null;
    }
  });

  it('cofa każde z 12 pól, wykrywa konflikty, blokuje spoofing, sprawdza uprawnienia i płatności', async () => {
    srv = await startTestServer();

    // Admin setup
    const adminRes = await fetch(`${srv.baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin P182',
        email: 'admin.p182@example.pl',
        department: 'Architektura',
        password: 'StrongPassword-2026!',
      }),
    });
    expect(adminRes.status).toBe(200);
    const adminCookie = extractSessionCookie(adminRes);

    // Viewer user (no tasks.edit)
    const viewerRes = await fetch(`${srv.baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Viewer P182',
        email: 'viewer.p182@example.pl',
        department: 'Gość',
        password: 'StrongPassword-2026!',
        role: 'viewer',
      }),
    });
    expect(viewerRes.status).toBe(200);
    const viewerLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'viewer.p182@example.pl',
        password: 'StrongPassword-2026!',
      }),
    });
    const viewerCookie = extractSessionCookie(viewerLogin);

    // Member user (has tasks.edit, no finance.edit)
    const memberRes = await fetch(`${srv.baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Member P182',
        email: 'member.p182@example.pl',
        department: 'Architektura',
        password: 'StrongPassword-2026!',
        role: 'developer',
      }),
    });
    expect(memberRes.status).toBe(200);
    const { user: memberUser } = await memberRes.json();
    const memberLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'member.p182@example.pl',
        password: 'StrongPassword-2026!',
      }),
    });
    const memberCookie = extractSessionCookie(memberLogin);

    // Project with member assigned
    const projRes = await fetch(`${srv.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt P182',
        startDate: '2026-04-01',
        dueDate: '2026-07-31',
        durationDays: 121,
        memberIds: [memberUser.id],
      }),
    });
    expect(projRes.status).toBe(201);
    const { project } = await projRes.json();

    // Helper tasks: parent, blocker, target, other
    const createTask = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${srv!.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          projectId: project.id,
          type: 'projekt',
          priority: 'normal',
          status: 'to_do',
          progress: 0,
          startDate: '2026-04-10',
          dueDate: '2026-04-20',
          durationDays: 10,
          ...payload,
        }),
      });
      expect(res.status).toBe(201);
      return (await res.json()).task;
    };

    const parentTask = await createTask({ title: 'Zadanie nadrzędne P182' });
    const blockerTask = await createTask({ title: 'Zadanie blokujące P182' });
    const otherTask = await createTask({ title: 'Inne zadanie P182' });
    let task = await createTask({
      title: 'Zadanie testowe P182',
      description: 'Opis początkowy',
      assigneeId: memberUser.id,
    });

    const patchTask = async (
      targetId: string,
      rev: number,
      patch: Record<string, unknown>,
      cookie = adminCookie
    ) => {
      const res = await fetch(`${srv!.baseUrl}/api/tasks/${targetId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          'If-Match': String(rev),
        },
        body: JSON.stringify(patch),
      });
      const json = await res.json();
      return { status: res.status, json };
    };

    const undoLog = async (
      targetId: string,
      logId: string,
      rev: number,
      cookie = adminCookie
    ) => {
      const res = await fetch(`${srv!.baseUrl}/api/tasks/${targetId}/history/${logId}/undo`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          'If-Match': String(rev),
        },
        body: JSON.stringify({ expectedRevision: rev }),
      });
      const json = await res.json();
      return { status: res.status, json };
    };

    // 1. Spoofing via POST /api/activity is rejected with 400
    const spoofChangesRes = await fetch(`${srv.baseUrl}/api/activity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        taskId: task.id,
        action: 'Fake change',
        changes: [{ field: 'title', before: 'A', after: 'B' }],
      }),
    });
    expect(spoofChangesRes.status).toBe(400);

    const spoofUndoneRes = await fetch(`${srv.baseUrl}/api/activity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        taskId: task.id,
        action: 'Fake undone',
        undone: { at: '2026-04-10T10:00:00.000Z', by: 'Hacker' },
      }),
    });
    expect(spoofUndoneRes.status).toBe(400);

    // 2. Spoofing changes/undone in PATCH is ignored by server
    const spoofPatch = await patchTask(task.id, task.revision, {
      priority: 'high',
      changes: [{ field: 'title', before: 'X', after: 'Y' }],
      undone: { at: '2026-04-10T10:00:00.000Z', by: 'Hacker' },
    });
    expect(spoofPatch.status).toBe(200);
    expect(spoofPatch.json.activityLog.changes).toEqual([
      { field: 'priority', before: 'normal', after: 'high' },
    ]);
    expect(spoofPatch.json.activityLog.undone).toBeUndefined();
    task = spoofPatch.json.task;

    // Cross-task IDOR returns 404
    const idorUndo = await undoLog(otherTask.id, spoofPatch.json.activityLog.id, otherTask.revision);
    expect(idorUndo.status).toBe(404);

    // Viewer gets 403
    const viewerUndo = await undoLog(task.id, spoofPatch.json.activityLog.id, task.revision, viewerCookie);
    expect(viewerUndo.status).toBe(403);

    // Stale revision returns 409
    const staleUndo = await undoLog(task.id, spoofPatch.json.activityLog.id, 999);
    expect(staleUndo.status).toBe(409);

    // Undo priority succeeds & marks entry undone without creating new undoable entry
    const stateBeforeJson = await (await fetch(`${srv.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })).json();
    const stateBeforeUndo = stateBeforeJson.state ?? stateBeforeJson;
    const taskLogsCountBefore = stateBeforeUndo.activityLogs.filter((l: any) => l.taskId === task.id).length;

    const prioUndo = await undoLog(task.id, spoofPatch.json.activityLog.id, task.revision);
    expect(prioUndo.status).toBe(200);
    expect(prioUndo.json.task.priority).toBe('normal');
    expect(prioUndo.json.activityLog.undone).toBeTruthy();
    expect(prioUndo.json.activityLog.undone.by).toBe('Admin P182');
    task = prioUndo.json.task;

    const stateAfterJson = await (await fetch(`${srv.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })).json();
    const stateAfterUndo = stateAfterJson.state ?? stateAfterJson;
    const taskLogsCountAfter = stateAfterUndo.activityLogs.filter((l: any) => l.taskId === task.id).length;
    expect(taskLogsCountAfter).toBe(taskLogsCountBefore);

    // Double undo rejected with 409
    const doubleUndo = await undoLog(task.id, spoofPatch.json.activityLog.id, task.revision);
    expect(doubleUndo.status).toBe(409);

    // 3. Single-field undo verification for every remaining undoable field
    const fieldCases: Array<{
      name: string;
      patch: Record<string, unknown>;
      assertChanged: (t: any) => void;
      assertRestored: (t: any) => void;
    }> = [
      {
        name: 'status',
        patch: { status: 'in_progress' },
        assertChanged: (t) => expect(t.status).toBe('in_progress'),
        assertRestored: (t) => expect(t.status).toBe('to_do'),
      },
      {
        name: 'progress',
        patch: { progress: 45 },
        assertChanged: (t) => expect(t.progress).toBe(45),
        assertRestored: (t) => expect(t.progress).toBe(0),
      },
      {
        name: 'title',
        patch: { title: 'Nowy tytuł zadania P182' },
        assertChanged: (t) => expect(t.title).toBe('Nowy tytuł zadania P182'),
        assertRestored: (t) => expect(t.title).toBe('Zadanie testowe P182'),
      },
      {
        name: 'description',
        patch: { description: 'Zmieniony opis szczegółowy' },
        assertChanged: (t) => expect(t.description).toBe('Zmieniony opis szczegółowy'),
        assertRestored: (t) => expect(t.description).toBe('Opis początkowy'),
      },
      {
        name: 'startDate',
        patch: { startDate: '2026-04-12', durationDays: 8 },
        assertChanged: (t) => expect(t.startDate).toBe('2026-04-12'),
        assertRestored: (t) => expect(t.startDate).toBe('2026-04-10'),
      },
      {
        name: 'dueDate',
        patch: { dueDate: '2026-04-28', durationDays: 18 },
        assertChanged: (t) => expect(t.dueDate).toBe('2026-04-28'),
        assertRestored: (t) => expect(t.dueDate).toBe('2026-04-20'),
      },
      {
        name: 'durationDays',
        patch: { dueDate: '2026-04-24', durationDays: 14 },
        assertChanged: (t) => {
          expect(t.durationDays).toBe(14);
          expect(t.dueDate).toBe('2026-04-24');
        },
        assertRestored: (t) => {
          expect(t.durationDays).toBe(10);
          expect(t.dueDate).toBe('2026-04-20');
        },
      },
      {
        name: 'assigneeId',
        patch: { assigneeId: null },
        assertChanged: (t) => expect(t.assigneeId ?? null).toBeNull(),
        assertRestored: (t) => expect(t.assigneeId).toBe(memberUser.id),
      },
      {
        name: 'type',
        patch: { type: 'uzgodnienia' },
        assertChanged: (t) => expect(t.type).toBe('uzgodnienia'),
        assertRestored: (t) => expect(t.type).toBe('projekt'),
      },
      {
        name: 'parentId',
        patch: { parentId: parentTask.id },
        assertChanged: (t) => expect(t.parentId).toBe(parentTask.id),
        assertRestored: (t) => expect(t.parentId ?? null).toBeNull(),
      },
      {
        name: 'blockingTaskIds',
        patch: { blockingTaskIds: [blockerTask.id] },
        assertChanged: (t) => expect(t.blockingTaskIds).toEqual([blockerTask.id]),
        assertRestored: (t) => expect(t.blockingTaskIds).toEqual([]),
      },
    ];

    for (const fc of fieldCases) {
      const patched = await patchTask(task.id, task.revision, fc.patch);
      expect(patched.status, `PATCH failed for ${fc.name}`).toBe(200);
      fc.assertChanged(patched.json.task);
      const logId = patched.json.activityLog?.id;
      expect(logId, `Missing activityLog for ${fc.name}`).toBeTruthy();
      task = patched.json.task;

      const undone = await undoLog(task.id, logId, task.revision);
      expect(undone.status, `Undo failed for ${fc.name}: ${JSON.stringify(undone.json)}`).toBe(200);
      fc.assertRestored(undone.json.task);
      task = undone.json.task;
    }

    // 4. Multi-field edit creates ONE entry (no duplicates) & conflict blocks undo
    const multiPatch = await patchTask(task.id, task.revision, {
      title: 'Tytuł wielopolowy',
      priority: 'critical',
      description: 'Opis wielopolowy',
    });
    expect(multiPatch.status).toBe(200);
    const multiLog = multiPatch.json.activityLog;
    expect(multiLog.changes.map((c: any) => c.field).sort()).toEqual([
      'description',
      'priority',
      'title',
    ]);
    task = multiPatch.json.task;

    // Modify priority later -> undoing multiLog must fail with 409 naming Priorytet
    const laterPatch = await patchTask(task.id, task.revision, { priority: 'low' });
    expect(laterPatch.status).toBe(200);
    task = laterPatch.json.task;

    const conflictUndo = await undoLog(task.id, multiLog.id, task.revision);
    expect(conflictUndo.status).toBe(409);
    expect(conflictUndo.json.error).toContain('Priorytet');
    expect(conflictUndo.json.conflicts.map((c: any) => c.field)).toEqual(['priority']);

    // Verify task was NOT partially reverted
    const stateCheckJson = await (await fetch(`${srv.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })).json();
    const stateCheck = stateCheckJson.state ?? stateCheckJson;
    const persistedTask = stateCheck.tasks.find((t: any) => t.id === task.id);
    expect(persistedTask.title).toBe('Tytuł wielopolowy');
    expect(persistedTask.priority).toBe('low');

    // 5. Legacy entry without changes returns 400
    const legacyRes = await fetch(`${srv.baseUrl}/api/activity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        taskId: task.id,
        action: 'Ręczny stary wpis',
      }),
    });
    expect(legacyRes.status).toBe(201);
    const { log: legacyLog } = await legacyRes.json();
    const legacyUndo = await undoLog(task.id, legacyLog.id, task.revision);
    expect(legacyUndo.status).toBe(400);

    // 6. Payment-linked task requires finance.edit permission to undo
    const projStateRes = await fetch(`${srv.baseUrl}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        paymentTranches: [
          {
            id: 'tr-1',
            title: 'Transza 1',
            amountNet: 10000,
            amountGross: 12300,
            dueDate: '2026-05-01',
            isPaid: false,
            scheduledTaskId: task.id,
          },
        ],
      }),
    });
    expect(projStateRes.status).toBe(200);
    const refreshedStateJson = await (
      await fetch(`${srv.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })
    ).json();
    const refreshedState = refreshedStateJson.state ?? refreshedStateJson;
    task = refreshedState.tasks.find((t: any) => t.id === task.id);

    const payChange = await patchTask(task.id, task.revision, { title: 'Zadanie płatnościowe' });
    expect(payChange.status).toBe(200);
    task = payChange.json.task;

    // Member has tasks.edit on the project, NOT finance.edit -> 403
    const memberUndoDenied = await undoLog(task.id, payChange.json.activityLog.id, task.revision, memberCookie);
    expect(memberUndoDenied.status).toBe(403);

    // Admin has finance.edit -> 200
    const adminUndoOk = await undoLog(task.id, payChange.json.activityLog.id, task.revision, adminCookie);
    expect(adminUndoOk.status).toBe(200);
    expect(adminUndoOk.json.task.title).toBe('Tytuł wielopolowy');
    task = adminUndoOk.json.task;

    // 7. Dependency / parent recalculation after undo
    const childTask = await createTask({
      title: 'Podzadanie P182',
      parentId: parentTask.id,
      progress: 0,
      status: 'to_do',
    });
    const finishChild = await patchTask(childTask.id, childTask.revision, {
      progress: 100,
      status: 'done',
    });
    expect(finishChild.status).toBe(200);
    const parentAfterFinish = finishChild.json.affectedTasks?.find((t: any) => t.id === parentTask.id);
    expect(parentAfterFinish?.progress).toBe(100);

    const undoChild = await undoLog(childTask.id, finishChild.json.activityLog.id, finishChild.json.task.revision);
    expect(undoChild.status).toBe(200);
    expect(undoChild.json.task.status).toBe('to_do');
    expect(undoChild.json.task.progress).toBe(0);
    const parentAfterUndo = undoChild.json.affectedTasks?.find((t: any) => t.id === parentTask.id);
    expect(parentAfterUndo?.progress).toBe(0);
  });
});
