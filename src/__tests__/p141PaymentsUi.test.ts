import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Company, Project } from '../types/index.js';
import type { PaymentEntry, PaymentsSummary } from '../utils/paymentsSummary.js';
import {
  buildPaymentsExportFilename,
  exportPaymentsCsv,
  formatPaymentAmount,
  formatPaymentCsvNumber,
  formatPaymentDirectionLabel,
  formatPaymentMonthLabel,
  formatPaymentSignedAmount,
  formatPaymentStatusLabel,
  getConfirmedPayments,
  getYearDateRange,
  normalizePaymentYears,
  PAYMENTS_CUSTOM_YEAR_LABEL,
  PAYMENTS_CUSTOM_YEAR_VALUE,
  PAYMENTS_EMPTY_TEXT,
  resolveSelectedYearValue,
  sortPaymentsByDate,
  splitUpcomingPayments,
} from '../utils/paymentsUi.js';
import { EconomyPaymentsSection, PaymentsTable } from '../components/EconomyPaymentsSection.js';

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

const projA = {
  id: 'p-1',
  key: 'A-01/26',
  name: 'Projekt Alfa',
  companyId: 'c-vat',
  status: 'active',
  dueDate: '2026-12-01',
} as Project;

const samplePayments: PaymentEntry[] = [
  {
    projectId: 'p-1',
    numer: 'A-01/26',
    firmaId: 'c-vat',
    kierunek: 'wplyw',
    opis: 'Zaliczka I',
    data: '2026-04-10',
    kwota: 10_000.5,
    status: 'potwierdzona',
    zrodlo: 'transza',
    itemId: 'tr-1',
    paymentId: 'tr-1',
    sourceType: 'tranza',
  },
  {
    projectId: 'p-1',
    numer: 'A-01/26',
    firmaId: 'c-vat',
    kierunek: 'wydatek',
    opis: '=Geodeta',
    data: '2026-06-01',
    kwota: 1_234.5,
    status: 'zalegla',
    zrodlo: 'koszt',
    itemId: 'co-1',
    paymentId: 'co-1',
    sourceType: 'koszt',
  },
  {
    projectId: 'p-1',
    numer: 'A-01/26',
    firmaId: 'c-vat',
    kierunek: 'wplyw',
    opis: 'Rata II',
    data: '2026-08-15',
    kwota: 5_000,
    status: 'zaplanowana',
    zrodlo: 'transza',
    itemId: 'tr-2',
    paymentId: 'tr-2',
    sourceType: 'tranza',
  },
];

const sampleSummary: PaymentsSummary = {
  od: '2026-01-01',
  do: '2026-12-31',
  dzis: '2026-06-15',
  liczbaPozycji: 3,
  potwierdzone: { wplywy: 10_000.5, wydatki: 0, saldo: 10_000.5 },
  zaplanowane: { wplywy: 5_000, wydatki: 0, saldo: 5_000 },
  zalegle: { wplywy: 0, wydatki: 1_234.5, saldo: -1_234.5 },
  razem: { wplywy: 15_000.5, wydatki: 1_234.5, saldo: 13_766 },
  saldoPotwierdzone: 10_000.5,
  saldoPlanowane: 5_000,
  wgMiesiecy: [
    {
      miesiac: '2026-04',
      potwierdzone: { wplywy: 10_000.5, wydatki: 0, saldo: 10_000.5 },
      zaplanowane: { wplywy: 0, wydatki: 0, saldo: 0 },
      zalegle: { wplywy: 0, wydatki: 0, saldo: 0 },
      razem: { wplywy: 10_000.5, wydatki: 0, saldo: 10_000.5 },
    },
  ],
  wgFirm: [
    {
      firmaId: 'c-vat',
      firmaNazwa: 'Alfa VAT',
      firmaLitera: 'A',
      potwierdzone: { wplywy: 10_000.5, wydatki: 0, saldo: 10_000.5 },
      zaplanowane: { wplywy: 5_000, wydatki: 0, saldo: 5_000 },
      zalegle: { wplywy: 0, wydatki: 1_234.5, saldo: -1_234.5 },
      razem: { wplywy: 15_000.5, wydatki: 1_234.5, saldo: 13_766 },
    },
  ],
};

describe('P141: interfejs sekcji Płatności w Ekonomii', () => {
  it('formatuje etykiety, kwoty z dwoma miejscami po przecinku i nazwy miesięcy', () => {
    expect(formatPaymentDirectionLabel('wplyw')).toBe('Wpływ');
    expect(formatPaymentDirectionLabel('wydatek')).toBe('Wydatek');
    expect(formatPaymentStatusLabel('zaplanowana')).toBe('Zaplanowana');
    expect(formatPaymentStatusLabel('potwierdzona')).toBe('Potwierdzona');
    expect(formatPaymentStatusLabel('zalegla')).toBe('Zaległa');
    expect(formatPaymentAmount(1234.5)).toBe('1 234,50 zł');
    expect(formatPaymentAmount(-0)).toBe('0,00 zł');
    expect(formatPaymentSignedAmount(250)).toBe('+250,00 zł');
    expect(formatPaymentSignedAmount(-250.5)).toBe('-250,50 zł');
    expect(formatPaymentSignedAmount(0)).toBe('0,00 zł');
    expect(formatPaymentMonthLabel('2026-06')).toBe('Czerwiec 2026');
    expect(formatPaymentCsvNumber(1234.5)).toBe('1234,50');
    expect(PAYMENTS_EMPTY_TEXT).toBe('Brak płatności');
  });

  it('poprawnie rozdziela listy nadchodzących (zaległe / zaplanowane) i potwierdzonych', () => {
    const { overdue, planned } = splitUpcomingPayments(samplePayments);
    expect(overdue.map((i) => i.itemId)).toEqual(['co-1']);
    expect(planned.map((i) => i.itemId)).toEqual(['tr-2']);
    expect(getConfirmedPayments(samplePayments).map((i) => i.itemId)).toEqual(['tr-1']);
  });

  it('eksportuje CSV UTF-8 z BOM, kwotami z 2 miejscami po przecinku i zabezpieczeniem przed formułami', () => {
    const companiesById = new Map<string, Company>([[compVat.id, compVat]]);
    const projectsById = new Map<string, Project>([[projA.id, projA]]);

    const upcomingCsv = exportPaymentsCsv({
      tab: 'upcoming',
      payments: samplePayments,
      summary: sampleSummary,
      companiesById,
      projectsById,
    });
    expect(upcomingCsv.startsWith('\uFEFF')).toBe(true);
    expect(upcomingCsv).toContain("'=Geodeta");
    expect(upcomingCsv).toContain('Zaległa');
    expect(upcomingCsv).toContain('Zaplanowana');
    expect(upcomingCsv).not.toContain('Zaliczka I');
    expect(upcomingCsv).toContain('1234,50');
    expect(upcomingCsv).toContain('5000,00');

    const confirmedCsv = exportPaymentsCsv({
      tab: 'confirmed',
      payments: samplePayments,
      summary: sampleSummary,
      companiesById,
      projectsById,
    });
    expect(confirmedCsv.startsWith('\uFEFF')).toBe(true);
    expect(confirmedCsv).toContain('Zaliczka I');
    expect(confirmedCsv).toContain('10000,50');
    expect(confirmedCsv).not.toContain('Rata II');

    const summaryCsv = exportPaymentsCsv({
      tab: 'summary',
      payments: samplePayments,
      summary: sampleSummary,
      companiesById,
      projectsById,
    });
    expect(summaryCsv.startsWith('\uFEFF')).toBe(true);
    expect(summaryCsv).toContain('Podsumowanie wg statusów');
    expect(summaryCsv).toContain('Rozbicie wg miesięcy');
    expect(summaryCsv).toContain('Rozbicie wg firm');
    expect(summaryCsv).toContain('13766,00');

    expect(buildPaymentsExportFilename('upcoming', '2026-01-01', '2026-12-31')).toBe(
      'ekonomia-platnosci-nadchodzace-2026-01-01_2026-12-31.csv'
    );
  });

  it('SSR EconomyPaymentsSection: renderuje tablist z 3 widokami, przyciski firm, filtry i stan pusty „Brak płatności”', () => {
    const htmlGlobal = renderToStaticMarkup(
      React.createElement(EconomyPaymentsSection, {
        companies: [compVat, compZw],
        projects: [projA],
        todayIso: '2026-06-15',
        canViewUnassignedCompany: true,
      })
    );

    expect(htmlGlobal).toContain('role="tablist"');
    expect(htmlGlobal).toContain('Nadchodzące (planowane)');
    expect(htmlGlobal).toContain('Wykonane (potwierdzone)');
    expect(htmlGlobal).toContain('Zestawienie');
    expect(htmlGlobal).toContain('data-testid="economy-payments-company-btn-c-vat"');
    expect(htmlGlobal).toContain('data-testid="economy-payments-company-btn-c-zw"');
    expect(htmlGlobal).toContain('Zwolniona z VAT');
    expect(htmlGlobal).toContain('data-testid="economy-payments-company-btn-none"');
    expect(htmlGlobal).toContain('data-testid="economy-payments-filter-from"');
    expect(htmlGlobal).toContain('data-testid="economy-payments-filter-to"');
    expect(htmlGlobal).toContain('data-testid="economy-payments-filter-direction"');
    expect(htmlGlobal).toContain('data-testid="economy-payments-export-csv"');
    expect(htmlGlobal).toContain('Brak płatności');

    const htmlScoped = renderToStaticMarkup(
      React.createElement(EconomyPaymentsSection, {
        companies: [compVat],
        projects: [projA],
        todayIso: '2026-06-15',
        canViewUnassignedCompany: false,
      })
    );
    expect(htmlScoped).not.toContain('data-testid="economy-payments-company-btn-none"');
  });

  it('SSR PaymentsTable (P143): każda pozycja to pojedynczy przycisk bez zagnieżdżonych elementów interaktywnych', () => {
    const html = renderToStaticMarkup(
      React.createElement(PaymentsTable, {
        items: samplePayments,
        companiesById: new Map<string, Company>([[compVat.id, compVat]]),
        projectsById: new Map<string, Project>([[projA.id, projA]]),
        isDark: false,
        scrollLabel: 'Lista płatności',
        testId: 'economy-payments-planned-table',
      })
    );

    const buttonMatches = html.match(/<button\b/g) || [];
    expect(buttonMatches).toHaveLength(samplePayments.length);
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('<select');
    expect(html).toContain('data-payment-id="tr-1"');
    expect(html).toContain('data-source-type="tranza"');
    expect(html).toContain('data-payment-id="co-1"');
    expect(html).toContain('data-source-type="koszt"');
  });

  it('P162: sortuje płatności domyślnie od najnowszej oraz przełącza na od najstarszej i eksportuje CSV w wybranej kolejności', () => {
    const items: PaymentEntry[] = [
      { ...samplePayments[0], itemId: 'p-old', paymentId: 'p-old', data: '2026-01-10', status: 'zaplanowana' },
      { ...samplePayments[0], itemId: 'p-new', paymentId: 'p-new', data: '2026-09-20', status: 'zaplanowana' },
      { ...samplePayments[0], itemId: 'p-mid', paymentId: 'p-mid', data: '2026-05-15', status: 'zaplanowana' },
    ];

    expect(sortPaymentsByDate(items).map((i) => i.itemId)).toEqual(['p-new', 'p-mid', 'p-old']);
    expect(sortPaymentsByDate(items, 'asc').map((i) => i.itemId)).toEqual(['p-old', 'p-mid', 'p-new']);

    const companiesById = new Map<string, Company>([[compVat.id, compVat]]);
    const projectsById = new Map<string, Project>([[projA.id, projA]]);
    const csvDesc = exportPaymentsCsv({
      tab: 'upcoming',
      payments: items,
      summary: sampleSummary,
      companiesById,
      projectsById,
    });
    expect(csvDesc.indexOf('2026-09-20')).toBeLessThan(csvDesc.indexOf('2026-01-10'));

    const csvAsc = exportPaymentsCsv({
      tab: 'upcoming',
      payments: items,
      summary: sampleSummary,
      companiesById,
      projectsById,
      sortDirection: 'asc',
    });
    expect(csvAsc.indexOf('2026-01-10')).toBeLessThan(csvAsc.indexOf('2026-09-20'));
  });

  it('P162: pomocniki wyboru roku zwracają pełny zakres roku lub „Niestandardowy”', () => {
    expect(getYearDateRange(2025)).toEqual({ od: '2025-01-01', do: '2025-12-31' });
    expect(normalizePaymentYears([2024, 2027, 2024, 0, NaN], 2026)).toEqual([2027, 2026, 2024]);
    expect(resolveSelectedYearValue('2025-01-01', '2025-12-31', [2026, 2025])).toBe('2025');
    expect(resolveSelectedYearValue('2025-02-01', '2025-12-31', [2026, 2025])).toBe(
      PAYMENTS_CUSTOM_YEAR_VALUE
    );
    expect(resolveSelectedYearValue('2023-01-01', '2023-12-31', [2026, 2025])).toBe(
      PAYMENTS_CUSTOM_YEAR_VALUE
    );
    expect(PAYMENTS_CUSTOM_YEAR_LABEL).toBe('Niestandardowy');
  });

  it('P162: SSR EconomyPaymentsSection i PaymentsTable renderują wybór roku oraz przyciski sortowania na desktopie i mobile', () => {
    const sectionHtml = renderToStaticMarkup(
      React.createElement(EconomyPaymentsSection, {
        companies: [compVat],
        projects: [projA],
        todayIso: '2026-06-15',
        canViewUnassignedCompany: false,
      })
    );
    expect(sectionHtml).toContain('data-testid="economy-payments-filter-year"');
    expect(sectionHtml).toContain('>Rok<');
    expect(sectionHtml).toContain('value="2026"');

    const tableDescHtml = renderToStaticMarkup(
      React.createElement(PaymentsTable, {
        items: samplePayments,
        companiesById: new Map<string, Company>([[compVat.id, compVat]]),
        projectsById: new Map<string, Project>([[projA.id, projA]]),
        isDark: false,
        scrollLabel: 'Lista płatności',
        testId: 'economy-payments-planned-table',
        sortDirection: 'desc',
        onToggleSort: () => {},
      })
    );
    expect(tableDescHtml).toContain('data-testid="economy-payments-planned-table-sort-date"');
    expect(tableDescHtml).toContain('data-testid="economy-payments-planned-table-sort-date-mobile"');
    expect(tableDescHtml).toContain('data-sort-direction="desc"');
    expect(tableDescHtml).toContain('Sortowanie według daty: od najnowszych. Przełącz na od najstarszych.');
    const headerMatch = tableDescHtml.match(/<div[^>]*hidden md:grid[^>]*>/);
    expect(headerMatch).toBeTruthy();
    expect(headerMatch?.[0]).not.toContain('aria-hidden="true"');

    const tableAscHtml = renderToStaticMarkup(
      React.createElement(PaymentsTable, {
        items: samplePayments,
        companiesById: new Map<string, Company>([[compVat.id, compVat]]),
        projectsById: new Map<string, Project>([[projA.id, projA]]),
        isDark: false,
        scrollLabel: 'Lista płatności',
        testId: 'economy-payments-planned-table',
        sortDirection: 'asc',
        onToggleSort: () => {},
      })
    );
    expect(tableAscHtml).toContain('data-sort-direction="asc"');
    expect(tableAscHtml).toContain('Sortowanie według daty: od najstarszych. Przełącz na od najnowszych.');
  });
});
