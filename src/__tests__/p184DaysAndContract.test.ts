import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import { createApp } from '../../server.js';
import {
  calculateDueDateFromDuration,
  calculateDurationDays,
} from '../utils/deadlines.js';
import {
  computeEffectiveContractTerms,
  normalizeProjectContractTerms,
  validateContractAnnexInput,
} from '../utils/contractAnnexes.js';
import { buildNewTaskRecord } from '../utils/access.js';
import { normalizeStateStructure } from '../utils/stateStore.js';
import type { Project } from '../types/index.js';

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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p184-test-'));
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

describe('P184 — reguła dnia 0 (dzień rozpoczęcia = 0)', () => {
  it('wylicza termin z liczby dni i liczbę dni z terminu w obie strony', () => {
    expect(calculateDueDateFromDuration('2026-03-01', 0)).toBe('2026-03-01');
    expect(calculateDurationDays('2026-03-01', '2026-03-01')).toBe(0);

    expect(calculateDueDateFromDuration('2026-03-01', 1)).toBe('2026-03-02');
    expect(calculateDurationDays('2026-03-01', '2026-03-02')).toBe(1);

    expect(calculateDueDateFromDuration('2026-03-01', 5)).toBe('2026-03-06');
    expect(calculateDurationDays('2026-03-01', '2026-03-06')).toBe(5);

    expect(calculateDueDateFromDuration('2026-01-31', 30)).toBe('2026-03-02');
    expect(calculateDurationDays('2026-01-31', '2026-03-02')).toBe(30);
  });

  it('buildNewTaskRecord wyprowadza brakujące dueDate lub durationDays', () => {
    const fromDuration = buildNewTaskRecord(
      {
        projectId: 'p1',
        title: 'Z dni',
        startDate: '2026-04-10',
        durationDays: 5,
      },
      'u1'
    );
    expect(fromDuration.startDate).toBe('2026-04-10');
    expect(fromDuration.durationDays).toBe(5);
    expect(fromDuration.dueDate).toBe('2026-04-15');

    const zeroDay = buildNewTaskRecord(
      {
        projectId: 'p1',
        title: 'Ten sam dzień',
        startDate: '2026-04-10',
        durationDays: 0,
      },
      'u1'
    );
    expect(zeroDay.durationDays).toBe(0);
    expect(zeroDay.dueDate).toBe('2026-04-10');

    const fromDueDate = buildNewTaskRecord(
      {
        projectId: 'p1',
        title: 'Z terminu',
        startDate: '2026-04-10',
        dueDate: '2026-04-17',
      },
      'u1'
    );
    expect(fromDueDate.durationDays).toBe(7);
    expect(fromDueDate.dueDate).toBe('2026-04-17');
  });
});

describe('P184 — aneksy (newDurationDays / newDueDate) i migracja starych projektów', () => {
  it('waliduje aneks podany przez liczbę dni lub termin i wylicza drugie pole', () => {
    const byDays = validateContractAnnexInput(
      { number: 'Aneks 1', date: '2026-03-10', newDurationDays: 100 },
      { contractDate: '2026-03-01' }
    );
    expect(byDays.ok).toBe(true);
    if (byDays.ok) {
      expect(byDays.annex.newDurationDays).toBe(100);
      expect(byDays.annex.newDueDate).toBe(calculateDueDateFromDuration('2026-03-01', 100));
    }

    const byZeroDays = validateContractAnnexInput(
      { number: 'Aneks 0', date: '2026-03-01', newDurationDays: 0 },
      { contractDate: '2026-03-01' }
    );
    expect(byZeroDays.ok).toBe(true);
    if (byZeroDays.ok) {
      expect(byZeroDays.annex.newDurationDays).toBe(0);
      expect(byZeroDays.annex.newDueDate).toBe('2026-03-01');
    }

    const byDueDate = validateContractAnnexInput(
      { number: 'Aneks 2', date: '2026-03-10', newDueDate: '2026-05-01' },
      { contractDate: '2026-03-01' }
    );
    expect(byDueDate.ok).toBe(true);
    if (byDueDate.ok) {
      expect(byDueDate.annex.newDueDate).toBe('2026-05-01');
      expect(byDueDate.annex.newDurationDays).toBe(61);
    }

    const mismatch = validateContractAnnexInput(
      { number: 'Aneks Zły', date: '2026-03-10', newDueDate: '2026-05-01', newDurationDays: 10 },
      { contractDate: '2026-03-01' }
    );
    expect(mismatch.ok).toBe(false);
  });

  it('przelicza warunki z newDurationDays i przywraca pierwotny czas trwania i termin po usunięciu aneksu', () => {
    const projectWithAnnex: Project = {
      id: 'p1',
      key: 'A001',
      name: 'Umowa P184',
      description: '',
      priority: 'normal',
      status: 'active',
      startDate: '2026-03-01',
      contractDate: '2026-03-01',
      originalDueDate: '2026-04-30',
      originalDurationDays: 60,
      contractEndDate: '2026-05-30',
      contractDurationDays: 90,
      dueDate: '2026-05-30',
      durationDays: 90,
      progress: 0,
      memberIds: [],
      color: '#3b82f6',
      contractAnnexes: [
        { id: 'a1', number: 'A1', date: '2026-03-15', newDurationDays: 90 },
      ],
    };

    const withAnnex = computeEffectiveContractTerms(projectWithAnnex);
    expect(withAnnex.originalDueDate).toBe('2026-04-30');
    expect(withAnnex.originalDurationDays).toBe(60);
    expect(withAnnex.effectiveDueDate).toBe('2026-05-30');
    expect(withAnnex.effectiveDurationDays).toBe(90);
    expect(withAnnex.dueDateChangedByAnnex).toBe(true);

    const afterDelete = computeEffectiveContractTerms({ ...projectWithAnnex, contractAnnexes: [] });
    expect(afterDelete.hasAnnexes).toBe(false);
    expect(afterDelete.effectiveDueDate).toBe('2026-04-30');
    expect(afterDelete.effectiveDurationDays).toBe(60);
  });

  it('migruje stare projekty idempotentnie bez zmiany dueDate', () => {
    const legacy: Project = {
      id: 'p-legacy',
      key: 'L001',
      name: 'Stary projekt',
      description: '',
      priority: 'normal',
      status: 'active',
      startDate: '2026-02-01',
      contractDate: '2026-02-01',
      dueDate: '2026-05-01',
      durationDays: 89,
      progress: 0,
      memberIds: [],
      color: '#3b82f6',
    };

    const first = structuredClone(legacy);
    normalizeProjectContractTerms(first);
    expect(first.contractEndDate).toBe('2026-05-01');
    expect(first.contractDurationDays).toBe(calculateDurationDays('2026-02-01', '2026-05-01'));
    expect(first.dueDate).toBe('2026-05-01');

    const snapshot = structuredClone(first);
    normalizeProjectContractTerms(first);
    expect(first).toEqual(snapshot);

    // Projekt z aneksami bez originalDurationDays i contractEndDate
    const legacyWithAnnex: Project = {
      id: 'p-legacy-annex',
      key: 'L002',
      name: 'Stary z aneksem',
      description: '',
      priority: 'normal',
      status: 'active',
      startDate: '2026-02-01',
      contractDate: '2026-02-01',
      originalDueDate: '2026-04-01',
      dueDate: '2026-06-01',
      durationDays: 120,
      progress: 0,
      memberIds: [],
      color: '#3b82f6',
      contractAnnexes: [
        { id: 'anx-1', number: 'A1', date: '2026-03-01', newDueDate: '2026-06-01' },
      ],
    };

    const normalizedState = normalizeStateStructure({ projects: [legacyWithAnnex] } as any);
    const p1 = normalizedState.projects[0];
    expect(p1.contractEndDate).toBe('2026-06-01');
    expect(p1.contractDurationDays).toBe(calculateDurationDays('2026-02-01', '2026-06-01'));
    expect(p1.originalDurationDays).toBe(calculateDurationDays('2026-02-01', '2026-04-01'));
    expect(p1.dueDate).toBe('2026-06-01');

    const normalizedAgain = normalizeStateStructure({ projects: [structuredClone(p1)] } as any);
    expect(normalizedAgain.projects[0]).toEqual(p1);
  });
});

describe('P184 — API serwera: powiązanie dni/dat, rozdzielenie terminu harmonogramu od umowy, zachowanie godzin w danych', () => {
  let srv: Awaited<ReturnType<typeof startTestServer>> | null = null;

  afterEach(async () => {
    if (srv) {
      await srv.close();
      srv = null;
    }
  });

  it('zadanie i projekt poprawnie przeliczają dni/termin, rozdzielają dueDate od contractEndDate i zachowują estimatedHours/spentHours', async () => {
    srv = await startTestServer();

    const setupRes = await fetch(`${srv.baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin P184',
        email: 'admin184@example.com',
        password: 'StrongPassword-2026!',
        department: 'Zarząd',
      }),
    });
    expect(setupRes.status).toBe(200);
    const adminCookie = extractSessionCookie(setupRes);

    // 1. Projekt tworzony z contractDate + contractDurationDays (bez jawnego dueDate)
    const projRes = await fetch(`${srv.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projekt P184',
        contractNumber: 'U/2026/184',
        contractDate: '2026-03-01',
        contractDurationDays: 30,
      }),
    });
    expect(projRes.status).toBe(201);
    const projJson = await projRes.json();
    const project = projJson.project;
    expect(project.startDate).toBe('2026-03-01');
    expect(project.contractDurationDays).toBe(30);
    expect(project.contractEndDate).toBe('2026-03-31');
    expect(project.dueDate).toBe('2026-03-31');
    expect(project.durationDays).toBe(30);

    // 2. Aneks podany przez newDurationDays aktualizuje contractEndDate i podążający dueDate
    const annex1Res = await fetch(`${srv.baseUrl}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        contractAnnexes: [
          { id: 'anx-1', number: 'Aneks 1', date: '2026-03-10', newDurationDays: 60 },
        ],
      }),
    });
    expect(annex1Res.status).toBe(200);
    const afterAnnex1 = (await annex1Res.json()).project;
    expect(afterAnnex1.originalDurationDays).toBe(30);
    expect(afterAnnex1.originalDueDate).toBe('2026-03-31');
    expect(afterAnnex1.contractDurationDays).toBe(60);
    expect(afterAnnex1.contractEndDate).toBe('2026-04-30');
    expect(afterAnnex1.dueDate).toBe('2026-04-30');
    expect(afterAnnex1.contractAnnexes[0].newDueDate).toBe('2026-04-30');

    // 3. Jawna zmiana dueDate rozdziela termin harmonogramu od terminu z umowy
    const decoupleRes = await fetch(`${srv.baseUrl}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ dueDate: '2026-05-15' }),
    });
    expect(decoupleRes.status).toBe(200);
    const decoupled = (await decoupleRes.json()).project;
    expect(decoupled.dueDate).toBe('2026-05-15');
    expect(decoupled.contractEndDate).toBe('2026-04-30');

    // 4. Kolejny aneks zmienia contractEndDate, ale NIE nadpisuje rozdzielonego dueDate
    const annex2Res = await fetch(`${srv.baseUrl}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        contractAnnexes: [
          { id: 'anx-1', number: 'Aneks 1', date: '2026-03-10', newDurationDays: 60 },
          { id: 'anx-2', number: 'Aneks 2', date: '2026-04-01', newDueDate: '2026-06-29' },
        ],
      }),
    });
    expect(annex2Res.status).toBe(200);
    const afterAnnex2 = (await annex2Res.json()).project;
    expect(afterAnnex2.contractEndDate).toBe('2026-06-29');
    expect(afterAnnex2.contractDurationDays).toBe(120);
    expect(afterAnnex2.dueDate).toBe('2026-05-15');

    // 5. Usunięcie aneksów przywraca originalDueDate/originalDurationDays w umowie, ale nie nadpisuje rozdzielonego dueDate
    const removeAnnexRes = await fetch(`${srv.baseUrl}/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ contractAnnexes: [] }),
    });
    expect(removeAnnexRes.status).toBe(200);
    const afterRemove = (await removeAnnexRes.json()).project;
    expect(afterRemove.contractEndDate).toBe('2026-03-31');
    expect(afterRemove.contractDurationDays).toBe(30);
    expect(afterRemove.dueDate).toBe('2026-05-15');
    expect(afterRemove.originalDueDate).toBeUndefined();
    expect(afterRemove.originalDurationDays).toBeUndefined();

    // 6. Zadanie: tworzenie tylko z durationDays, PATCH 0 dni, PATCH dueDate, zachowanie estimatedHours/spentHours
    const taskRes = await fetch(`${srv.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projectId: project.id,
        title: 'Zadanie dniowe',
        startDate: '2026-03-05',
        durationDays: 10,
        estimatedHours: 42,
        spentHours: 7,
      }),
    });
    expect(taskRes.status).toBe(201);
    const task = (await taskRes.json()).task;
    expect(task.dueDate).toBe('2026-03-15');
    expect(task.durationDays).toBe(10);
    expect(task.estimatedHours).toBe(42);
    expect(task.spentHours).toBe(7);

    const zeroPatchRes = await fetch(`${srv.baseUrl}/api/tasks/${task.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ durationDays: 0 }),
    });
    expect(zeroPatchRes.status).toBe(200);
    const zeroTask = (await zeroPatchRes.json()).task;
    expect(zeroTask.durationDays).toBe(0);
    expect(zeroTask.dueDate).toBe('2026-03-05');
    expect(zeroTask.estimatedHours).toBe(42);
    expect(zeroTask.spentHours).toBe(7);

    const duePatchRes = await fetch(`${srv.baseUrl}/api/tasks/${task.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ dueDate: '2026-03-20' }),
    });
    expect(duePatchRes.status).toBe(200);
    const dueTask = (await duePatchRes.json()).task;
    expect(dueTask.dueDate).toBe('2026-03-20');
    expect(dueTask.durationDays).toBe(15);
    expect(dueTask.estimatedHours).toBe(42);
    expect(dueTask.spentHours).toBe(7);
  });
});
