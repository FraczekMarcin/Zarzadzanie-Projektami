import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { createApp, type CreateAppOptions } from '../../server.js';
import type { Project, ProjectDeliverable, ProjectTemplate, User } from '../types/index.js';
import {
  DELIVERABLE_LIMITS,
  copyTemplateDeliverablesToProject,
  flattenDeliverables,
  getDeliverablesSummary,
  normalizeDeliverable,
  normalizeDeliverablesList,
  validateProjectDeliverables,
  validateTemplateDeliverables,
} from '../utils/deliverables.js';
import { buildTemplateFromProject, validateTemplateWritePayload } from '../utils/templateValidation.js';
import { cloneDraft, createDraftFromTemplate } from '../utils/templateEditor.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_PASS = 'Księżyc-Wiosna-2026!X';
const USER_PASS = 'Jastrząb-Chmura-2026!Y';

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
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p107-'));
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

async function setupAdmin(baseUrl: string) {
  const res = await fetch(`${baseUrl}/api/auth/setup-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Administrator P107',
      email: 'admin.p107@pracownia.pl',
      password: ADMIN_PASS,
    }),
  });
  expect(res.status).toBe(200);
  const data = await res.json();
  return { cookie: extractSessionCookie(res), user: data.user as User };
}

async function createAndLoginUser(
  baseUrl: string,
  adminCookie: string,
  params: { name: string; email: string; role: 'project_manager' | 'developer' | 'viewer' }
) {
  const createRes = await fetch(`${baseUrl}/api/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      name: params.name,
      email: params.email,
      role: params.role,
      password: USER_PASS,
    }),
  });
  expect(createRes.status).toBe(200);
  const created = await createRes.json();
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: params.email, password: USER_PASS }),
  });
  expect(loginRes.status).toBe(200);
  return { cookie: extractSessionCookie(loginRes), user: created.user as User };
}

describe('Zadanie P107 – elementy do odbioru: podkategorie, ilości, częściowe wykonanie', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('1. Normalizuje stare wpisy (brak doneCopies) i liczy podsumowanie oraz spłaszczoną listę', () => {
    const legacyDone: ProjectDeliverable = {
      id: 'd-done',
      name: 'PZT',
      copies: 4,
      unit: 'egz.',
      isDone: true,
      doneAt: '2026-05-01T10:00:00Z',
      doneBy: 'Jan',
    };
    const legacyPending: ProjectDeliverable = {
      id: 'd-pend',
      name: 'BIOZ',
      copies: 2,
      unit: 'egz.',
      isDone: false,
    };

    const normDone = normalizeDeliverable(legacyDone);
    expect(normDone.doneCopies).toBe(4);
    expect(normDone.isDone).toBe(true);
    expect(normDone.doneAt).toBe('2026-05-01T10:00:00Z');

    const normPend = normalizeDeliverable(legacyPending);
    expect(normPend.doneCopies).toBe(0);
    expect(normPend.isDone).toBe(false);
    expect(normPend.doneAt).toBeUndefined();

    const parentWithSubitems: ProjectDeliverable = {
      id: 'd-parent',
      name: 'Projekt techniczny',
      copies: 99, // zostanie zignorowane na rzecz sumy podkategorii
      unit: 'kpl.',
      doneCopies: 99,
      isDone: true,
      subitems: [
        { id: 's1', name: 'Branża drogowa', copies: 6, unit: 'egz.', doneCopies: 3, isDone: false },
        { id: 's2', name: 'Branża sanitarna', copies: 4, unit: 'egz.', isDone: true },
      ],
    };

    const normParent = normalizeDeliverable(parentWithSubitems);
    expect(normParent.copies).toBe(10);
    expect(normParent.doneCopies).toBe(7);
    expect(normParent.isDone).toBe(false);
    expect(normParent.doneAt).toBeUndefined();
    expect(normParent.subitems![1].doneCopies).toBe(4);

    const summary = getDeliverablesSummary([legacyDone, parentWithSubitems]);
    // Liście: legacyDone (4/4, done), s1 (3/6, !done), s2 (4/4, done) => 2/3 poz., 11/14 egz. => 79%
    expect(summary).toEqual({
      done: 2,
      total: 3,
      copiesDone: 11,
      copiesTotal: 14,
      percent: 79,
      label: '11/14 egz. (2/3 poz.)',
    });

    const emptySummary = getDeliverablesSummary([]);
    expect(emptySummary).toEqual({
      done: 0,
      total: 0,
      copiesDone: 0,
      copiesTotal: 0,
      percent: 0,
      label: '0/0 egz. (0/0 poz.)',
    });

    const zeroCopiesSummary = getDeliverablesSummary([
      { id: 'z1', name: 'Pusty', copies: 0, unit: 'egz.', isDone: false },
    ]);
    expect(zeroCopiesSummary.percent).toBe(0);

    const rows = flattenDeliverables([legacyDone, parentWithSubitems]);
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => ({ kind: r.kind, level: r.level, id: r.id, doneCopies: r.doneCopies, copies: r.copies }))).toEqual([
      { kind: 'item', level: 0, id: 'd-done', doneCopies: 4, copies: 4 },
      { kind: 'item', level: 0, id: 'd-parent', doneCopies: 7, copies: 10 },
      { kind: 'subitem', level: 1, id: 's1', doneCopies: 3, copies: 6 },
      { kind: 'subitem', level: 1, id: 's2', doneCopies: 4, copies: 4 },
    ]);
  });

  it('2. Walidacja validateProjectDeliverables: nieznane pola, duplikaty ID, limity, pochodne wartości rodzica i przycinanie doneCopies przy zmniejszeniu copies', () => {
    const unknownKeyRes = validateProjectDeliverables([
      { id: 'd1', name: 'Mapa', copies: 2, unit: 'egz.', extraField: 'nope' },
    ]);
    expect(unknownKeyRes.ok).toBe(false);
    if (!unknownKeyRes.ok) {
      expect(unknownKeyRes.field).toBe('deliverables');
    }

    const unknownSubKeyRes = validateProjectDeliverables([
      {
        id: 'd1',
        name: 'Projekt',
        subitems: [{ id: 's1', name: 'Drogowa', copies: 2, foo: 'bar' }],
      },
    ]);
    expect(unknownSubKeyRes.ok).toBe(false);

    const overDoneRes = validateProjectDeliverables([
      { id: 'd1', name: 'Mapa', copies: 3, doneCopies: 4 },
    ]);
    expect(overDoneRes.ok).toBe(false);

    const floatDoneRes = validateProjectDeliverables([
      { id: 'd1', name: 'Mapa', copies: 3, doneCopies: 1.5 },
    ]);
    expect(floatDoneRes.ok).toBe(false);

    const dupIdsRes = validateProjectDeliverables([
      { id: 'dup-1', name: 'A', copies: 1 },
      {
        id: 'd2',
        name: 'B',
        subitems: [{ id: 'dup-1', name: 'Pod B', copies: 1 }],
      },
    ]);
    expect(dupIdsRes.ok).toBe(false);

    const tooManySubitemsRes = validateProjectDeliverables([
      {
        id: 'd1',
        name: 'Za dużo podkategorii',
        subitems: Array.from({ length: DELIVERABLE_LIMITS.maxSubitemsPerItem + 1 }, (_, i) => ({
          id: `s-${i}`,
          name: `Pod ${i}`,
          copies: 1,
        })),
      },
    ]);
    expect(tooManySubitemsRes.ok).toBe(false);

    // 10 elementów * (1 rodzic + 20 podkategorii) = 210 pozycji > 200 (maxTotalEntries)
    const overTotalEntriesRes = validateProjectDeliverables(
      Array.from({ length: 10 }, (_, i) => ({
        id: `d-${i}`,
        name: `Element ${i}`,
        subitems: Array.from({ length: 20 }, (_, j) => ({
          id: `d-${i}-s-${j}`,
          name: `Pod ${j}`,
          copies: 1,
        })),
      }))
    );
    expect(overTotalEntriesRes.ok).toBe(false);

    // Rodzic z podkategoriami ignoruje copies/doneCopies/isDone wysłane przez klienta
    const derivedParentRes = validateProjectDeliverables(
      [
        {
          id: 'parent-1',
          name: 'Dokumentacja',
          copies: 999,
          doneCopies: 999,
          isDone: true,
          subitems: [
            { id: 'sub-a', name: 'Tom A', copies: 4, doneCopies: 4, isDone: true },
            { id: 'sub-b', name: 'Tom B', copies: 6, doneCopies: 2, isDone: true }, // isDone klienta korygowane na false
          ],
        },
      ],
      { actorName: 'Anna Inżynier', nowIso: '2026-06-01T12:00:00Z' }
    );
    expect(derivedParentRes.ok).toBe(true);
    if (derivedParentRes.ok) {
      const parent = derivedParentRes.deliverables[0];
      expect(parent.copies).toBe(10);
      expect(parent.doneCopies).toBe(6);
      expect(parent.isDone).toBe(false);
      expect(parent.doneAt).toBeUndefined();
      expect(parent.doneBy).toBeUndefined();
      expect(parent.subitems![0].isDone).toBe(true);
      expect(parent.subitems![0].doneBy).toBe('Anna Inżynier');
      expect(parent.subitems![1].isDone).toBe(false);
      expect(parent.subitems![1].doneBy).toBeUndefined();
    }

    // Zmniejszenie copies poniżej doneCopies przycina doneCopies zamiast błędu
    const existingForClamp: ProjectDeliverable[] = [
      { id: 'c1', name: 'Operat', copies: 6, unit: 'egz.', doneCopies: 5, isDone: false },
    ];
    const clampedRes = validateProjectDeliverables(
      [{ id: 'c1', name: 'Operat', copies: 3, unit: 'egz.', doneCopies: 5, isDone: false }],
      { existingDeliverables: existingForClamp, actorName: 'Anna Inżynier', nowIso: '2026-06-01T12:00:00Z' }
    );
    expect(clampedRes.ok).toBe(true);
    if (clampedRes.ok) {
      expect(clampedRes.deliverables[0].copies).toBe(3);
      expect(clampedRes.deliverables[0].doneCopies).toBe(3);
      expect(clampedRes.deliverables[0].isDone).toBe(true);
      expect(clampedRes.deliverables[0].doneAt).toBe('2026-06-01T12:00:00Z');
      expect(clampedRes.deliverables[0].doneBy).toBe('Anna Inżynier');
    }

    // Zgodność wsteczna z istniejącym UI: checkbox zmienia tylko isDone bez zmiany doneCopies
    const legacyExisting: ProjectDeliverable[] = [
      { id: 'leg-1', name: 'PZT', copies: 4, unit: 'egz.', isDone: true, doneAt: '2026-05-01T00:00:00Z', doneBy: 'Admin' },
    ];
    const legacyUncheck = validateProjectDeliverables(
      [{ id: 'leg-1', name: 'PZT', copies: 4, unit: 'egz.', doneCopies: 4, isDone: false }],
      { existingDeliverables: legacyExisting, actorName: 'Anna Inżynier', nowIso: '2026-06-01T12:00:00Z' }
    );
    expect(legacyUncheck.ok).toBe(true);
    if (legacyUncheck.ok) {
      expect(legacyUncheck.deliverables[0].doneCopies).toBe(0);
      expect(legacyUncheck.deliverables[0].isDone).toBe(false);
      expect(legacyUncheck.deliverables[0].doneAt).toBeUndefined();
    }
  });

  it('3. Szablony z podkategoriami: walidacja, budowanie z projektu i kopiowanie do nowego projektu', () => {
    const invalidTpl = validateTemplateDeliverables([
      {
        id: 't1',
        name: 'Błędna',
        subitems: [{ id: 's1', name: 'Pod', copies: 2, unknownProp: true }],
      },
    ]);
    expect(invalidTpl.ok).toBe(false);

    const tplPayload = validateTemplateWritePayload({
      name: 'Szablon drogowy z podkategoriami',
      typeId: 'zrid',
      tasks: [],
      deliverables: [
        {
          id: 'td1',
          name: 'Projekt wykonawczy',
          copies: 1, // pochodne = 3 + 2 = 5
          unit: 'kpl.',
          subitems: [
            { id: 'td1-sub1', name: 'Branża drogowa', copies: 3, unit: 'egz.', notes: 'Tom I' },
            { id: 'td1-sub2', name: 'Branża mostowa', copies: 2, unit: 'egz.' },
          ],
        },
      ],
    });
    expect(tplPayload.ok).toBe(true);
    if (tplPayload.ok) {
      expect(tplPayload.data.deliverables![0].copies).toBe(5);
      expect(tplPayload.data.deliverables![0].subitems).toHaveLength(2);

      // Edytor zachowuje subitems w klonie szkicu
      const draft = createDraftFromTemplate({
        id: 'tpl-draft',
        isCustom: true,
        builtIn: false,
        createdAt: '2026-06-01T00:00:00Z',
        updatedAt: '2026-06-01T00:00:00Z',
        ...tplPayload.data,
      });
      const cloned = cloneDraft(draft);
      expect(cloned.deliverables[0].subitems).toHaveLength(2);
      cloned.deliverables[0].subitems![0].name = 'Zmieniona';
      expect(draft.deliverables[0].subitems![0].name).toBe('Branża drogowa');
    }

    const copied = copyTemplateDeliverablesToProject([
      {
        id: 'td1',
        name: 'Projekt wykonawczy',
        copies: 99,
        unit: 'kpl.',
        subitems: [
          { id: 's1', name: 'Tom I', copies: 3, unit: 'egz.' },
          { id: 's2', name: 'Tom II', copies: 4, unit: 'egz.', notes: 'Rysunki' },
        ],
      },
    ]);
    expect(copied).toHaveLength(1);
    expect(copied[0].copies).toBe(7);
    expect(copied[0].doneCopies).toBe(0);
    expect(copied[0].isDone).toBe(false);
    expect(copied[0].subitems).toHaveLength(2);
    expect(copied[0].subitems![0].doneCopies).toBe(0);
    expect(copied[0].subitems![0].isDone).toBe(false);
    expect(copied[0].subitems![1].notes).toBe('Rysunki');

    // buildTemplateFromProject przenosi subitems
    const builtTpl = buildTemplateFromProject({
      body: { name: 'Szablon z projektu' },
      project: {
        id: 'p1',
        key: 'PRJ-1',
        name: 'Projekt źródłowy',
        typeId: 'zrid',
        description: 'Opis',
        priority: 'normal',
        status: 'active',
        startDate: '2026-05-01',
        dueDate: '2026-06-01',
        durationDays: 30,
        progress: 0,
        ownerId: 'u1',
        memberIds: ['u1'],
        color: '#3b82f6',
        deliverables: copied,
      } as Project,
      projectTasks: [
        {
          id: 't1',
          projectId: 'p1',
          code: 'T1',
          title: 'Etap 1',
          description: '',
          status: 'todo',
          priority: 'normal',
          type: 'task',
          startDate: '2026-05-01',
          dueDate: '2026-05-05',
          durationDays: 5,
          progress: 0,
        } as any,
      ],
      callerId: 'u1',
      templateId: 'tpl-from-p1',
    });
    expect(builtTpl.ok).toBe(true);
    if (builtTpl.ok) {
      expect(builtTpl.template.deliverables![0].subitems).toHaveLength(2);
      expect(builtTpl.template.deliverables![0].copies).toBe(7);
    }
  });

  it('4. Endpoint PATCH /api/projects/:id/deliverables/:deliverableId, uprawnienia, If-Match, doneAt/doneBy oraz dziennik zmian', async () => {
    ctx = await startServer();
    const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);
    const dev = await createAndLoginUser(ctx.baseUrl, adminCookie, {
      name: 'Marek Projektant',
      email: 'marek@pracownia.pl',
      role: 'developer',
    });
    const viewer = await createAndLoginUser(ctx.baseUrl, adminCookie, {
      name: 'Anna Podgląd',
      email: 'anna.v@pracownia.pl',
      role: 'viewer',
    });

    const createRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Obwodnica Północna',
        memberIds: [dev.user.id, viewer.user.id],
        deliverables: [
          {
            id: 'del-map',
            name: 'Mapa do celów projektowych',
            copies: 6,
            unit: 'egz.',
          },
          {
            id: 'del-pt',
            name: 'Projekt techniczny',
            copies: 1,
            unit: 'kpl.',
            subitems: [
              { id: 'sub-dr', name: 'Drogowa', copies: 4, unit: 'egz.' },
              { id: 'sub-el', name: 'Elektryka', copies: 2, unit: 'egz.' },
            ],
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const createdProject = (await createRes.json()).project as Project;
    expect(createdProject.deliverables![1].copies).toBe(6);

    // Viewer otrzymuje 403
    const viewerRes = await fetch(
      `${ctx.baseUrl}/api/projects/${createdProject.id}/deliverables/del-map`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: viewer.cookie },
        body: JSON.stringify({ doneCopies: 3 }),
      }
    );
    expect(viewerRes.status).toBe(403);

    // Konflikt If-Match -> 409
    const staleRes = await fetch(
      `${ctx.baseUrl}/api/projects/${createdProject.id}/deliverables/del-map`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: dev.cookie,
          'If-Match': 'W/"999"',
        },
        body: JSON.stringify({ doneCopies: 3 }),
      }
    );
    expect(staleRes.status).toBe(409);

    // Nieznane pole w body -> 400
    const unknownBodyKeyRes = await fetch(
      `${ctx.baseUrl}/api/projects/${createdProject.id}/deliverables/del-map`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: dev.cookie },
        body: JSON.stringify({ doneCopies: 3, extra: 1 }),
      }
    );
    expect(unknownBodyKeyRes.status).toBe(400);

    // Próba aktualizacji rodzica z podkategoriami bez subitemId -> 400
    const parentWithoutSubRes = await fetch(
      `${ctx.baseUrl}/api/projects/${createdProject.id}/deliverables/del-pt`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: dev.cookie },
        body: JSON.stringify({ doneCopies: 2 }),
      }
    );
    expect(parentWithoutSubRes.status).toBe(400);

    // Nieistniejące ID elementu lub podkategorii -> 404
    const missingDelRes = await fetch(
      `${ctx.baseUrl}/api/projects/${createdProject.id}/deliverables/nope`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: dev.cookie },
        body: JSON.stringify({ doneCopies: 1 }),
      }
    );
    expect(missingDelRes.status).toBe(404);

    const missingSubRes = await fetch(
      `${ctx.baseUrl}/api/projects/${createdProject.id}/deliverables/del-pt`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: dev.cookie },
        body: JSON.stringify({ subitemId: 'nope', doneCopies: 1 }),
      }
    );
    expect(missingSubRes.status).toBe(404);

    // Częściowe wykonanie 3 z 6 na elemencie prostym (brak doneAt/doneBy)
    const partialRes = await fetch(
      `${ctx.baseUrl}/api/projects/${createdProject.id}/deliverables/del-map`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: dev.cookie,
          'If-Match': String(createdProject.revision || 1),
        },
        body: JSON.stringify({ doneCopies: 3 }),
      }
    );
    expect(partialRes.status).toBe(200);
    const afterPartial = (await partialRes.json()).project as Project;
    expect(afterPartial.deliverables![0].doneCopies).toBe(3);
    expect(afterPartial.deliverables![0].isDone).toBe(false);
    expect(afterPartial.deliverables![0].doneAt).toBeUndefined();
    expect(afterPartial.deliverables![0].doneBy).toBeUndefined();
    expect((afterPartial as any).deliverableHistory).toBeUndefined();

    // Pełne wykonanie 6 z 6 nadaje doneAt i doneBy po stronie serwera
    const fullRes = await fetch(
      `${ctx.baseUrl}/api/projects/${createdProject.id}/deliverables/del-map`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: dev.cookie },
        body: JSON.stringify({ doneCopies: 6 }),
      }
    );
    expect(fullRes.status).toBe(200);
    const afterFull = (await fullRes.json()).project as Project;
    expect(afterFull.deliverables![0].isDone).toBe(true);
    expect(afterFull.deliverables![0].doneBy).toBe('Marek Projektant');
    expect(Number.isFinite(Date.parse(afterFull.deliverables![0].doneAt!))).toBe(true);

    // Cofnięcie na 4 z 6 czyści doneAt i doneBy
    const backPartialRes = await fetch(
      `${ctx.baseUrl}/api/projects/${createdProject.id}/deliverables/del-map`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: dev.cookie },
        body: JSON.stringify({ doneCopies: 4 }),
      }
    );
    expect(backPartialRes.status).toBe(200);
    const afterBackPartial = (await backPartialRes.json()).project as Project;
    expect(afterBackPartial.deliverables![0].isDone).toBe(false);
    expect(afterBackPartial.deliverables![0].doneAt).toBeUndefined();
    expect(afterBackPartial.deliverables![0].doneBy).toBeUndefined();

    // Aktualizacja podkategorii sub-dr (4/4) i sub-el (2/2) ustawia wykonanie rodzica del-pt
    const sub1Res = await fetch(
      `${ctx.baseUrl}/api/projects/${createdProject.id}/deliverables/del-pt`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: dev.cookie },
        body: JSON.stringify({ subitemId: 'sub-dr', doneCopies: 4 }),
      }
    );
    expect(sub1Res.status).toBe(200);
    const afterSub1 = (await sub1Res.json()).project as Project;
    expect(afterSub1.deliverables![1].doneCopies).toBe(4);
    expect(afterSub1.deliverables![1].copies).toBe(6);
    expect(afterSub1.deliverables![1].isDone).toBe(false);
    expect(afterSub1.deliverables![1].subitems![0].isDone).toBe(true);
    expect(afterSub1.deliverables![1].subitems![0].doneBy).toBe('Marek Projektant');

    const sub2Res = await fetch(
      `${ctx.baseUrl}/api/projects/${createdProject.id}/deliverables/del-pt`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: dev.cookie },
        body: JSON.stringify({ subitemId: 'sub-el', doneCopies: 2 }),
      }
    );
    expect(sub2Res.status).toBe(200);
    const afterSub2 = (await sub2Res.json()).project as Project;
    expect(afterSub2.deliverables![1].doneCopies).toBe(6);
    expect(afterSub2.deliverables![1].isDone).toBe(true);
    expect(afterSub2.deliverables![1].doneBy).toBe('Marek Projektant');

    // Dziennik aktywności zawiera szczegóły częściowego wykonania (np. wykonano 3 z 6)
    const stateRes = await fetch(`${ctx.baseUrl}/api/state`, {
      headers: { Cookie: adminCookie },
    });
    const stateJson = await stateRes.json();
    const actLogs = (stateJson.state.activityLogs || []) as Array<{ action: string }>;
    expect(actLogs.some((l) => l.action.includes('wykonano 3 z 6'))).toBe(true);
  });

  it('5. Trwałość i wsteczna kompatybilność: odczyt starego app_state.json bez masowej migracji, GET/POST /api/state, duplikacja szablonu oraz kosz/przywracanie', async () => {
    ctx = await startServer();
    const { cookie: adminCookie } = await setupAdmin(ctx.baseUrl);

    // Utwórz projekt z podkategoriami i częściowym wykonaniem
    const createProjRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt do kosza i eksportu',
        deliverables: [
          {
            id: 'exp-1',
            name: 'Operat',
            subitems: [
              { id: 'exp-s1', name: 'Część 1', copies: 5, doneCopies: 2 },
              { id: 'exp-s2', name: 'Część 2', copies: 3, doneCopies: 3 },
            ],
          },
        ],
      }),
    });
    expect(createProjRes.status).toBe(201);
    const proj = (await createProjRes.json()).project as Project;

    // Utwórz i zduplikuj szablon z podkategoriami
    const tplRes = await fetch(`${ctx.baseUrl}/api/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Szablon z podkategoriami',
        typeId: 'zrid',
        tasks: [],
        deliverables: [
          {
            id: 'td-1',
            name: 'Dokumentacja',
            subitems: [{ id: 'td-1-s1', name: 'Załącznik', copies: 4, unit: 'egz.' }],
          },
        ],
      }),
    });
    expect(tplRes.status).toBe(201);
    const tpl = (await tplRes.json()).template as ProjectTemplate;

    const dupTplRes = await fetch(`${ctx.baseUrl}/api/templates/${tpl.id}/duplicate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Szablon kopia P107' }),
    });
    expect(dupTplRes.status).toBe(201);
    const dupTpl = (await dupTplRes.json()).template as ProjectTemplate;
    expect(dupTpl.deliverables![0].subitems).toHaveLength(1);
    expect(dupTpl.deliverables![0].copies).toBe(4);

    // Utworzenie projektu na bazie szablonu kopiuje podkategorie z doneCopies=0
    const fromTplRes = await fetch(`${ctx.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt z szablonu P107',
        templateId: dupTpl.id,
      }),
    });
    expect(fromTplRes.status).toBe(201);
    const projFromTpl = (await fromTplRes.json()).project as Project;
    expect(projFromTpl.deliverables![0].copies).toBe(4);
    expect(projFromTpl.deliverables![0].doneCopies).toBe(0);
    expect(projFromTpl.deliverables![0].subitems![0].doneCopies).toBe(0);
    expect(projFromTpl.deliverables![0].subitems![0].isDone).toBe(false);

    // Kosz i przywracanie projektu zachowują subitems oraz doneCopies
    const delRes = await fetch(`${ctx.baseUrl}/api/projects/${proj.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(delRes.status).toBe(200);
    const { trashId } = await delRes.json();

    const restoreRes = await fetch(`${ctx.baseUrl}/api/trash/${trashId}/restore`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(restoreRes.status).toBe(200);

    // Eksport -> modyfikacja -> import POST /api/state zachowuje subitems i doneCopies
    const stateBeforeImport = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })
    ).json();
    const restoredProj = stateBeforeImport.state.projects.find((p: Project) => p.id === proj.id) as Project;
    expect(restoredProj.deliverables![0].doneCopies).toBe(5);
    expect(restoredProj.deliverables![0].subitems![0].doneCopies).toBe(2);

    // Zasymuluj import ze starszym wpisem bez doneCopies + nowym wpisem z subitems
    const importedProjects = [
      restoredProj,
      {
        ...restoredProj,
        id: 'legacy-proj-id',
        key: 'LEG-1',
        name: 'Stary projekt',
        deliverables: [
          {
            id: 'leg-del-1',
            name: 'Stary element',
            copies: 4,
            unit: 'egz.',
            isDone: true,
            doneAt: '2025-01-01T00:00:00Z',
            doneBy: 'Dawny',
          },
        ],
      },
    ];

    const importRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        ...stateBeforeImport.state,
        projects: importedProjects,
      }),
    });
    expect(importRes.status).toBe(200);

    // Sprawdź GET /api/state — stary projekt jest znormalizowany w locie przy odczycie
    const afterImportState = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: adminCookie } })
    ).json();
    const legRead = afterImportState.state.projects.find((p: Project) => p.id === 'legacy-proj-id') as Project;
    expect(legRead.deliverables![0].doneCopies).toBe(4);
    expect(legRead.deliverables![0].isDone).toBe(true);

    const keptRead = afterImportState.state.projects.find((p: Project) => p.id === proj.id) as Project;
    expect(keptRead.deliverables![0].subitems![0].doneCopies).toBe(2);

    // Sprawdź czy plik app_state.json na dysku NIE został masowo zmigrowany (stary wpis wciąż bez doneCopies)
    const stateFileRaw = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'app_state.json'), 'utf-8'));
    const rawDiskLegacy = stateFileRaw.projects.find((p: Project) => p.id === 'legacy-proj-id');
    expect(rawDiskLegacy.deliverables[0].doneCopies).toBeUndefined();
  });
});
