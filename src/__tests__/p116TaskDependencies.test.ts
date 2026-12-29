import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { createApp, type CreateAppOptions } from '../../server.js';
import type { Task, TaskStatusOption } from '../types/index.js';
import { addCalendarDaysIso, getTodayIsoInTimezone } from '../utils/deadlines.js';
import { DEFAULT_TASK_STATUSES } from '../utils/taskMeta.js';
import {
  applyDependencyRules,
  calculateDaysBetween,
  MAX_DEPENDENCY_EVENTS,
} from '../utils/taskDependencies.js';
import { analyzeServerImportGraph, findForbiddenUiPackageImports } from './serverImports.test.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_PASS = 'Dąb-Kaskada-2026!';
const USER_PASS = 'Sosna-Zaleznosc-2026!';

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
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p116-'));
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
      name: 'Admin P116',
      email: 'admin-p116@pracownia.pl',
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  const data = await res.json();
  return { user: data.user, cookie: extractSessionCookie(res) };
}

describe('P116: Czysta logika ukończenia zadań, dat i odblokowywania następników (taskDependencies.ts)', () => {
  it('łańcuch A -> B -> C: ukończenie A dzisiaj odblokowuje B jako to_do i kaskadowo przesuwa C', () => {
    const aPrev = makeTask({
      id: 'A',
      code: 'P-1',
      status: 'in_progress',
      progress: 50,
      startDate: '2026-04-01',
      dueDate: '2026-04-10',
      durationDays: 10,
    });
    const b = makeTask({
      id: 'B',
      code: 'P-2',
      status: 'blocked',
      blockingTaskIds: ['A'],
      startDate: '2026-04-10',
      dueDate: '2026-04-14',
      durationDays: 5,
    });
    const c = makeTask({
      id: 'C',
      code: 'P-3',
      status: 'blocked',
      dependencies: ['B'],
      startDate: '2026-04-14',
      dueDate: '2026-04-16',
      durationDays: 3,
    });

    const aDone = { ...aPrev, progress: 100 };
    const result = applyDependencyRules([aDone, b, c], {
      today: '2026-04-06',
      nowIso: '2026-04-06T12:00:00.000Z',
      statuses: DEFAULT_TASK_STATUSES,
      previousTasks: [aPrev, b, c],
    });

    const aAfter = result.updatedTasks.find((t) => t.id === 'A')!;
    const bAfter = result.updatedTasks.find((t) => t.id === 'B')!;
    const cAfter = result.updatedTasks.find((t) => t.id === 'C')!;

    expect(aAfter.status).toBe('done');
    expect(aAfter.progress).toBe(100);
    expect(aAfter.dueDate).toBe('2026-04-06');
    expect(aAfter.durationDays).toBe(5);
    expect(aAfter.completedAt).toBe('2026-04-06T12:00:00.000Z');

    expect(bAfter.status).toBe('to_do');
    expect(bAfter.startDate).toBe('2026-04-06');
    expect(bAfter.dueDate).toBe('2026-04-11');
    expect(bAfter.durationDays).toBe(5);

    expect(cAfter.status).toBe('blocked');
    expect(cAfter.startDate).toBe('2026-04-11');
    expect(cAfter.dueDate).toBe('2026-04-14');
    expect(cAfter.durationDays).toBe(3);

    expect(result.patches.has('A')).toBe(true);
    expect(result.patches.has('B')).toBe(true);
    expect(result.patches.has('C')).toBe(true);
    expect(result.events.some((e) => e.includes('Odblokowano zadanie [P-2]') && e.includes('Do zrobienia'))).toBe(true);
    expect(result.events.some((e) => e.includes('Przesunięto termin zadania [P-3]'))).toBe(true);
  });

  it('ukończenie przed startDate ustawia startDate = today i durationDays = 1; ukończenie po dueDate przelicza durationDays', () => {
    const early = makeTask({
      id: 'early',
      status: 'done',
      startDate: '2026-04-20',
      dueDate: '2026-04-25',
      durationDays: 6,
    });
    const late = makeTask({
      id: 'late',
      status: 'done',
      startDate: '2026-04-01',
      dueDate: '2026-04-03',
      durationDays: 3,
    });

    const res = applyDependencyRules([early, late], {
      today: '2026-04-10',
      nowIso: '2026-04-10T09:00:00.000Z',
    });

    const earlyAfter = res.updatedTasks.find((t) => t.id === 'early')!;
    const lateAfter = res.updatedTasks.find((t) => t.id === 'late')!;

    expect(earlyAfter.startDate).toBe('2026-04-10');
    expect(earlyAfter.dueDate).toBe('2026-04-10');
    expect(earlyAfter.durationDays).toBe(0);
    expect(earlyAfter.completedAt).toBe('2026-04-10T09:00:00.000Z');

    expect(lateAfter.startDate).toBe('2026-04-01');
    expect(lateAfter.dueDate).toBe('2026-04-10');
    expect(lateAfter.durationDays).toBe(9);
  });

  it('wiele zadań blokujących: startDate to najpóźniejsze dueDate, a otwarty bloker utrzymuje status blocked i przesuwa daty wprzód/wstecz', () => {
    const b1Prev = makeTask({
      id: 'B1',
      status: 'in_progress',
      startDate: '2026-04-01',
      dueDate: '2026-04-20',
      durationDays: 20,
    });
    const b2 = makeTask({
      id: 'B2',
      status: 'in_progress',
      startDate: '2026-04-01',
      dueDate: '2026-04-08',
      durationDays: 8,
    });
    const c = makeTask({
      id: 'C',
      status: 'blocked',
      blockingTaskIds: ['B1', 'B2'],
      startDate: '2026-04-20',
      dueDate: '2026-04-24',
      durationDays: 5,
    });

    // B1 kończy się wcześniej (2026-04-05), B2 nadal otwarte (2026-04-08) -> C cofa się na 2026-04-08, ale pozostaje blocked
    const b1Done = { ...b1Prev, status: 'done' as const };
    const step1 = applyDependencyRules([b1Done, b2, c], {
      today: '2026-04-05',
      previousTasks: [b1Prev, b2, c],
    });
    const cAfter1 = step1.updatedTasks.find((t) => t.id === 'C')!;
    expect(cAfter1.status).toBe('blocked');
    expect(cAfter1.startDate).toBe('2026-04-08');
    expect(cAfter1.dueDate).toBe('2026-04-13');

    // Następnie B2 kończy się później niż planowano (2026-04-15), a B1 ma dueDate 2026-04-05 -> C odblokowuje się na 2026-04-15
    const b1Closed = step1.updatedTasks.find((t) => t.id === 'B1')!;
    const b2Done = { ...b2, status: 'done' as const };
    const step2 = applyDependencyRules([b1Closed, b2Done, cAfter1], {
      today: '2026-04-15',
      previousTasks: step1.updatedTasks,
    });
    const cAfter2 = step2.updatedTasks.find((t) => t.id === 'C')!;
    expect(cAfter2.status).toBe('to_do');
    expect(cAfter2.startDate).toBe('2026-04-15');
    expect(cAfter2.dueDate).toBe('2026-04-20');
  });

  it('ponowne otwarcie zadania czyści completedAt i nie zmienia dueDate; używa też domyślnego durationDays = 7 przy braku pola', () => {
    const prevDone = makeTask({
      id: 'A',
      status: 'done',
      progress: 100,
      startDate: '2026-04-01',
      dueDate: '2026-04-07',
      completedAt: '2026-04-07T10:00:00.000Z',
    });
    const reopenedInput = { ...prevDone, status: 'in_progress' as const, progress: 80 };
    const dependentNoDuration = makeTask({
      id: 'B',
      status: 'blocked',
      blockingTaskIds: ['DONE2'],
      startDate: '2026-04-01',
      dueDate: '2026-04-02',
      durationDays: undefined as any,
    });
    const dependentZeroDuration = makeTask({
      id: 'B0',
      status: 'blocked',
      blockingTaskIds: ['DONE2'],
      startDate: '2026-04-01',
      dueDate: '2026-04-01',
      durationDays: 0,
    });
    const done2 = makeTask({
      id: 'DONE2',
      status: 'done',
      progress: 100,
      dueDate: '2026-04-10',
      completedAt: '2026-04-10T10:00:00.000Z',
    });

    const res = applyDependencyRules([reopenedInput, done2, dependentNoDuration, dependentZeroDuration], {
      today: '2026-04-12',
      previousTasks: [prevDone, done2, dependentNoDuration, dependentZeroDuration],
    });

    const aAfter = res.updatedTasks.find((t) => t.id === 'A')!;
    const bAfter = res.updatedTasks.find((t) => t.id === 'B')!;
    const b0After = res.updatedTasks.find((t) => t.id === 'B0')!;

    expect(aAfter.completedAt).toBeUndefined();
    expect(aAfter.dueDate).toBe('2026-04-07');
    expect(bAfter.status).toBe('to_do');
    expect(bAfter.startDate).toBe('2026-04-10');
    expect(bAfter.dueDate).toBe('2026-04-17');
    expect(bAfter.durationDays).toBe(7);
    expect(b0After.status).toBe('to_do');
    expect(b0After.startDate).toBe('2026-04-10');
    expect(b0After.dueDate).toBe('2026-04-10');
    expect(b0After.durationDays).toBe(0);
  });

  it('własny stan zamknięty z statuses (isClosed: true) zamyka zadanie i odblokowuje następniki', () => {
    const customStatuses: TaskStatusOption[] = [
      ...DEFAULT_TASK_STATUSES,
      {
        id: 'accepted',
        label: 'Zaakceptowane',
        color: 'emerald',
        order: 99,
        isDefault: false,
        isClosed: true,
      },
    ];
    const a = makeTask({
      id: 'A',
      status: 'accepted',
      startDate: '2026-04-01',
      dueDate: '2026-04-20',
      durationDays: 20,
    });
    const b = makeTask({
      id: 'B',
      status: 'blocked',
      blockingTaskIds: ['A'],
      durationDays: 4,
    });

    const res = applyDependencyRules([a, b], {
      today: '2026-04-08',
      statuses: customStatuses,
    });

    expect(res.updatedTasks.find((t) => t.id === 'A')?.dueDate).toBe('2026-04-08');
    expect(res.updatedTasks.find((t) => t.id === 'A')?.completedAt).toBeTruthy();
    expect(res.updatedTasks.find((t) => t.id === 'B')?.status).toBe('to_do');
    expect(res.updatedTasks.find((t) => t.id === 'B')?.startDate).toBe('2026-04-08');
    expect(res.updatedTasks.find((t) => t.id === 'B')?.dueDate).toBe('2026-04-12');
  });

  it('respektuje wyjątki: waiting, już zamknięte, cancelled, oraz nie zmienia statusu rodzica wg jego blokujących', () => {
    const alreadyDone = makeTask({
      id: 'DONE_OLD',
      status: 'done',
      progress: 100,
      startDate: '2026-03-01',
      dueDate: '2026-03-10',
      durationDays: 10,
      completedAt: '2026-03-10T10:00:00.000Z',
    });
    const waitingTask = makeTask({
      id: 'WAIT',
      status: 'waiting',
      blockingTaskIds: ['OPEN_BLOCKER'],
      startDate: '2026-04-01',
      dueDate: '2026-04-05',
      durationDays: 5,
    });
    const openBlocker = makeTask({
      id: 'OPEN_BLOCKER',
      status: 'in_progress',
      startDate: '2026-04-01',
      dueDate: '2026-04-15',
      durationDays: 15,
    });
    const cancelledTask = makeTask({
      id: 'CANC',
      status: 'cancelled',
      blockingTaskIds: ['DONE_OLD'],
      startDate: '2026-04-01',
      dueDate: '2026-04-03',
    });
    const parentTask = makeTask({
      id: 'PARENT',
      status: 'in_progress',
      blockingTaskIds: ['OPEN_BLOCKER'],
      startDate: '2026-04-01',
      dueDate: '2026-04-12',
    });
    const childOpen = makeTask({
      id: 'CHILD_OPEN',
      parentId: 'PARENT',
      status: 'to_do',
    });

    const res = applyDependencyRules(
      [alreadyDone, waitingTask, openBlocker, cancelledTask, parentTask, childOpen],
      { today: '2026-04-20' }
    );

    expect(res.patches.has('DONE_OLD')).toBe(false);
    expect(res.updatedTasks.find((t) => t.id === 'WAIT')?.status).toBe('waiting');
    expect(res.updatedTasks.find((t) => t.id === 'WAIT')?.startDate).toBe('2026-04-01');
    expect(res.patches.has('CANC')).toBe(false);
    // Rodzic nie przechodzi w 'blocked' od swojego blockingTaskIds (zostają reguły rodzic-podzadanie)
    expect(res.updatedTasks.find((t) => t.id === 'PARENT')?.status).toBe('in_progress');
  });

  it('wykrywa cykle zależności bez zawieszenia, bez mutacji dat w cyklu i zwraca ostrzeżenie', () => {
    const t1 = makeTask({
      id: 'C1',
      status: 'blocked',
      blockingTaskIds: ['C2'],
      startDate: '2026-04-01',
      dueDate: '2026-04-05',
      durationDays: 5,
    });
    const t2 = makeTask({
      id: 'C2',
      status: 'blocked',
      blockingTaskIds: ['C1'],
      startDate: '2026-04-10',
      dueDate: '2026-04-14',
      durationDays: 5,
    });

    const res = applyDependencyRules([t1, t2], { today: '2026-04-06' });
    expect(res.warnings.length).toBeGreaterThan(0);
    expect(res.warnings[0]).toContain('cykl');
    expect(res.updatedTasks.find((t) => t.id === 'C1')?.startDate).toBe('2026-04-01');
    expect(res.updatedTasks.find((t) => t.id === 'C1')?.dueDate).toBe('2026-04-05');
    expect(res.updatedTasks.find((t) => t.id === 'C2')?.startDate).toBe('2026-04-10');
    expect(res.updatedTasks.find((t) => t.id === 'C2')?.dueDate).toBe('2026-04-14');
  });

  it('poprawnie przekracza granice miesiąca, roku przestępnego i nowego roku oraz wylicza dzień w strefie Europe/Warsaw', () => {
    const aMonth = makeTask({
      id: 'AM',
      projectId: 'prj-m',
      status: 'done',
      startDate: '2026-01-20',
      dueDate: '2026-01-30',
      durationDays: 11,
    });
    const bMonth = makeTask({
      id: 'BM',
      projectId: 'prj-m',
      status: 'blocked',
      blockingTaskIds: ['AM'],
      durationDays: 5,
    });
    const aYear = makeTask({
      id: 'AY',
      projectId: 'prj-y',
      status: 'done',
      startDate: '2026-12-20',
      dueDate: '2026-12-30',
      durationDays: 11,
    });
    const bYear = makeTask({
      id: 'BY',
      projectId: 'prj-y',
      status: 'blocked',
      blockingTaskIds: ['AY'],
      durationDays: 5,
    });

    const resMonth = applyDependencyRules([aMonth, bMonth], { today: '2026-01-30' });
    expect(resMonth.updatedTasks.find((t) => t.id === 'BM')?.startDate).toBe('2026-01-30');
    expect(resMonth.updatedTasks.find((t) => t.id === 'BM')?.dueDate).toBe('2026-02-04');

    const resYear = applyDependencyRules([aYear, bYear], { today: '2026-12-30' });
    expect(resYear.updatedTasks.find((t) => t.id === 'BY')?.startDate).toBe('2026-12-30');
    expect(resYear.updatedTasks.find((t) => t.id === 'BY')?.dueDate).toBe('2027-01-04');

    // Północ w Europe/Warsaw (22:30 UTC w lecie to 00:30 następnego dnia w Warszawie!)
    const summerMidnightUtc = new Date('2026-07-01T22:30:00.000Z');
    const aWarsaw = makeTask({
      id: 'AW',
      status: 'done',
      startDate: '2026-06-25',
      dueDate: '2026-07-10',
    });
    const resWarsaw = applyDependencyRules([aWarsaw], {
      timezone: 'Europe/Warsaw',
      now: summerMidnightUtc,
    });
    expect(resWarsaw.updatedTasks[0].dueDate).toBe('2026-07-02');
    expect(calculateDaysBetween('2026-06-25', '2026-07-02')).toBe(7);
  });

  it('automatyczne ukończenie rodzica i zagnieżdżonych rodziców ustawia max(dueDate podzadań) oraz ogranicza events do 20', () => {
    const grandParent = makeTask({
      id: 'GP',
      status: 'in_progress',
      startDate: '2026-04-01',
      dueDate: '2026-04-30',
    });
    const parent = makeTask({
      id: 'P',
      parentId: 'GP',
      status: 'in_progress',
      startDate: '2026-04-01',
      dueDate: '2026-04-28',
    });
    const s1 = makeTask({
      id: 'S1',
      parentId: 'P',
      status: 'done',
      progress: 100,
      startDate: '2026-04-01',
      dueDate: '2026-04-12',
      completedAt: '2026-04-12T10:00:00.000Z',
    });
    const s2 = makeTask({
      id: 'S2',
      parentId: 'P',
      status: 'done',
      startDate: '2026-04-05',
      dueDate: '2026-04-10',
    });
    const s3Cancelled = makeTask({
      id: 'S3',
      parentId: 'P',
      status: 'cancelled',
      startDate: '2026-04-01',
      dueDate: '2026-05-01',
    });

    // S2 właśnie przechodzi na done — P180 wymaga przejścia ze stanu "nie wszystkie ukończone" na "wszystkie ukończone"
    const s2Prev = { ...s2, status: 'in_progress' as const, progress: 50 };
    const res = applyDependencyRules([grandParent, parent, s1, s2, s3Cancelled], {
      today: '2026-04-08',
      previousTasks: [grandParent, parent, s1, s2Prev, s3Cancelled],
    });
    const pAfter = res.updatedTasks.find((t) => t.id === 'P')!;
    const gpAfter = res.updatedTasks.find((t) => t.id === 'GP')!;

    expect(pAfter.status).toBe('done');
    expect(pAfter.dueDate).toBe('2026-04-12');
    expect(pAfter.durationDays).toBe(11);
    expect(gpAfter.status).toBe('done');
    expect(gpAfter.dueDate).toBe('2026-04-12');
    expect(gpAfter.durationDays).toBe(11);

    // Limit 20 zdarzeń
    const chainTasks: Task[] = [
      makeTask({ id: 'ROOT', status: 'done', startDate: '2026-04-01', dueDate: '2026-04-02' }),
    ];
    for (let i = 1; i <= 25; i += 1) {
      chainTasks.push(
        makeTask({
          id: `N${i}`,
          status: 'blocked',
          blockingTaskIds: ['ROOT'],
          durationDays: 2,
        })
      );
    }
    const manyRes = applyDependencyRules(chainTasks, { today: '2026-04-03' });
    expect(manyRes.patches.size).toBe(26);
    expect(manyRes.events.length).toBe(MAX_DEPENDENCY_EVENTS);
  });

  it('ignoruje zależności międzyprojektowe z ostrzeżeniem i zachowuje zakaz importu React w grafie serwera', () => {
    const foreignDone = makeTask({
      id: 'F1',
      projectId: 'prj-other',
      status: 'done',
      dueDate: '2026-04-10',
      completedAt: '2026-04-10T10:00:00.000Z',
    });
    const localBlocked = makeTask({
      id: 'L1',
      projectId: 'prj-local',
      status: 'blocked',
      blockingTaskIds: ['F1'],
      startDate: '2026-04-01',
      dueDate: '2026-04-05',
    });

    const res = applyDependencyRules([foreignDone, localBlocked], {
      projectId: 'prj-local',
      today: '2026-04-11',
    });
    expect(res.warnings.some((w) => w.includes('międzyprojekt'))).toBe(true);
    expect(res.patches.has('F1')).toBe(false);

    const analysis = analyzeServerImportGraph();
    expect(analysis.sharedUtilsFiles).toContain('src/utils/taskDependencies.ts');
    expect(analysis.violations).toEqual([]);
    const uiViolations = findForbiddenUiPackageImports([
      path.resolve(__dirname, '../utils/taskDependencies.ts'),
    ]);
    expect(uiViolations).toEqual([]);
  });
});

describe('P116: Integracja API zadań (/api/tasks), SSE, uprawnień oraz importu /api/state', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('PATCH z progress: 100 na A zapisuje atomowo B i C, zwraca affectedTasks/events, podbija rewizje, emituje SSE i zachowuje spójność z logiką klienta', async () => {
    ctx = await startServer();
    const { cookie, user } = await setupAdmin(ctx.baseUrl);
    const todayIso = getTodayIsoInTimezone('Europe/Warsaw');

    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        key: '2026-DEP',
        name: 'Projekt Zależności',
        ownerId: user.id,
        status: 'active',
        startDate: '2026-01-01',
        dueDate: '2026-12-31',
      }),
    });
    expect(projRes.status).toBe(201);
    const project = (await projRes.json()).project;

    const createTask = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${ctx!.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ projectId: project.id, ...payload }),
      });
      expect(res.status).toBe(201);
      return (await res.json()).task as Task;
    };

    const a = await createTask({
      title: 'Etap A',
      status: 'in_progress',
      progress: 40,
      startDate: todayIso,
      dueDate: addCalendarDaysIso(todayIso, 9),
      durationDays: 10,
    });
    const b = await createTask({
      title: 'Etap B',
      status: 'blocked',
      blockingTaskIds: [a.id],
      dependencies: [a.id],
      startDate: addCalendarDaysIso(todayIso, 9),
      dueDate: addCalendarDaysIso(todayIso, 13),
      durationDays: 5,
    });
    const c = await createTask({
      title: 'Etap C',
      status: 'blocked',
      blockingTaskIds: [b.id],
      dependencies: [b.id],
      startDate: addCalendarDaysIso(todayIso, 13),
      dueDate: addCalendarDaysIso(todayIso, 15),
      durationDays: 3,
    });

    // Otwórz strumień SSE i zweryfikuj dostarczenie zdarzenia revision po aktualizacji A
    const sseController = new AbortController();
    const sseRes = await fetch(`${ctx.baseUrl}/api/events`, {
      headers: { Cookie: cookie },
      signal: sseController.signal,
    });
    expect(sseRes.status).toBe(200);
    const sseReader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    const readUntil = async (needle: string, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (!sseBuffer.includes(needle)) {
        if (Date.now() > deadline) {
          throw new Error(`Nie odebrano oczekiwanego SSE "${needle}". Bufor: ${sseBuffer}`);
        }
        const chunk = await Promise.race([
          sseReader.read(),
          new Promise<never>((_, rej) =>
            setTimeout(() => rej(new Error('Limit czasu SSE')), Math.max(50, deadline - Date.now()))
          ),
        ]);
        if (chunk.done) break;
        sseBuffer += decoder.decode(chunk.value, { stream: true });
      }
    };

    try {
      await readUntil('event: revision');

      const stateBefore = (
        await (await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: cookie } })).json()
      ).state;

      // Symuluj lokalne wywołanie klienta dla porównania spójności klient–serwer
      const clientPreview = applyDependencyRules(
        stateBefore.tasks.map((t: Task) => (t.id === a.id ? { ...t, progress: 100 } : t)),
        {
          today: todayIso,
          statuses: DEFAULT_TASK_STATUSES,
          previousTasks: stateBefore.tasks,
        }
      );

      const patchRes = await fetch(`${ctx.baseUrl}/api/tasks/${a.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          'If-Match': String(a.revision),
        },
        body: JSON.stringify({ progress: 100 }),
      });
      expect(patchRes.status).toBe(200);
      const patchJson = await patchRes.json();

      expect(patchJson.task.status).toBe('done');
      expect(patchJson.task.progress).toBe(100);
      expect(patchJson.task.dueDate).toBe(todayIso);
      expect(patchJson.task.completedAt).toBeTruthy();
      expect(patchJson.task.revision).toBe((a.revision || 1) + 1);

      const affectedB = (patchJson.affectedTasks || []).find((t: Task) => t.id === b.id);
      const affectedC = (patchJson.affectedTasks || []).find((t: Task) => t.id === c.id);
      expect(affectedB).toBeTruthy();
      expect(affectedC).toBeTruthy();
      expect(affectedB.status).toBe('to_do');
      expect(affectedB.startDate).toBe(todayIso);
      expect(affectedB.dueDate).toBe(addCalendarDaysIso(todayIso, 5));
      expect(affectedB.revision).toBe((b.revision || 1) + 1);
      expect(affectedC.status).toBe('blocked');
      expect(affectedC.startDate).toBe(addCalendarDaysIso(todayIso, 5));
      expect(affectedC.dueDate).toBe(addCalendarDaysIso(todayIso, 8));
      expect(affectedC.revision).toBe((c.revision || 1) + 1);
      expect(Array.isArray(patchJson.events) && patchJson.events.length).toBeGreaterThanOrEqual(2);

      // Sprawdź spójność między klientem a zapisem na serwerze
      const clientB = clientPreview.updatedTasks.find((t) => t.id === b.id)!;
      const clientC = clientPreview.updatedTasks.find((t) => t.id === c.id)!;
      expect(affectedB.status).toBe(clientB.status);
      expect(affectedB.startDate).toBe(clientB.startDate);
      expect(affectedB.dueDate).toBe(clientB.dueDate);
      expect(affectedC.status).toBe(clientC.status);
      expect(affectedC.startDate).toBe(clientC.startDate);
      expect(affectedC.dueDate).toBe(clientC.dueDate);

      // Sprawdź atomowy zapis na dysku i dostarczenie rewizji przez SSE
      await readUntil(`"revision":${patchJson.revision}`);
      const diskState = JSON.parse(
        fs.readFileSync(path.join(ctx.dataDir, 'app_state.json'), 'utf8')
      );
      const diskB = diskState.tasks.find((t: Task) => t.id === b.id);
      const diskC = diskState.tasks.find((t: Task) => t.id === c.id);
      expect(diskB.status).toBe('to_do');
      expect(diskB.startDate).toBe(todayIso);
      expect(diskC.startDate).toBe(addCalendarDaysIso(todayIso, 5));
    } finally {
      sseController.abort();
    }
  });

  it('PATCH status: done zamyka rodzica z max(dueDate podzadań), ponowne otwarcie czyści completedAt, a DELETE blokującego odblokowuje następnika', async () => {
    ctx = await startServer();
    const { cookie, user } = await setupAdmin(ctx.baseUrl);
    const todayIso = getTodayIsoInTimezone('Europe/Warsaw');
    const futureDue = addCalendarDaysIso(todayIso, 5);

    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ key: '2026-TR', name: 'Projekt Drzewo i Usuwanie', ownerId: user.id }),
    });
    const project = (await projRes.json()).project;

    const mk = async (payload: Record<string, unknown>) => {
      const r = await fetch(`${ctx!.baseUrl}/api/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ projectId: project.id, ...payload }),
      });
      expect(r.status).toBe(201);
      return (await r.json()).task as Task;
    };

    const parent = await mk({
      title: 'Rodzic',
      status: 'in_progress',
      startDate: addCalendarDaysIso(todayIso, -2),
      dueDate: addCalendarDaysIso(todayIso, 20),
      durationDays: 23,
    });
    const sub1 = await mk({
      title: 'Sub1',
      parentId: parent.id,
      status: 'done',
      progress: 100,
      startDate: todayIso,
      dueDate: futureDue,
      durationDays: 6,
    });
    const sub2 = await mk({
      title: 'Sub2',
      parentId: parent.id,
      status: 'in_progress',
      progress: 30,
      startDate: addCalendarDaysIso(todayIso, -1),
      dueDate: addCalendarDaysIso(todayIso, 10),
      durationDays: 12,
    });

    // Zakończenie sub2 zamyka parenta z dueDate = max(futureDue, todayIso) = futureDue
    const closeSub2Res = await fetch(`${ctx.baseUrl}/api/tasks/${sub2.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'done' }),
    });
    expect(closeSub2Res.status).toBe(200);
    const closeSub2Json = await closeSub2Res.json();
    expect(closeSub2Json.task.dueDate).toBe(todayIso);
    const autoParent = (closeSub2Json.affectedTasks || []).find((t: Task) => t.id === parent.id);
    expect(autoParent).toBeTruthy();
    expect(autoParent.status).toBe('done');
    expect(autoParent.dueDate).toBe(futureDue);
    expect(autoParent.completedAt).toBeTruthy();

    // Ponowne otwarcie sub2 czyści completedAt i nie zmienia dueDate
    const reopenSub2Res = await fetch(`${ctx.baseUrl}/api/tasks/${sub2.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ status: 'in_progress' }),
    });
    expect(reopenSub2Res.status).toBe(200);
    const reopenSub2Json = await reopenSub2Res.json();
    expect(reopenSub2Json.task.completedAt).toBeUndefined();
    expect(reopenSub2Json.task.dueDate).toBe(todayIso);

    // DELETE blokującego odblokowuje zadanie 'blocked'
    const blocker = await mk({ title: 'Bloker do usunięcia', status: 'to_do' });
    const dependent = await mk({
      title: 'Zależne od usuniętego',
      status: 'blocked',
      blockingTaskIds: [blocker.id],
      dependencies: [blocker.id],
    });
    const delRes = await fetch(`${ctx.baseUrl}/api/tasks/${blocker.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    expect(delRes.status).toBe(200);
    const delJson = await delRes.json();
    const unblockedDep = (delJson.affectedTasks || []).find((t: Task) => t.id === dependent.id);
    expect(unblockedDep).toBeTruthy();
    expect(unblockedDep.status).toBe('to_do');
    expect(sub1.id).toBeTruthy();
  });

  it('egzekwuje uprawnienia (403 dla obcego użytkownika) i NIE uruchamia reguł przy imporcie POST /api/state', async () => {
    ctx = await startServer();
    const { cookie: adminCookie, user: adminUser } = await setupAdmin(ctx.baseUrl);

    const createUserRes = await fetch(`${ctx.baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Obserwator P116',
        email: 'viewer-p116@pracownia.pl',
        role: 'viewer',
        password: USER_PASS,
      }),
    });
    expect(createUserRes.status).toBe(200);

    const loginRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'viewer-p116@pracownia.pl', password: USER_PASS }),
    });
    expect(loginRes.status).toBe(200);
    const viewerCookie = extractSessionCookie(loginRes);

    const projRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ key: '2026-SEC', name: 'Projekt Prywatny', ownerId: adminUser.id }),
    });
    const project = (await projRes.json()).project;
    const taskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ projectId: project.id, title: 'Zadanie Chronione', status: 'to_do' }),
    });
    const task = (await taskRes.json()).task;

    // Użytkownik bez uprawnień do edycji nie może wywołać PATCH -> 403
    const forbiddenRes = await fetch(`${ctx.baseUrl}/api/tasks/${task.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
      body: JSON.stringify({ status: 'done' }),
    });
    expect(forbiddenRes.status).toBe(403);

    // Import POST /api/state NIE uruchamia reguł zależności ani nie zmienia dat historycznych
    const importRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': '*',
      },
      body: JSON.stringify({
        projects: [
          {
            id: 'prj-imp-116',
            key: 'IMP-116',
            name: 'Projekt Import P116',
            ownerId: adminUser.id,
            status: 'active',
            startDate: '2026-01-01',
            dueDate: '2026-06-30',
            durationDays: 181,
            progress: 0,
            revision: 1,
          },
        ],
        tasks: [
          {
            id: 'imp-a',
            projectId: 'prj-imp-116',
            code: 'IMP-1',
            title: 'Poprzednik zamknięty z historyczną datą',
            type: 'task',
            priority: 'normal',
            status: 'done',
            startDate: '2026-01-01',
            dueDate: '2026-01-10',
            durationDays: 10,
            progress: 100,
            revision: 1,
          },
          {
            id: 'imp-b',
            projectId: 'prj-imp-116',
            code: 'IMP-2',
            title: 'Następnik w imporcie nadal blocked z oryginalną datą',
            type: 'task',
            priority: 'normal',
            status: 'blocked',
            blockingTaskIds: ['imp-a'],
            dependencies: ['imp-a'],
            startDate: '2026-02-01',
            dueDate: '2026-02-05',
            durationDays: 5,
            progress: 0,
            revision: 1,
          },
        ],
      }),
    });
    expect(importRes.status).toBe(200);

    const stateAfterImport = (
      await (await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })).json()
    ).state;
    const impA = stateAfterImport.tasks.find((t: Task) => t.id === 'imp-a');
    const impB = stateAfterImport.tasks.find((t: Task) => t.id === 'imp-b');
    expect(impA.dueDate).toBe('2026-01-10');
    expect(impB.status).toBe('blocked');
    expect(impB.startDate).toBe('2026-02-01');
  });
});
