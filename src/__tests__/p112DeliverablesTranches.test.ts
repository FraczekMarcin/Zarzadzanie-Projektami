import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { createApp, type CreateAppOptions } from '../../server.js';
import type {
  Company,
  PaymentTranche,
  Project,
  ProjectDeliverable,
  Task,
  User,
} from '../types/index.js';
import {
  DELIVERABLE_LIMITS,
  clearOrphanedDeliverableTrancheLinks,
  copyTemplateDeliverablesToProject,
  getTrancheDeliverableStatus,
  getUnassignedDeliverables,
  normalizeDeliverable,
  suggestSubitemCopies,
  validateProjectDeliverables,
} from '../utils/deliverables.js';
import {
  buildFinancePatch,
  computeMilestonePaymentSummaries,
  computeProjectFinance,
  isPaymentOverdue,
  validateProjectFinanceFields,
} from '../utils/finance.js';
import {
  buildEconomyRows,
  computeEconomyTotals,
  computeEconomyTotalsByCompany,
  computeEconomyTypeAggregations,
  exportEconomyCsv,
  getProjectPaymentCandidates,
  getUpcomingUnscheduledPayments,
} from '../utils/economy.js';
import { normalizeStateStructure } from '../utils/stateStore.js';
import { restoreTrashEntry } from '../server/trash.js';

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
  const dataDir = overrides.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p112-'));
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
      name: 'Admin P112',
      email: 'admin.p112@pracownia.pl',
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

describe('Zadanie P112 – powiązanie elementów do odbioru z transzami, pominięcie transzy i ilość sugerowana', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('1. Ilość sugerowana (baseCopies i suggestSubitemCopies): priorytety, limity, ignorowanie bez podkategorii i brak wpływu na sumy', () => {
    expect(suggestSubitemCopies(null)).toBe(1);
    expect(
      suggestSubitemCopies({
        baseCopies: 6,
        subitems: [{ id: 's1', name: 'A', copies: 2, unit: 'egz.', isDone: false }],
      })
    ).toBe(6);
    expect(
      suggestSubitemCopies({
        subitems: [
          { id: 's1', name: 'A', copies: 2, unit: 'egz.', isDone: false },
          { id: 's2', name: 'B', copies: 5, unit: 'egz.', isDone: false },
        ],
      })
    ).toBe(5);
    expect(suggestSubitemCopies({ baseCopies: 5000, subitems: [] })).toBe(DELIVERABLE_LIMITS.copiesMax);

    // Brak podkategorii -> baseCopies jest ignorowane/pomijane przy normalizacji i walidacji
    const leafNorm = normalizeDeliverable({
      id: 'd1',
      name: 'PZT',
      copies: 4,
      baseCopies: 8,
      unit: 'egz.',
      isDone: false,
    });
    expect(leafNorm.baseCopies).toBeUndefined();
    expect(leafNorm.copies).toBe(4);

    // Błędne baseCopies (poza zakresem lub niecałkowite) odrzucane przez walidację
    const invalidZero = validateProjectDeliverables([
      { id: 'd1', name: 'PZT', copies: 2, baseCopies: 0, unit: 'egz.', isDone: false },
    ]);
    expect(invalidZero.ok).toBe(false);

    const invalidFloat = validateProjectDeliverables([
      {
        id: 'd1',
        name: 'PB',
        baseCopies: 2.5,
        unit: 'egz.',
        subitems: [{ id: 's1', name: 'A', copies: 2, unit: 'egz.', isDone: false }],
      },
    ]);
    expect(invalidFloat.ok).toBe(false);

    // Dodanie pierwszej podkategorii przechwytuje baseCopies z dotychczasowego copies
    const existingLeaf: ProjectDeliverable = {
      id: 'd1',
      name: 'Projekt budowlany',
      copies: 7,
      unit: 'egz.',
      isDone: false,
    };
    const withFirstSub = validateProjectDeliverables(
      [
        {
          id: 'd1',
          name: 'Projekt budowlany',
          copies: 1,
          unit: 'egz.',
          subitems: [{ id: 's1', name: 'Architektura', copies: 4, unit: 'egz.', isDone: false }],
        },
      ],
      { existingDeliverables: [existingLeaf] }
    );
    expect(withFirstSub.ok).toBe(true);
    if (withFirstSub.ok) {
      expect(withFirstSub.deliverables[0].baseCopies).toBe(7);
      // Suma pochodzi wyłącznie z podkategorii, baseCopies nie wchodzi do sumy
      expect(withFirstSub.deliverables[0].copies).toBe(4);

      // Edycja i usunięcie baseCopies
      const editedBase = validateProjectDeliverables(
        [
          {
            ...withFirstSub.deliverables[0],
            baseCopies: 10,
          },
        ],
        { existingDeliverables: withFirstSub.deliverables }
      );
      expect(editedBase.ok).toBe(true);
      if (editedBase.ok) {
        expect(editedBase.deliverables[0].baseCopies).toBe(10);
        const clearedBase = validateProjectDeliverables(
          [
            {
              id: 'd1',
              name: 'Projekt budowlany',
              unit: 'egz.',
              subitems: [{ id: 's1', name: 'Architektura', copies: 4, unit: 'egz.', isDone: false }],
            },
          ],
          { existingDeliverables: editedBase.deliverables }
        );
        expect(clearedBase.ok).toBe(true);
        if (clearedBase.ok) {
          expect(clearedBase.deliverables[0].baseCopies).toBeUndefined();
        }
      }
    }
  });

  it('2. Walidacja trancheId, status powiązań transzy i nieprzypisane elementy do odbioru', () => {
    // Odrzucenie trancheId na podkategorii
    const subTrancheRes = validateProjectDeliverables(
      [
        {
          id: 'd1',
          name: 'Projekt',
          unit: 'egz.',
          subitems: [
            { id: 's1', name: 'Drogowa', copies: 2, unit: 'egz.', isDone: false, trancheId: 't1' },
          ],
        },
      ],
      { validTrancheIds: ['t1'] }
    );
    expect(subTrancheRes.ok).toBe(false);

    // Odrzucenie nieistniejącego lub obcego trancheId
    const foreignTrancheRes = validateProjectDeliverables(
      [{ id: 'd1', name: 'Mapa', copies: 2, unit: 'egz.', isDone: false, trancheId: 'tr-other-project' }],
      { validTrancheIds: ['t1', 't2'] }
    );
    expect(foreignTrancheRes.ok).toBe(false);

    // Wiele elementów powiązanych z jedną transzą + element nieprzypisany
    const validRes = validateProjectDeliverables(
      [
        { id: 'd1', name: 'PZT', copies: 4, doneCopies: 4, isDone: true, trancheId: 't1' },
        {
          id: 'd2',
          name: 'PB',
          trancheId: 't1',
          subitems: [
            { id: 's1', name: 'Architektura', copies: 4, doneCopies: 2, isDone: false },
            { id: 's2', name: 'Konstrukcja', copies: 2, doneCopies: 2, isDone: true },
          ],
        },
        { id: 'd3', name: 'Operat wodnoprawny', copies: 2, doneCopies: 0, isDone: false },
      ],
      { validTrancheIds: ['t1', 't2'] }
    );
    expect(validRes.ok).toBe(true);
    if (!validRes.ok) return;

    const projectStub: Pick<Project, 'deliverables' | 'paymentTranches'> = {
      deliverables: validRes.deliverables,
      paymentTranches: [
        { id: 't1', title: 'Transza 1', amountNet: 5000, amountGross: 6150, isPaid: false },
        { id: 't2', title: 'Transza 2', amountNet: 3000, amountGross: 3690, isPaid: false },
      ],
    };

    const st1 = getTrancheDeliverableStatus(projectStub, 't1');
    expect(st1).toEqual({
      trancheId: 't1',
      itemCount: 2,
      doneItemCount: 1,
      copiesTotal: 10,
      copiesDone: 8,
      percent: 80,
      allDone: false,
      unfinishedNames: ['PB'],
    });

    const st2 = getTrancheDeliverableStatus(projectStub, 't2');
    expect(st2).toEqual({
      trancheId: 't2',
      itemCount: 0,
      doneItemCount: 0,
      copiesTotal: 0,
      copiesDone: 0,
      percent: 0,
      allDone: false,
      unfinishedNames: [],
    });

    const unassigned = getUnassignedDeliverables(projectStub);
    expect(unassigned.map((d) => d.id)).toEqual(['d3']);

    // Czyszczenie osieroconych powiązań po usunięciu transzy
    const cleaned = clearOrphanedDeliverableTrancheLinks(validRes.deliverables, ['t2']);
    expect(cleaned.every((d) => d.trancheId === undefined)).toBe(true);

    // Kopiowanie z szablonu nie tworzy osieroconych trancheId
    const fromTemplate = copyTemplateDeliverablesToProject([
      { id: 'td1', name: 'Szablonowy PZT', copies: 3, unit: 'egz.' },
    ]);
    expect(fromTemplate[0].trancheId).toBeUndefined();
  });

  it('3. Walidacja finansów (validateProjectFinanceFields, buildFinancePatch) dla isSkipped, skipReason i blokady skippedAt/skippedBy', () => {
    const baseTranche: PaymentTranche = {
      id: 't1',
      title: 'I rata',
      amountNet: 1000,
      amountGross: 1230,
      isPaid: false,
    };

    // Klient nie może ustawiać skippedAt ani skippedBy
    const clientSkippedAt = validateProjectFinanceFields({
      paymentTranches: [{ ...baseTranche, isSkipped: true, skippedAt: '2026-06-01T10:00:00Z' }],
    });
    expect(clientSkippedAt.ok).toBe(false);

    const clientSkippedBy = validateProjectFinanceFields({
      paymentTranches: [{ ...baseTranche, isSkipped: true, skippedBy: 'user-1' }],
    });
    expect(clientSkippedBy.ok).toBe(false);

    // Nie można pominąć opłaconej transzy
    const paidAndSkipped = validateProjectFinanceFields({
      paymentTranches: [{ ...baseTranche, isPaid: true, isSkipped: true }],
    });
    expect(paidAndSkipped.ok).toBe(false);

    // Zbyt długi skipReason (> 200 znaków) odrzucany
    const longReason = validateProjectFinanceFields({
      paymentTranches: [{ ...baseTranche, isSkipped: true, skipReason: 'X'.repeat(201) }],
    });
    expect(longReason.ok).toBe(false);

    // Poprawne isSkipped + skipReason
    const validSkip = validateProjectFinanceFields({
      paymentTranches: [{ ...baseTranche, isSkipped: true, skipReason: 'Rezygnacja z etapu II' }],
    });
    expect(validSkip.ok).toBe(true);

    // buildFinancePatch pomija skippedAt/skippedBy i nie wykrywa fałszywej zmiany przy niezmienionej transzy
    const serverProject: Project = {
      id: 'p1',
      key: '2026-A-001',
      name: 'Test',
      description: '',
      priority: 'normal',
      status: 'active',
      startDate: '2026-01-01',
      dueDate: '2026-12-31',
      durationDays: 365,
      progress: 0,
      memberIds: ['u1'],
      color: '#3b82f6',
      projectValue: 2000,
      projectValueGross: 2460,
      projectVatRate: 23,
      paymentTranches: [
        {
          ...baseTranche,
          isSkipped: true,
          skippedAt: '2026-06-01T10:00:00.000Z',
          skippedBy: 'u1',
          skipReason: 'Wycofano',
        },
      ],
    };
    const unchangedPatch = buildFinancePatch(serverProject, {
      ...serverProject,
      projectValue: 2500,
    });
    expect(unchangedPatch.projectValue).toBe(2500);
    expect(unchangedPatch.paymentTranches).toBeUndefined();

    const modifiedPatch = buildFinancePatch(serverProject, {
      ...serverProject,
      paymentTranches: [
        {
          ...serverProject.paymentTranches![0],
          skipReason: 'Zmieniony powód',
        },
      ],
    });
    expect(modifiedPatch.paymentTranches).toHaveLength(1);
    expect(modifiedPatch.paymentTranches![0].skippedAt).toBeUndefined();
    expect(modifiedPatch.paymentTranches![0].skippedBy).toBeUndefined();
    expect(modifiedPatch.paymentTranches![0].skipReason).toBe('Zmieniony powód');
  });

  it('4. Obliczenia computeProjectFinance i economy.ts dla pominiętych transz (VAT payer, ZW, wszystkie pominięte, regresja)', () => {
    const vatCompany: Company = {
      id: 'c-vat',
      name: 'Biuro VAT Sp. z o.o.',
      letter: 'A',
      isActive: true,
      vatPayer: true,
    };
    const zwCompany: Company = {
      id: 'c-zw',
      name: 'Pracownia ZW',
      letter: 'B',
      isActive: true,
      vatPayer: false,
      vatExemptionBasis: 'Art. 113 ust. 1',
    };

    const projectVat: Project = {
      id: 'p-vat',
      key: '2026-A-010',
      companyId: 'c-vat',
      name: 'Obwodnica',
      description: '',
      priority: 'normal',
      status: 'active',
      startDate: '2026-01-01',
      dueDate: '2026-12-31',
      durationDays: 365,
      progress: 10,
      memberIds: ['u1'],
      color: '#3b82f6',
      projectValue: 10000.1,
      projectValueGross: 12300.12,
      projectVatRate: 23,
      costs: [
        {
          id: 'c1',
          projectId: 'p-vat',
          title: 'Geodezja',
          category: 'mapa',
          amountNet: 2000.05,
          amountGross: 2460.06,
          date: '2026-03-01',
          status: 'planned',
        },
      ],
      paymentTranches: [
        {
          id: 't1',
          title: 'Zaliczka',
          amountNet: 4000.04,
          amountGross: 4920.05,
          dueDate: '2026-04-01',
          isPaid: true,
          paidAt: '2026-03-29',
        },
        {
          id: 't2',
          title: 'Etap wycofany (zaległy termin)',
          amountNet: 3000.03,
          amountGross: 3690.04,
          dueDate: '2026-02-01',
          isPaid: false,
          isSkipped: true,
          skipReason: 'Anulowano część zakresu',
        },
        {
          id: 't3',
          title: 'Odbiór końcowy',
          amountNet: 3000.03,
          amountGross: 3690.04,
          dueDate: '2026-08-15',
          isPaid: false,
        },
      ],
    };

    const sumVat = computeProjectFinance(projectVat, vatCompany, { todayIso: '2026-05-01' });
    expect(sumVat.totalRevenueNet).toBe(10000.1);
    expect(sumVat.totalRevenueGross).toBe(12300.12);
    expect(sumVat.skippedTranchesCount).toBe(1);
    expect(sumVat.skippedTranchesNet).toBe(3000.03);
    expect(sumVat.skippedTranchesGross).toBe(3690.04);
    expect(sumVat.effectiveRevenueNet).toBe(7000.07);
    expect(sumVat.effectiveRevenueGross).toBe(8610.08);
    expect(sumVat.profitNet).toBe(5000.02);
    expect(sumVat.profitGross).toBe(6150.02);
    expect(sumVat.tranchesTotalNet).toBe(7000.07);
    expect(sumVat.tranchesTotalGross).toBe(8610.09);
    expect(sumVat.tranchesPaidNet).toBe(4000.04);
    expect(sumVat.tranchesRemainingNet).toBe(3000.03);
    expect(sumVat.tranchesExceedProjectValue).toBe(false);
    expect(sumVat.expectedInflowNet).toBe(3000.03);
    expect(sumVat.expectedInflowGross).toBe(3690.04);
    expect(sumVat.unpaidRevenueNet).toBe(3000.03);
    // Zaległa pominięta transza z 2026-02-01 NIE wchodzi do nextPaymentDate
    expect(sumVat.nextPaymentDate).toBe('2026-08-15');
    expect(isPaymentOverdue('2026-02-01', false, '2026-05-01', true)).toBe(false);
    expect(isPaymentOverdue('2026-02-01', false, '2026-05-01', false)).toBe(true);

    // Regresja: przy wartościach przekraczających tylko z pominiętą transzą tranchesExceedProjectValue == false
    const exceedCheck = computeProjectFinance(
      {
        ...projectVat,
        projectValue: 8000,
        projectValueGross: 9840,
        paymentTranches: [
          { id: 'ta', title: 'A', amountNet: 6000, amountGross: 7380, isPaid: false },
          { id: 'tb', title: 'B', amountNet: 4000, amountGross: 4920, isPaid: false, isSkipped: true },
        ],
      },
      vatCompany
    );
    expect(exceedCheck.tranchesExceedProjectValue).toBe(false);

    // Firma ZW (vatPayer === false): brutto = netto, nawet jeśli transza ma zapisany stary projectVatRate=23
    const sumZw = computeProjectFinance(
      {
        ...projectVat,
        projectValue: 5000,
        projectValueGross: 6150,
        projectVatRate: 23,
        costs: [
          {
            id: 'c1',
            projectId: 'p-vat',
            title: 'Koszt ZW',
            category: 'inne',
            amountNet: 1000,
            amountGross: 1230,
            date: '2026-03-01',
            status: 'planned',
          },
        ],
        paymentTranches: [
          { id: 't1', title: 'A', amountNet: 3000, amountGross: 3690, isPaid: false },
          { id: 't2', title: 'B', amountNet: 2000, amountGross: 2460, isPaid: false, isSkipped: true },
        ],
      },
      zwCompany
    );
    expect(sumZw.isVatExempt).toBe(true);
    expect(sumZw.skippedTranchesNet).toBe(2000);
    expect(sumZw.skippedTranchesGross).toBe(2000);
    expect(sumZw.effectiveRevenueNet).toBe(3000);
    expect(sumZw.effectiveRevenueGross).toBe(3000);
    expect(sumZw.profitNet).toBe(1770); // 3000 - 1230 (koszt brutto w ZW)
    expect(sumZw.profitGross).toBe(1770);

    // Wszystkie transze pominięte -> effectiveRevenueNet = 0, marginPercent = 0
    const allSkipped = computeProjectFinance(
      {
        ...projectVat,
        projectValue: 5000,
        projectValueGross: 6150,
        costs: [
          {
            id: 'c1',
            projectId: 'p-vat',
            title: 'Koszt',
            category: 'inne',
            amountNet: 1000,
            amountGross: 1230,
            date: '2026-03-01',
            status: 'planned',
          },
        ],
        paymentTranches: [
          { id: 't1', title: 'A', amountNet: 5000, amountGross: 6150, isPaid: false, isSkipped: true },
        ],
      },
      vatCompany
    );
    expect(allSkipped.effectiveRevenueNet).toBe(0);
    expect(allSkipped.profitNet).toBe(-1000);
    expect(allSkipped.marginPercent).toBe(0);
    expect(allSkipped.expectedInflowNet).toBe(0);
    expect(allSkipped.nextPaymentDate).toBeNull();

    // Regresja: projekt bez pominiętych transz
    const noSkipped = computeProjectFinance(
      {
        ...projectVat,
        paymentTranches: [projectVat.paymentTranches![0], projectVat.paymentTranches![2]],
      },
      vatCompany,
      { todayIso: '2026-05-01' }
    );
    expect(noSkipped.skippedTranchesCount).toBe(0);
    expect(noSkipped.skippedTranchesNet).toBe(0);
    expect(noSkipped.effectiveRevenueNet).toBe(noSkipped.totalRevenueNet);
    expect(noSkipped.effectiveRevenueGross).toBe(noSkipped.totalRevenueGross);

    // computeMilestonePaymentSummaries pomija transze isSkipped
    const msSummaries = computeMilestonePaymentSummaries(
      {
        projectVatRate: 23,
        milestones: [
          {
            id: 'm1',
            name: 'Etap 1',
            amountNet: 3000.03,
            amountGross: 3690.04,
            isAccepted: false,
            source: 'manual',
          },
        ],
        paymentTranches: projectVat.paymentTranches,
      },
      vatCompany
    );
    expect(msSummaries[0].linkedTranches).toHaveLength(0);

    // economy.ts: buildEconomyRows, agregacje, CSV, kandydaci płatności
    const adminUser = { id: 'u-admin', role: 'admin' as const };
    const ecoRows = buildEconomyRows([projectVat], [vatCompany], adminUser, '2026-05-01');
    expect(ecoRows[0].valueNet).toBe(7000.07);
    expect(ecoRows[0].valueGross).toBe(8610.08);
    expect(ecoRows[0].balanceNet).toBe(5000.02);
    expect(ecoRows[0].nextPaymentDate).toBe('2026-08-15');
    expect(ecoRows[0].isNextPaymentOverdue).toBe(false);

    const totals = computeEconomyTotals(ecoRows);
    expect(totals.valueNet).toBe(7000.07);
    expect(totals.balanceNet).toBe(5000.02);

    const byCompany = computeEconomyTotalsByCompany(ecoRows, [vatCompany], '2026-05-01');
    expect(byCompany.total.valueNet).toBe(7000.07);
    expect(byCompany.total.balanceNet).toBe(5000.02);

    const byType = computeEconomyTypeAggregations(ecoRows);
    expect(byType[0].valueNet).toBe(7000.07);
    expect(byType[0].balanceNet).toBe(5000.02);

    const csv = exportEconomyCsv(ecoRows, 'net', undefined, undefined, [vatCompany]);
    expect(csv).toContain('Pominięte transze netto');
    expect(csv).toContain('3000,03');
    expect(csv).toContain('7000,07');
    expect(csv).toContain('5000,02');
    expect(csv).not.toContain('2026-02-01');

    const candidates = getProjectPaymentCandidates(projectVat, new Map<string, Task>(), vatCompany);
    expect(candidates.some((c) => c.itemId === 't2')).toBe(false);
    expect(candidates.some((c) => c.itemId === 't3')).toBe(true);

    const upcoming = getUpcomingUnscheduledPayments(
      [projectVat],
      new Map<string, Task>(),
      adminUser,
      '2026-01-01',
      [vatCompany]
    );
    expect(upcoming.some((c) => c.itemId === 't2')).toBe(false);
  });

  it('5. Integracja API: baseCopies, zapis do 20 podkategorii w 1 PATCH, trancheId, usuwanie transzy, pominięcie z uprawnieniami/zadaniami/ostrzeżeniami/audytem', async () => {
    ctx = await startServer();
    const { baseUrl } = ctx;
    const admin = await setupAdmin(baseUrl);
    const pmOwner = await createAndLoginUser(baseUrl, admin.cookie, {
      name: 'PM Właściciel',
      email: 'pm.owner@pracownia.pl',
      role: 'project_manager',
    });
    const pmOther = await createAndLoginUser(baseUrl, admin.cookie, {
      name: 'PM Inny',
      email: 'pm.other@pracownia.pl',
      role: 'project_manager',
    });
    const devUser = await createAndLoginUser(baseUrl, admin.cookie, {
      name: 'Projektant Dev',
      email: 'dev.p112@pracownia.pl',
      role: 'developer',
    });

    // Utwórz projekt A (właściciel: pmOwner) oraz projekt B (inna transza)
    const createARes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        name: 'Projekt P112 Główny',
        ownerId: pmOwner.user.id,
        memberIds: [pmOwner.user.id, devUser.user.id],
        projectValue: 10000,
        projectValueGross: 12300,
        projectVatRate: 23,
        paymentTranches: [
          { id: 'tr-a1', title: 'Rata 1', amountNet: 4000, amountGross: 4920, isPaid: true, paidAt: '2026-04-01' },
          { id: 'tr-a2', title: 'Rata 2', amountNet: 3000, amountGross: 3690, dueDate: '2026-07-01', isPaid: false },
          { id: 'tr-a3', title: 'Rata 3', amountNet: 3000, amountGross: 3690, dueDate: '2026-09-01', isPaid: false },
        ],
        deliverables: [
          { id: 'del-leaf', name: 'Projekt koncepcyjny', copies: 5, unit: 'egz.', isDone: false },
        ],
      }),
    });
    expect(createARes.status).toBe(201);
    const createdA = await createARes.json();
    let projectA: Project = createdA.project;

    const createBRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        name: 'Projekt P112 Obcy',
        paymentTranches: [
          { id: 'tr-foreign', title: 'Obca transza', amountNet: 1000, amountGross: 1230, isPaid: false },
        ],
      }),
    });
    expect(createBRes.status).toBe(201);

    // (a) Próba powiązania elementu z transzą innego projektu -> 400
    const badLinkRes = await fetch(`${baseUrl}/api/projects/${projectA.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'If-Match': String(projectA.revision),
      },
      body: JSON.stringify({
        deliverables: [
          { id: 'del-leaf', name: 'Projekt koncepcyjny', copies: 5, unit: 'egz.', isDone: false, trancheId: 'tr-foreign' },
        ],
      }),
    });
    expect(badLinkRes.status).toBe(400);

    // (b) Dodanie 20 podkategorii naraz w 1 PATCH przechwytuje baseCopies=5 oraz zapisuje powiązanie z tr-a2 i tr-a3
    const twentySubitems = Array.from({ length: 20 }, (_, i) => ({
      id: `sub-${i + 1}`,
      name: `Branża ${i + 1}`,
      copies: i === 0 ? 3 : 2,
      unit: 'egz.',
      isDone: false,
    }));
    const linkAndSubRes = await fetch(`${baseUrl}/api/projects/${projectA.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'If-Match': String(projectA.revision),
      },
      body: JSON.stringify({
        deliverables: [
          {
            id: 'del-leaf',
            name: 'Projekt koncepcyjny',
            copies: 5,
            unit: 'egz.',
            trancheId: 'tr-a2',
            subitems: twentySubitems,
          },
          {
            id: 'del-2',
            name: 'Operat',
            copies: 2,
            unit: 'egz.',
            isDone: false,
            trancheId: 'tr-a3',
          },
        ],
      }),
    });
    expect(linkAndSubRes.status).toBe(200);
    projectA = (await linkAndSubRes.json()).project;
    expect(projectA.deliverables![0].baseCopies).toBe(5);
    expect(projectA.deliverables![0].subitems).toHaveLength(20);
    expect(projectA.deliverables![0].trancheId).toBe('tr-a2');
    expect(projectA.deliverables![1].trancheId).toBe('tr-a3');

    // (b2) Szybka aktualizacja postępu zachowuje trancheId i baseCopies
    const quickRes = await fetch(
      `${baseUrl}/api/projects/${projectA.id}/deliverables/del-leaf`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: devUser.cookie,
          'If-Match': String(projectA.revision),
        },
        body: JSON.stringify({ subitemId: 'sub-1', doneCopies: 2 }),
      }
    );
    expect(quickRes.status).toBe(200);
    const quickProject = (await quickRes.json()).project as Project;
    expect(quickProject.deliverables![0].baseCopies).toBe(5);
    expect(quickProject.deliverables![0].trancheId).toBe('tr-a2');
    expect(quickProject.deliverables![0].subitems![0].doneCopies).toBe(2);
    projectA = {
      ...projectA,
      revision: quickProject.revision,
      deliverables: quickProject.deliverables,
    };

    // (b3) 21 podkategorii -> 400
    const twentyOneRes = await fetch(`${baseUrl}/api/projects/${projectA.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'If-Match': String(projectA.revision),
      },
      body: JSON.stringify({
        deliverables: [
          {
            id: 'del-leaf',
            name: 'Projekt koncepcyjny',
            unit: 'egz.',
            subitems: [
              ...twentySubitems,
              { id: 'sub-21', name: 'Nadmiarowa', copies: 1, unit: 'egz.', isDone: false },
            ],
          },
        ],
      }),
    });
    expect(twentyOneRes.status).toBe(400);

    // (c) Utwórz zadanie w harmonogramie i podepnij pod tr-a2 (scheduledTaskId)
    const taskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        projectId: projectA.id,
        title: 'Płatność Rata 2',
        startDate: '2026-07-01',
        dueDate: '2026-07-01',
        durationDays: 1,
        type: 'rysunek',
        priority: 'normal',
        status: 'to_do',
      }),
    });
    expect(taskRes.status).toBe(201);
    const createdTask = (await taskRes.json()).task as Task;

    const attachTaskRes = await fetch(`${baseUrl}/api/projects/${projectA.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: pmOwner.cookie,
        'If-Match': String(projectA.revision),
      },
      body: JSON.stringify({
        paymentTranches: projectA.paymentTranches!.map((t) =>
          t.id === 'tr-a2' ? { ...t, scheduledTaskId: createdTask.id } : t
        ),
      }),
    });
    expect(attachTaskRes.status).toBe(200);
    projectA = (await attachTaskRes.json()).project;

    // (d) Uprawnienia pominięcia transzy: devUser i obcy PM dostają 403
    const devSkipRes = await fetch(`${baseUrl}/api/projects/${projectA.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: devUser.cookie,
        'If-Match': String(projectA.revision),
      },
      body: JSON.stringify({
        paymentTranches: projectA.paymentTranches!.map((t) =>
          t.id === 'tr-a2' ? { ...t, isSkipped: true } : t
        ),
      }),
    });
    expect(devSkipRes.status).toBe(403);

    const otherPmSkipRes = await fetch(`${baseUrl}/api/projects/${projectA.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: pmOther.cookie,
        'If-Match': String(projectA.revision),
      },
      body: JSON.stringify({
        paymentTranches: projectA.paymentTranches!.map((t) =>
          t.id === 'tr-a2' ? { ...t, isSkipped: true } : t
        ),
      }),
    });
    expect(otherPmSkipRes.status).toBe(403);

    // (e) Próba pominięcia opłaconej transzy tr-a1 -> 400
    const skipPaidRes = await fetch(`${baseUrl}/api/projects/${projectA.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: pmOwner.cookie,
        'If-Match': String(projectA.revision),
      },
      body: JSON.stringify({
        paymentTranches: projectA.paymentTranches!.map((t) =>
          t.id === 'tr-a1' ? { ...t, isSkipped: true } : t
        ),
      }),
    });
    expect(skipPaidRes.status).toBe(400);

    // (f) Próba ręcznego ustawienia skippedAt/skippedBy -> 400
    const spoofSkippedAtRes = await fetch(`${baseUrl}/api/projects/${projectA.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: pmOwner.cookie,
        'If-Match': String(projectA.revision),
      },
      body: JSON.stringify({
        paymentTranches: projectA.paymentTranches!.map((t) =>
          t.id === 'tr-a2' ? { ...t, isSkipped: true, skippedAt: '2020-01-01T00:00:00Z' } : t
        ),
      }),
    });
    expect(spoofSkippedAtRes.status).toBe(400);

    // (g) Pominięcie transzy tr-a2 (z powiązanym zadaniem i elementem do odbioru) przez właściciela
    const skipPatch = buildFinancePatch(projectA, {
      ...projectA,
      paymentTranches: projectA.paymentTranches!.map((t) =>
        t.id === 'tr-a2' ? { ...t, isSkipped: true, skipReason: 'Etap wstrzymany' } : t
      ),
    });
    const skipOkRes = await fetch(`${baseUrl}/api/projects/${projectA.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: pmOwner.cookie,
        'If-Match': String(projectA.revision),
      },
      body: JSON.stringify(skipPatch),
    });
    expect(skipOkRes.status).toBe(200);
    const skipData = await skipOkRes.json();
    projectA = skipData.project;
    expect(Array.isArray(skipData.warnings)).toBe(true);
    expect(skipData.warnings).toContain('Pominięto transzę z powiązanym zadaniem w harmonogramie');
    expect(skipData.warnings.some((w: string) => w.includes('elementami do odbioru'))).toBe(true);

    const skippedTranche = projectA.paymentTranches!.find((t) => t.id === 'tr-a2')!;
    expect(skippedTranche.isSkipped).toBe(true);
    expect(skippedTranche.skipReason).toBe('Etap wstrzymany');
    expect(typeof skippedTranche.skippedAt).toBe('string');
    expect(skippedTranche.skippedBy).toBe(pmOwner.user.id);

    // Zadanie w harmonogramie NIE zostało usunięte
    const stateAfterSkip = await (
      await fetch(`${baseUrl}/api/state`, { headers: { Cookie: admin.cookie } })
    ).json();
    expect(stateAfterSkip.state.tasks.some((t: Task) => t.id === createdTask.id)).toBe(true);
    expect(
      stateAfterSkip.state.activityLogs.some(
        (l: any) => l.projectId === projectA.id && String(l.action).includes('pominął transzę')
      )
    ).toBe(true);

    // Audyt bezpieczeństwa finance_changed zapisany
    const secEventsRes = await fetch(`${baseUrl}/api/security/events?event=finance_changed`, {
      headers: { Cookie: admin.cookie },
    });
    expect(secEventsRes.status).toBe(200);
    const secEventsData = await secEventsRes.json();
    expect(
      (secEventsData.events || []).some((ev: any) => ev.details?.projectId === projectA.id)
    ).toBe(true);

    // (h) Cofnięcie pominięcia czyści skippedAt, skippedBy, skipReason i zapisuje log
    const unskipPatch = buildFinancePatch(projectA, {
      ...projectA,
      paymentTranches: projectA.paymentTranches!.map((t) =>
        t.id === 'tr-a2' ? { ...t, isSkipped: false } : t
      ),
    });
    const unskipRes = await fetch(`${baseUrl}/api/projects/${projectA.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: pmOwner.cookie,
        'If-Match': String(projectA.revision),
      },
      body: JSON.stringify(unskipPatch),
    });
    expect(unskipRes.status).toBe(200);
    projectA = (await unskipRes.json()).project;
    const restoredTranche = projectA.paymentTranches!.find((t) => t.id === 'tr-a2')!;
    expect(restoredTranche.isSkipped).toBeUndefined();
    expect(restoredTranche.skippedAt).toBeUndefined();
    expect(restoredTranche.skippedBy).toBeUndefined();
    expect(restoredTranche.skipReason).toBeUndefined();

    // (i) Konflikt wersji If-Match (409) po usunięciu transzy nieaktualną rewizją
    const conflictRes = await fetch(`${baseUrl}/api/projects/${projectA.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'If-Match': String((projectA.revision || 1) - 1),
      },
      body: JSON.stringify({
        paymentTranches: projectA.paymentTranches!.filter((t) => t.id !== 'tr-a3'),
      }),
    });
    expect(conflictRes.status).toBe(409);

    // (j) Usunięcie transzy tr-a3 czyści trancheId na powiązanym elemencie del-2 po stronie serwera
    const deleteTrancheRes = await fetch(`${baseUrl}/api/projects/${projectA.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'If-Match': String(projectA.revision),
      },
      body: JSON.stringify({
        paymentTranches: projectA.paymentTranches!.filter((t) => t.id !== 'tr-a3'),
      }),
    });
    expect(deleteTrancheRes.status).toBe(200);
    projectA = (await deleteTrancheRes.json()).project;
    expect(projectA.deliverables!.find((d) => d.id === 'del-leaf')!.trancheId).toBe('tr-a2');
    expect(projectA.deliverables!.find((d) => d.id === 'del-2')!.trancheId).toBeUndefined();
  });

  it('6. Import POST /api/state, normalizeStateStructure oraz restoreTrashEntry czyszczą osierocone trancheId i zachowują poprawne', async () => {
    // normalizeStateStructure
    const normalized = normalizeStateStructure({
      revision: 1,
      projects: [
        {
          id: 'p1',
          key: '2026-A-001',
          name: 'Import',
          paymentTranches: [{ id: 'tr-1', title: 'R1', amountNet: 100, amountGross: 123, isPaid: false }],
          deliverables: [
            { id: 'd1', name: 'Ok', copies: 1, unit: 'egz.', isDone: false, trancheId: 'tr-1' },
            { id: 'd2', name: 'Sierota', copies: 1, unit: 'egz.', isDone: false, trancheId: 'tr-missing' },
          ],
        },
      ],
      tasks: [],
    });
    expect(normalized.projects[0].deliverables[0].trancheId).toBe('tr-1');
    expect(normalized.projects[0].deliverables[1].trancheId).toBeUndefined();

    // restoreTrashEntry
    const trashState: any = {
      projects: [],
      tasks: [],
      comments: [],
      activityLogs: [],
      trash: [
        {
          id: 'trash-1',
          type: 'project',
          projectId: 'p-trash',
          payload: {
            project: {
              id: 'p-trash',
              key: '2026-A-009',
              name: 'Z kosza',
              paymentTranches: [{ id: 'tr-valid', title: 'R', amountNet: 500, amountGross: 615, isPaid: false }],
              deliverables: [
                { id: 'd1', name: 'A', copies: 1, unit: 'egz.', isDone: false, trancheId: 'tr-valid' },
                { id: 'd2', name: 'B', copies: 1, unit: 'egz.', isDone: false, trancheId: 'tr-gone' },
              ],
            },
            tasks: [],
            comments: [],
          },
        },
      ],
    };
    const restoreRes = restoreTrashEntry(trashState, 'trash-1', { id: 'admin', role: 'admin', name: 'Admin' });
    expect(restoreRes.ok).toBe(true);
    expect(trashState.projects[0].deliverables[0].trancheId).toBe('tr-valid');
    expect(trashState.projects[0].deliverables[1].trancheId).toBeUndefined();

    // POST /api/state import
    ctx = await startServer();
    const admin = await setupAdmin(ctx.baseUrl);
    const stateBefore = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: admin.cookie } })
    ).json();
    const importRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'If-Match': String(stateBefore.state.revision),
      },
      body: JSON.stringify({
        projects: [
          {
            id: 'p-imp',
            key: '2026-A-099',
            name: 'Zaimportowany',
            description: '',
            priority: 'normal',
            status: 'active',
            startDate: '2026-01-01',
            dueDate: '2026-12-31',
            durationDays: 365,
            progress: 0,
            memberIds: [admin.user.id],
            color: '#3b82f6',
            paymentTranches: [
              { id: 'tr-keep', title: 'Rata', amountNet: 1000, amountGross: 1230, isPaid: false },
            ],
            deliverables: [
              { id: 'd-keep', name: 'Zostaje', copies: 2, unit: 'egz.', isDone: false, trancheId: 'tr-keep' },
              { id: 'd-drop', name: 'Sierota', copies: 2, unit: 'egz.', isDone: false, trancheId: 'tr-other' },
            ],
          },
        ],
        tasks: [],
        comments: [],
        activityLogs: [],
      }),
    });
    expect(importRes.status).toBe(200);
    const afterImport = await (
      await fetch(`${ctx.baseUrl}/api/state`, { headers: { Cookie: admin.cookie } })
    ).json();
    const impProj = afterImport.state.projects.find((p: Project) => p.id === 'p-imp') as Project;
    expect(impProj.deliverables![0].trancheId).toBe('tr-keep');
    expect(impProj.deliverables![1].trancheId).toBeUndefined();
  });
});
