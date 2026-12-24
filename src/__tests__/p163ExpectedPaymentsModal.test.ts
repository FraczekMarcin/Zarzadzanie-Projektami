import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Company, Project, User } from '../types/index.js';
import {
  buildEconomyRows,
  buildExpectedPaymentsBreakdown,
  computeEconomyTotals,
  filterEconomyRows,
  formatPln,
  formatSignedPln,
} from '../utils/economy.js';
import { ExpectedPaymentsBreakdownModal } from '../components/ExpectedPaymentsBreakdownModal.js';

const compVat: Company = {
  id: 'c-vat',
  name: 'Alfa VAT',
  letter: 'A',
  isActive: true,
  vatPayer: true,
};

const compZw: Company = {
  id: 'c-zw',
  name: 'Beta ZW',
  letter: 'B',
  isActive: true,
  vatPayer: false,
};

const adminUser = { id: 'u-admin', role: 'admin' } as User;

const projVat = {
  id: 'p-vat',
  key: '2026-01',
  name: 'Budynek Alfa',
  companyId: 'c-vat',
  status: 'active',
  startDate: '2026-01-01',
  dueDate: '2026-12-31',
  projectValue: 20_000,
  projectVatRate: 23,
  milestones: [
    {
      id: 'ms-1',
      name: 'Odbiór I',
      amountNet: 4_000,
      plannedAcceptanceDate: '2026-09-10',
      isAccepted: false,
    },
  ],
  paymentTranches: [
    {
      id: 'tr-dated',
      title: 'Transza z terminem',
      amountNet: 5_000,
      amountGross: 6_150,
      dueDate: '2026-11-20',
      isPaid: false,
    },
    {
      id: 'tr-partial',
      title: 'Transza częściowo opłacona',
      amountNet: 3_000,
      amountGross: 3_690,
      paidAmount: 1_000,
      dueDate: '2026-07-05',
      isPaid: false,
    },
    {
      id: 'tr-ms',
      title: 'Transza z terminem odbioru',
      amountNet: 4_000,
      amountGross: 4_920,
      milestoneId: 'ms-1',
      isPaid: false,
    },
    {
      id: 'tr-nodate',
      title: 'Transza bez terminu',
      amountNet: 1_200,
      amountGross: 1_476,
      isPaid: false,
    },
    {
      id: 'tr-paid',
      title: 'Transza zapłacona',
      amountNet: 2_000,
      amountGross: 2_460,
      dueDate: '2026-02-01',
      isPaid: true,
    },
    {
      id: 'tr-skip',
      title: 'Transza pominięta',
      amountNet: 1_500,
      amountGross: 1_845,
      dueDate: '2026-06-01',
      isPaid: false,
      isSkipped: true,
    },
  ],
  quotations: [
    {
      id: 'q-rev-dated',
      title: 'Wycena przychodowa z terminem',
      type: 'przychod',
      isSelected: true,
      quantity: 1,
      unit: 'kpl',
      unitPriceNet: 1_000,
      vatRate: 23,
      totalNet: 1_000,
      totalGross: 1_230,
      status: 'accepted',
      dueDate: '2026-10-15',
      isPaid: false,
    },
    {
      id: 'q-rev-nodate',
      title: 'Wycena przychodowa bez terminu',
      type: 'przychod',
      isSelected: true,
      quantity: 1,
      unit: 'kpl',
      unitPriceNet: 700,
      vatRate: 23,
      totalNet: 700,
      totalGross: 861,
      status: 'accepted',
      isPaid: false,
    },
    {
      id: 'q-rev-unselected',
      title: 'Wycena niewybrana',
      type: 'przychod',
      isSelected: false,
      quantity: 1,
      unit: 'kpl',
      unitPriceNet: 999,
      vatRate: 23,
      totalNet: 999,
      totalGross: 1_228.77,
      status: 'draft',
      dueDate: '2026-08-01',
      isPaid: false,
    },
    {
      id: 'q-cost-unlinked',
      title: 'Wycena kosztowa niepowiązana',
      type: 'koszt',
      isSelected: true,
      quantity: 1,
      unit: 'kpl',
      unitPriceNet: 800,
      vatRate: 23,
      totalNet: 800,
      totalGross: 984,
      status: 'accepted',
      dueDate: '2026-08-20',
      isPaid: false,
    },
    {
      id: 'q-cost-linked',
      title: 'Wycena kosztowa powiązana',
      type: 'koszt',
      isSelected: true,
      quantity: 1,
      unit: 'kpl',
      unitPriceNet: 500,
      vatRate: 23,
      totalNet: 500,
      totalGross: 615,
      status: 'accepted',
      dueDate: '2026-08-25',
      linkedCostId: 'c-dated',
      isPaid: false,
    },
  ],
  costs: [
    {
      id: 'c-dated',
      projectId: 'p-vat',
      title: 'Geodeta z terminem',
      category: 'mapa',
      amountNet: 2_000,
      amountGross: 2_460,
      date: '2026-03-01',
      dueDate: '2026-11-01',
      status: 'planned',
      isPaid: false,
    },
    {
      id: 'c-nodate',
      projectId: 'p-vat',
      title: 'Koszt bez terminu',
      category: 'inne',
      amountNet: 400,
      amountGross: 492,
      date: '2026-03-05',
      status: 'incurred',
      isPaid: false,
    },
    {
      id: 'c-paid',
      projectId: 'p-vat',
      title: 'Koszt opłacony',
      category: 'mapa',
      amountNet: 600,
      amountGross: 738,
      date: '2026-02-01',
      dueDate: '2026-02-15',
      status: 'paid',
      isPaid: true,
    },
  ],
} as unknown as Project;

const projZw = {
  id: 'p-zw',
  key: '2026-02',
  name: 'Hala Beta ZW',
  companyId: 'c-zw',
  status: 'active',
  startDate: '2026-01-01',
  dueDate: '2026-12-31',
  projectValue: 10_000,
  paymentTranches: [
    {
      id: 'tr-zw',
      title: 'Wpłata ZW',
      amountNet: 3_000,
      dueDate: '2026-12-10',
      isPaid: false,
    },
  ],
  costs: [
    {
      id: 'c-zw',
      projectId: 'p-zw',
      title: 'Koszt ZW',
      category: 'geologia',
      amountNet: 1_000,
      amountGross: 1_230,
      date: '2026-05-01',
      dueDate: '2026-10-01',
      status: 'planned',
      isPaid: false,
    },
  ],
} as unknown as Project;

describe('P163: klikalne kafle „Oczekiwane wpływy”, „Oczekiwane wydatki” i „Przewidywane płatności”', () => {
  it('zwraca sumy pozycji z terminem równe kwotom na kaflach KPI w trybach netto i brutto (także dla firm ZW i płatności częściowych)', () => {
    const baseRows = buildEconomyRows(
      [projVat, projZw],
      [compVat, compZw],
      adminUser,
      '2026-06-15'
    );
    const totals = computeEconomyTotals(baseRows);

    const inflowNet = buildExpectedPaymentsBreakdown(baseRows, 'inflow', 'net');
    const inflowGross = buildExpectedPaymentsBreakdown(baseRows, 'inflow', 'gross');
    const outflowNet = buildExpectedPaymentsBreakdown(baseRows, 'outflow', 'net');
    const outflowGross = buildExpectedPaymentsBreakdown(baseRows, 'outflow', 'gross');
    const bothNet = buildExpectedPaymentsBreakdown(baseRows, 'both', 'net');
    const bothGross = buildExpectedPaymentsBreakdown(baseRows, 'both', 'gross');

    expect(inflowNet.datedTotalAmount).toBe(totals.expectedInflowNet);
    expect(inflowGross.datedTotalAmount).toBe(totals.expectedInflowGross);
    expect(outflowNet.datedTotalAmount).toBe(totals.expectedOutflowNet);
    expect(outflowGross.datedTotalAmount).toBe(totals.expectedOutflowGross);
    expect(bothNet.datedTotalAmount).toBe(totals.expectedBalanceNet);
    expect(bothGross.datedTotalAmount).toBe(totals.expectedBalanceGross);

    // Wykluczone: zapłacone, pominięte, niewybrane, powiązane kosztowe
    const allIds = new Set(bothNet.items.map((i) => i.itemId));
    expect(allIds.has('tr-paid')).toBe(false);
    expect(allIds.has('tr-skip')).toBe(false);
    expect(allIds.has('q-rev-unselected')).toBe(false);
    expect(allIds.has('q-cost-linked')).toBe(false);
    expect(allIds.has('c-paid')).toBe(false);

    // Firma ZW: koszt w trybie netto traktowany jako kwota brutto (1230 zł)
    const zwCost = outflowNet.datedItems.find((i) => i.itemId === 'c-zw');
    expect(zwCost?.displayAmount).toBe(1_230);

    // Pozycje z terminem posortowane od najnowszej, bez terminu na końcu
    expect(inflowNet.datedItems.map((i) => i.itemId)).toEqual([
      'tr-zw', // 2026-12-10
      'tr-dated', // 2026-11-20
      'q-rev-dated', // 2026-10-15
      'tr-ms', // 2026-09-10 (z odbioru)
      'tr-partial', // 2026-07-05
    ]);
    expect(inflowNet.undatedItems.map((i) => i.itemId)).toEqual([
      'tr-nodate',
      'q-rev-nodate',
    ]);
    expect(inflowNet.items.slice(-2).map((i) => i.itemId)).toEqual([
      'tr-nodate',
      'q-rev-nodate',
    ]);
    expect(outflowNet.undatedItems.map((i) => i.itemId)).toEqual(['c-nodate']);

    // Respektowanie filtru firmy
    const zwOnly = filterEconomyRows(baseRows, {
      companyFilter: 'c-zw',
      year: 'all',
      status: 'all',
      showArchived: false,
      search: '',
    });
    const zwTotals = computeEconomyTotals(zwOnly);
    const zwBothNet = buildExpectedPaymentsBreakdown(zwOnly, 'both', 'net');
    expect(zwBothNet.datedTotalAmount).toBe(zwTotals.expectedBalanceNet);
    expect(zwBothNet.items.every((i) => i.companyId === 'c-zw')).toBe(true);
  });

  it('SSR ExpectedPaymentsBreakdownModal: renderuje dialog Grupy A, sekcję „Bez terminu”, pojedynczy przycisk na wiersz i zgodne kwoty', () => {
    const baseRows = buildEconomyRows(
      [projVat, projZw],
      [compVat, compZw],
      adminUser,
      '2026-06-15'
    );
    const totals = computeEconomyTotals(baseRows);
    const breakdown = buildExpectedPaymentsBreakdown(baseRows, 'both', 'net');

    const html = renderToStaticMarkup(
      React.createElement(ExpectedPaymentsBreakdownModal, {
        breakdown,
        onClose: () => {},
        onSelectItem: () => {},
      })
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('Przewidywane płatności');
    expect(html).toContain('Bez terminu');
    expect(html).toContain('nieuwzględnione w sumie kafla');
    expect(html).toContain('Wpływ');
    expect(html).toContain('Wydatek');
    expect(html).toContain(formatSignedPln(totals.expectedBalanceNet));
    expect(html).toContain('expected-payment-open-wycena-q-rev-nodate');

    const rowButtons = html.match(/data-testid="expected-payment-open-/g) || [];
    expect(rowButtons).toHaveLength(breakdown.items.length);

    const inflowHtml = renderToStaticMarkup(
      React.createElement(ExpectedPaymentsBreakdownModal, {
        breakdown: buildExpectedPaymentsBreakdown(baseRows, 'inflow', 'gross'),
        onClose: () => {},
        onSelectItem: () => {},
      })
    );
    expect(inflowHtml).toContain(formatPln(totals.expectedInflowGross));

    const emptyHtml = renderToStaticMarkup(
      React.createElement(ExpectedPaymentsBreakdownModal, {
        breakdown: buildExpectedPaymentsBreakdown([], 'outflow', 'net'),
        onClose: () => {},
        onSelectItem: () => {},
      })
    );
    expect(emptyHtml).toContain('Brak nieopłaconych pozycji dla bieżących filtrów.');
  });
});
