import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import { createApp } from '../../server.js';
import {
  calculateInclusiveDurationDays,
  computeEffectiveContractTerms,
  doesAnnexPatchTouchFinance,
  getContractTrancheMismatchWarning,
  preserveAnnexFinanceValues,
  sortContractAnnexes,
  validateContractAnnexInput,
  validateContractAnnexesList,
} from '../utils/contractAnnexes.js';
import { filterProjectForUser } from '../utils/access.js';
import { validateImportedState } from '../utils/stateImportValidation.js';
import type { ContractAnnex, Project } from '../types/index.js';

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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p179-test-'));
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

describe('P179 — wyliczanie warunków umowy i aneksów', () => {
  it('przelicza datę startu, czas trwania oraz obowiązujący termin i kwotę wg daty i kolejności dodania', () => {
    const baseProject: Pick<
      Project,
      | 'startDate'
      | 'dueDate'
      | 'durationDays'
      | 'projectValue'
      | 'projectVatRate'
      | 'contractDate'
      | 'originalDueDate'
      | 'originalValueNet'
      | 'contractAnnexes'
      | 'paymentTranches'
    > = {
      startDate: '2026-01-01',
      contractDate: '2026-02-01',
      originalDueDate: '2026-04-30',
      dueDate: '2026-04-30',
      durationDays: 89,
      originalValueNet: 100000,
      projectValue: 100000,
      projectVatRate: 23,
      contractAnnexes: [
        // Dodany później chronologicznie, ale na początku tablicy
        {
          id: 'anx-late',
          number: 'Aneks 3',
          date: '2026-05-01',
          newDueDate: '2026-07-31',
        },
        // Dwa aneksy z tą samą datą — wygrywa późniejszy w kolejności dodania
        {
          id: 'anx-same-1',
          number: 'Aneks 1',
          date: '2026-03-10',
          newDueDate: '2026-05-31',
          newValueNet: 120000,
        },
        {
          id: 'anx-same-2',
          number: 'Aneks 2',
          date: '2026-03-10',
          newValueNet: 135000.5,
        },
      ],
    };

    const sorted = sortContractAnnexes(baseProject.contractAnnexes);
    expect(sorted.map((a) => a.id)).toEqual(['anx-same-1', 'anx-same-2', 'anx-late']);

    const terms = computeEffectiveContractTerms(baseProject);
    expect(terms.hasAnnexes).toBe(true);
    expect(terms.effectiveStartDate).toBe('2026-02-01');
    expect(terms.originalDueDate).toBe('2026-04-30');
    expect(terms.effectiveDueDate).toBe('2026-07-31'); // z aneksu 3
    expect(terms.effectiveDurationDays).toBe(
      calculateInclusiveDurationDays('2026-02-01', '2026-07-31')
    );
    expect(terms.originalValueNet).toBe(100000);
    expect(terms.effectiveValueNet).toBe(135000.5); // aneks 3 nie zmieniał kwoty, wygrywa aneks 2
    expect(terms.effectiveValueGross).toBe(166050.62);
    expect(terms.dueDateChangedByAnnex).toBe(true);
    expect(terms.valueChangedByAnnex).toBe(true);
  });

  it('przywraca poprzednie/pierwotne wartości po usunięciu aneksu i obsługuje ZW z VAT', () => {
    const projectWithOne: Project = {
      id: 'p1',
      key: 'A001',
      name: 'Test ZW',
      description: '',
      priority: 'normal',
      status: 'active',
      startDate: '2026-01-10',
      contractDate: '2026-01-10',
      originalDueDate: '2026-03-10',
      dueDate: '2026-05-10',
      durationDays: 121,
      originalValueNet: 50000,
      projectValue: 60000,
      projectVatRate: 23,
      progress: 0,
      memberIds: [],
      color: '#3b82f6',
      contractAnnexes: [
        { id: 'a1', number: '1', date: '2026-02-01', newDueDate: '2026-05-10', newValueNet: 60000 },
      ],
    };

    const vatExemptTerms = computeEffectiveContractTerms(projectWithOne, { isVatExempt: true });
    expect(vatExemptTerms.effectiveValueGross).toBe(60000);

    const afterDelete = computeEffectiveContractTerms(
      { ...projectWithOne, contractAnnexes: [] },
      { isVatExempt: false }
    );
    expect(afterDelete.hasAnnexes).toBe(false);
    expect(afterDelete.effectiveDueDate).toBe('2026-03-10');
    expect(afterDelete.effectiveValueNet).toBe(50000);
    expect(afterDelete.effectiveValueGross).toBe(61500);
  });

  it('wykrywa niezgodność sumy aktywnych transz z obowiązującą kwotą umowy', () => {
    const warning = getContractTrancheMismatchWarning(120000, [
      { id: 't1', title: 'T1', amountNet: 50000, amountGross: 61500, isPaid: false, dueDate: '2026-03-01' },
      { id: 't2', title: 'T2', amountNet: 50000, amountGross: 61500, isPaid: false, dueDate: '2026-04-01' },
      { id: 't3', title: 'Pominięta', amountNet: 20000, amountGross: 24600, isPaid: false, dueDate: '2026-05-01', isSkipped: true },
    ]);
    expect(warning).not.toBeNull();
    expect(warning?.tranchesTotalNet).toBe(100000);
    expect(warning?.contractValueNet).toBe(120000);
    expect(warning?.diffNet).toBe(-20000);

    const ok = getContractTrancheMismatchWarning(100000, [
      { id: 't1', title: 'T1', amountNet: 40000, amountGross: 49200, isPaid: false, dueDate: '2026-03-01' },
      { id: 't2', title: 'T2', amountNet: 60000, amountGross: 73800, isPaid: false, dueDate: '2026-04-01' },
    ]);
    expect(ok).toBeNull();
  });
});

describe('P179 — walidacja aneksów umowy', () => {
  it('wymaga daty umowy, numeru, daty >= data umowy, terminu lub kwoty oraz unikalnego numeru', () => {
    expect(
      validateContractAnnexInput(
        { number: 'A1', date: '2026-03-01', newDueDate: '2026-05-01' },
        { contractDate: '' }
      ).ok
    ).toBe(false);

    expect(
      validateContractAnnexInput(
        { number: '', date: '2026-03-01', newDueDate: '2026-05-01' },
        { contractDate: '2026-02-01' }
      ).ok
    ).toBe(false);

    expect(
      validateContractAnnexInput(
        { number: 'A1', date: '2026-01-31', newDueDate: '2026-05-01' },
        { contractDate: '2026-02-01' }
      ).ok
    ).toBe(false);

    expect(
      validateContractAnnexInput(
        { number: 'A1', date: '2026-02-15', newDueDate: '2026-01-15' },
        { contractDate: '2026-02-01' }
      ).ok
    ).toBe(false);

    expect(
      validateContractAnnexInput(
        { number: 'A1', date: '2026-02-15' },
        { contractDate: '2026-02-01' }
      ).ok
    ).toBe(false);

    const dup = validateContractAnnexInput(
      { number: 'aneks 1', date: '2026-02-15', newDueDate: '2026-06-01' },
      {
        contractDate: '2026-02-01',
        existingAnnexes: [{ id: 'a1', number: 'Aneks 1', date: '2026-02-10', newDueDate: '2026-05-01' }],
      }
    );
    expect(dup.ok).toBe(false);

    // valueFromMilestones blokuje zmianę kwoty, ale pozwala na zmianę terminu
    expect(
      validateContractAnnexInput(
        { number: 'A2', date: '2026-02-15', newValueNet: 99999 },
        { contractDate: '2026-02-01', valueFromMilestones: true }
      ).ok
    ).toBe(false);
    expect(
      validateContractAnnexInput(
        { number: 'A2', date: '2026-02-15', newDueDate: '2026-07-01' },
        { contractDate: '2026-02-01', valueFromMilestones: true }
      ).ok
    ).toBe(true);

    // Więcej niż 2 miejsca po przecinku odrzucane
    expect(
      validateContractAnnexInput(
        { number: 'A3', date: '2026-02-15', newValueNet: 123.456 },
        { contractDate: '2026-02-01' }
      ).ok
    ).toBe(false);

    expect(
      validateContractAnnexesList(
        [{ id: '1', number: 'A1', date: '2026-02-10', newDueDate: '2026-06-01' }],
        { contractDate: '' }
      ).ok
    ).toBe(false);
  });

  it('wykrywa dotknięcie finansów i zachowuje newValueNet dla użytkownika bez finance.edit', () => {
    const prev: ContractAnnex[] = [
      { id: 'a1', number: 'A1', date: '2026-02-10', newDueDate: '2026-05-01', newValueNet: 120000 },
    ];
    expect(doesAnnexPatchTouchFinance(prev, [{ id: 'a1', number: 'A1-popr', date: '2026-02-10', newDueDate: '2026-05-15' }])).toBe(false);
    expect(doesAnnexPatchTouchFinance(prev, [{ id: 'a1', number: 'A1', date: '2026-02-10', newDueDate: '2026-05-15', newValueNet: 130000 }])).toBe(true);
    expect(doesAnnexPatchTouchFinance(prev, [])).toBe(true);
    expect(doesAnnexPatchTouchFinance(prev, [...prev, { id: 'a2', number: 'A2', date: '2026-03-01', newValueNet: 140000 }])).toBe(true);

    const preserved = preserveAnnexFinanceValues(prev, [
      { id: 'a1', number: 'A1-popr', date: '2026-02-10', newDueDate: '2026-05-15' },
    ]) as ContractAnnex[];
    expect(preserved[0].newValueNet).toBe(120000);
  });

  it('filterProjectForUser usuwa originalValueNet i newValueNet dla użytkownika bez finance.view', () => {
    const project = {
      id: 'p1',
      key: 'A001',
      name: 'Poufny',
      ownerId: 'admin-1',
      memberIds: ['member-1'],
      contractNumber: 'U/2026/01',
      contractDate: '2026-02-01',
      originalDueDate: '2026-04-30',
      originalValueNet: 100000,
      projectValue: 125000,
      contractAnnexes: [
        { id: 'a1', number: 'Aneks 1', date: '2026-03-01', newDueDate: '2026-06-30', newValueNet: 125000, notes: 'Przedłużenie' },
      ],
    };

    const filtered = filterProjectForUser(project, { id: 'member-1', role: 'member' });
    expect(filtered.contractNumber).toBe('U/2026/01');
    expect(filtered.contractDate).toBe('2026-02-01');
    expect(filtered.originalDueDate).toBe('2026-04-30');
    expect(filtered.originalValueNet).toBeUndefined();
    expect(filtered.projectValue).toBeUndefined();
    expect(filtered.contractAnnexes?.[0].number).toBe('Aneks 1');
    expect(filtered.contractAnnexes?.[0].newDueDate).toBe('2026-06-30');
    expect(filtered.contractAnnexes?.[0].newValueNet).toBeUndefined();
  });

  it('validateImportedState akceptuje poprawne pola umowy i odrzuca błędne aneksy', () => {
    const valid = validateImportedState({
      projects: [
        {
          id: 'p1',
          name: 'Import',
          contractNumber: 'U/2026/9',
          contractDate: '2026-01-15',
          originalDueDate: '2026-04-15',
          originalValueNet: 80000,
          contractAnnexes: [
            { id: 'anx-1', number: 'Aneks 1', date: '2026-02-15', newDueDate: '2026-05-15', newValueNet: 95000 },
          ],
        },
      ],
    });
    expect(valid.ok).toBe(true);

    const invalidDate = validateImportedState({
      projects: [{ id: 'p1', name: 'Bad', contractDate: '2026-02-31' }],
    });
    expect(invalidDate.ok).toBe(false);

    const dupNum = validateImportedState({
      projects: [
        {
          id: 'p1',
          name: 'Dup',
          contractDate: '2026-01-15',
          contractAnnexes: [
            { id: 'a1', number: 'A1', date: '2026-02-01', newDueDate: '2026-05-01' },
            { id: 'a2', number: 'a1', date: '2026-03-01', newDueDate: '2026-06-01' },
          ],
        },
      ],
    });
    expect(dupNum.ok).toBe(false);
  });
});

describe('P179 — API serwera: aneksy, uprawnienia, 409, kosz i przywracanie wartości', () => {
  let srv: Awaited<ReturnType<typeof startTestServer>> | null = null;

  afterEach(async () => {
    if (srv) {
      await srv.close();
      srv = null;
    }
  });

  it('przelicza warunki umowy, blokuje bezpośrednią edycję, chroni finanse (403), sprawdza rewizję (409) i przetrwa kosz', async () => {
    srv = await startTestServer();

    // Setup admin
    const setupRes = await fetch(`${srv.baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin P179',
        email: 'admin179@example.com',
        password: 'StrongPassword-2026!',
        department: 'Zarząd',
      }),
    });
    expect(setupRes.status).toBe(200);
    const adminCookie = extractSessionCookie(setupRes);

    // Pobierz firmę i utwórz użytkownika bez uprawnień finansowych (role: project_manager vs member z projects.edit)
    const memberRes = await fetch(`${srv.baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'Projektant P179',
        email: 'designer179@example.com',
        password: 'StrongPassword-2026!',
        role: 'developer',
        department: 'Projektowy',
      }),
    });
    expect(memberRes.status).toBe(200);
    const memberData = await memberRes.json();
    const memberId = memberData.user.id;

    const accessRes = await fetch(`${srv.baseUrl}/api/admin/users/${memberId}/access`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        permissionGrants: ['projects.edit'],
        permissionDenials: ['finance.view', 'finance.edit'],
      }),
    });
    expect(accessRes.status).toBe(200);

    // Zaloguj się jako projektant bez finance.view/finance.edit
    const memberLoginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'designer179@example.com', password: 'StrongPassword-2026!' }),
    });
    expect(memberLoginRes.status).toBe(200);
    const memberCookie = extractSessionCookie(memberLoginRes);

    // Utwórz projekt z umową i transzami sumującymi się do 100 000 PLN
    const stateRes = await fetch(`${srv.baseUrl}/api/state`, { headers: { Cookie: adminCookie } });
    const stateJson = await stateRes.json();
    const companyId = stateJson.state.companies?.[0]?.id;

    const createRes = await fetch(`${srv.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        ...(companyId ? { companyId } : {}),
        name: 'Projekt z umową P179',
        startDate: '2026-01-01',
        contractNumber: 'U/2026/179',
        contractDate: '2026-02-01',
        dueDate: '2026-04-30',
        projectValue: 100000,
        projectVatRate: 23,
        memberIds: [memberId],
        paymentTranches: [
          { id: 'tr-1', title: 'Zaliczka', amountNet: 40000, amountGross: 49200, isPaid: false, dueDate: '2026-02-15' },
          { id: 'tr-2', title: 'Końcowa', amountNet: 60000, amountGross: 73800, isPaid: false, dueDate: '2026-04-30' },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    const projectId = created.project.id;
    expect(created.project.startDate).toBe('2026-02-01');
    expect(created.project.contractNumber).toBe('U/2026/179');
    expect(created.project.durationDays).toBe(calculateInclusiveDurationDays('2026-02-01', '2026-04-30'));

    // Dodaj aneks zmieniający termin i kwotę -> serwer przelicza dueDate, durationDays, projectValue, projectValueGross i ostrzega o transzach
    const addAnnexRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'If-Match': String(created.project.revision),
      },
      body: JSON.stringify({
        contractAnnexes: [
          {
            id: 'anx-1',
            number: 'Aneks 1',
            date: '2026-03-01',
            newDueDate: '2026-06-30',
            newValueNet: 120000,
            notes: 'Rozszerzenie zakresu',
          },
        ],
      }),
    });
    expect(addAnnexRes.status).toBe(200);
    const afterAnnex1 = await addAnnexRes.json();
    expect(afterAnnex1.project.originalDueDate).toBe('2026-04-30');
    expect(afterAnnex1.project.dueDate).toBe('2026-06-30');
    expect(afterAnnex1.project.originalValueNet).toBe(100000);
    expect(afterAnnex1.project.projectValue).toBe(120000);
    expect(afterAnnex1.project.projectValueGross).toBe(147600);
    expect(afterAnnex1.warnings?.some((w: string) => w.includes('Suma aktywnych transz'))).toBe(true);

    // P184: bezpośrednia zmiana terminu z umowy (contractEndDate / contractDurationDays) przy istniejących aneksach -> 400
    const directContractDueRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ contractEndDate: '2026-12-31' }),
    });
    expect(directContractDueRes.status).toBe(400);

    const directContractDurRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ contractDurationDays: 500 }),
    });
    expect(directContractDurRes.status).toBe(400);

    // P184: termin końcowy harmonogramu (dueDate) jest oddzielnym polem i nie zmienia terminu z umowy
    const directDueRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ dueDate: '2026-12-31' }),
    });
    expect(directDueRes.status).toBe(200);
    const afterDirectDue = await directDueRes.json();
    expect(afterDirectDue.project.dueDate).toBe('2026-12-31');
    expect(afterDirectDue.project.contractEndDate).toBe('2026-06-30');

    // Przywróć termin harmonogramu do terminu z umowy dla dalszych asercji śledzenia aneksów
    const restoreDueRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ dueDate: '2026-06-30' }),
    });
    expect(restoreDueRes.status).toBe(200);

    const directValRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ projectValue: 999999 }),
    });
    expect(directValRes.status).toBe(400);

    // Stale expectedRevision -> 409
    const conflictRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        expectedRevision: 1,
        contractNumber: 'U/STALE',
      }),
    });
    expect(conflictRes.status).toBe(409);

    // Użytkownik bez finance.view/finance.edit nie widzi originalValueNet ani newValueNet
    const memberStateRes = await fetch(`${srv.baseUrl}/api/state`, {
      headers: { Cookie: memberCookie },
    });
    const memberState = await memberStateRes.json();
    const memberProject = memberState.state.projects.find((p: any) => p.id === projectId);
    expect(memberProject).toBeDefined();
    expect(memberProject.originalValueNet).toBeUndefined();
    expect(memberProject.projectValue).toBeUndefined();
    expect(memberProject.contractAnnexes[0].newDueDate).toBe('2026-06-30');
    expect(memberProject.contractAnnexes[0].newValueNet).toBeUndefined();

    // Użytkownik bez finance.edit dostaje 403 przy próbie zmiany newValueNet lub originalValueNet
    const unauthValRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
      body: JSON.stringify({ originalValueNet: 1 }),
    });
    expect(unauthValRes.status).toBe(403);

    const unauthAnnexValRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
      body: JSON.stringify({
        contractAnnexes: [
          {
            id: 'anx-1',
            number: 'Aneks 1',
            date: '2026-03-01',
            newDueDate: '2026-07-15',
            newValueNet: 1,
          },
        ],
      }),
    });
    expect(unauthAnnexValRes.status).toBe(403);

    // Projektant z projects.edit może zmienić sam termin aneksu i NIE kasuje zapisanej kwoty!
    const memberUpdateDueRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
      body: JSON.stringify({
        contractAnnexes: [
          {
            id: 'anx-1',
            number: 'Aneks 1',
            date: '2026-03-01',
            newDueDate: '2026-07-15',
          },
        ],
      }),
    });
    expect(memberUpdateDueRes.status).toBe(200);

    // Admin nadal widzi zachowaną kwotę 120 000 PLN i nowy termin 2026-07-15
    const checkAfterMember = await fetch(`${srv.baseUrl}/api/state`, {
      headers: { Cookie: adminCookie },
    });
    const checkJson = await checkAfterMember.json();
    const adminProj = checkJson.state.projects.find((p: any) => p.id === projectId);
    expect(adminProj.dueDate).toBe('2026-07-15');
    expect(adminProj.projectValue).toBe(120000);
    expect(adminProj.contractAnnexes[0].newValueNet).toBe(120000);

    // Kosz i przywrócenie projektu zachowują aneksy i wartości pierwotne
    const trashRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(trashRes.status).toBe(200);
    const trashListRes = await fetch(`${srv.baseUrl}/api/trash`, {
      headers: { Cookie: adminCookie },
    });
    const trashList = await trashListRes.json();
    const trashItem = trashList.items.find((it: any) => it.projectId === projectId);
    expect(trashItem).toBeDefined();

    const restoreRes = await fetch(`${srv.baseUrl}/api/trash/${trashItem.id}/restore`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(restoreRes.status).toBe(200);
    const restoredStateRes = await fetch(`${srv.baseUrl}/api/state`, {
      headers: { Cookie: adminCookie },
    });
    const restoredState = await restoredStateRes.json();
    const restoredProj = restoredState.state.projects.find((p: any) => p.id === projectId);
    expect(restoredProj.contractNumber).toBe('U/2026/179');
    expect(restoredProj.contractDate).toBe('2026-02-01');
    expect(restoredProj.originalDueDate).toBe('2026-04-30');
    expect(restoredProj.originalValueNet).toBe(100000);
    expect(restoredProj.contractAnnexes).toHaveLength(1);

    // Usunięcie wszystkich aneksów przywraca pierwotny termin i kwotę
    const clearAnnexRes = await fetch(`${srv.baseUrl}/api/projects/${projectId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ contractAnnexes: [] }),
    });
    expect(clearAnnexRes.status).toBe(200);
    const afterClear = await clearAnnexRes.json();
    expect(afterClear.project.dueDate).toBe('2026-04-30');
    expect(afterClear.project.projectValue).toBe(100000);
    expect(afterClear.project.projectValueGross).toBe(123000);
    expect(afterClear.project.contractAnnexes).toBeUndefined();
    expect(afterClear.project.originalDueDate).toBeUndefined();
    expect(afterClear.project.originalValueNet).toBeUndefined();
  });
});
