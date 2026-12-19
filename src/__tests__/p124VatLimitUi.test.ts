import { describe, expect, it } from 'vitest';
import type { Company, Project, Tender } from '../types';
import {
  formatVatLimitExceededMessage,
  formatVatLimitNoLimitMessage,
  formatVatLimitSimulateRow,
  isVatLimitSimulateRowExceededOrZero,
  selectAffectedSimulateRows,
} from '../utils/vatLimitUi';
import {
  buildVatLimitTenderCheckContext,
  doesTenderExceedVatLimit,
} from '../utils/vatLimitTenders';
import { toTenderListItem } from '../utils/tenders';
import { exportEconomyCsv } from '../utils/economy';

const exemptCompany: Company = {
  id: 'comp-zw',
  name: 'Pracownia ZW',
  letter: 'Z',
  isActive: true,
  vatPayer: false,
};

const vatCompany: Company = {
  id: 'comp-vat',
  name: 'Pracownia VAT',
  letter: 'V',
  isActive: true,
  vatPayer: true,
};

describe('P124: formatowanie komunikatów VatLimitNotice i flaga exceedsVatLimit', () => {
  it('formatuje wiersz symulacji w normie z rozbiciem na zafakturowane, przewidywane i przetargi', () => {
    const formatted = formatVatLimitSimulateRow(
      {
        year: 2026,
        limitPln: 200000,
        invoicedPln: 40000,
        plannedPln: 30000,
        tendersPln: 20000,
        extraPln: 50000,
        remainingBefore: 110000,
        remainingAfter: 60000,
        willExceed: false,
        shortfallPln: 0,
        warnings: ['Brak terminu wykonania; użyto daty rozstrzygnięcia'],
      },
      'po dodaniu projektu'
    );

    expect(formatted.hasLimit).toBe(true);
    expect(formatted.isExceeded).toBe(false);
    expect(formatted.isDepletedOrExceeded).toBe(false);
    expect(formatted.prefixText).toContain('Limit 2026: 200 000,00 zł');
    expect(formatted.prefixText).toContain('wykorzystano 90 000,00 zł');
    expect(formatted.prefixText).toContain('zafakturowane 40 000,00 zł');
    expect(formatted.prefixText).toContain('przewidywane 30 000,00 zł');
    expect(formatted.prefixText).toContain('przetargi 20 000,00 zł');
    expect(formatted.remainingText).toBe('pozostało 60 000,00 zł');
    expect(formatted.exceededText).toBeNull();
    expect(formatted.warnings).toEqual(['Brak terminu wykonania; użyto daty rozstrzygnięcia']);
  });

  it('formatuje wiersz przekroczony oraz wyczerpany (pozostało 0 zł)', () => {
    const exceeded = formatVatLimitSimulateRow({
      year: 2026,
      limitPln: 200000,
      invoicedPln: 150000,
      plannedPln: 0,
      tendersPln: 0,
      extraPln: 65000,
      remainingBefore: 50000,
      remainingAfter: -15000,
      willExceed: true,
      shortfallPln: 15000,
    });

    expect(exceeded.isExceeded).toBe(true);
    expect(exceeded.isDepletedOrExceeded).toBe(true);
    expect(exceeded.exceededText).toBe('Przekroczenie limitu o 15 000,00 zł');
    expect(formatVatLimitExceededMessage(1234.5)).toBe('Przekroczenie limitu o 1 234,50 zł');

    const exactZero = formatVatLimitSimulateRow({
      year: 2026,
      limitPln: 200000,
      invoicedPln: 150000,
      plannedPln: 0,
      tendersPln: 0,
      extraPln: 50000,
      remainingBefore: 50000,
      remainingAfter: 0,
      willExceed: false,
      shortfallPln: 0,
    });

    expect(exactZero.isExceeded).toBe(false);
    expect(exactZero.isDepletedOrExceeded).toBe(true);
    expect(isVatLimitSimulateRowExceededOrZero({ limitPln: 200000, remainingAfter: 0, willExceed: false })).toBe(true);
    expect(isVatLimitSimulateRowExceededOrZero({ limitPln: null, remainingAfter: null, willExceed: false })).toBe(false);
  });

  it('formatuje brak limitu na rok i uzupełnia brakujące dotknięte lata w selectAffectedSimulateRows', () => {
    expect(formatVatLimitNoLimitMessage(2028)).toBe(
      'Brak zdefiniowanego limitu na 2028 – administrator ustawia go w Ustawieniach'
    );

    const selected = selectAffectedSimulateRows(
      [
        {
          year: 2025,
          limitPln: 200000,
          invoicedPln: 10000,
          plannedPln: 0,
          tendersPln: 0,
          extraPln: 0,
          remainingBefore: 190000,
          remainingAfter: 190000,
          willExceed: false,
          shortfallPln: 0,
        },
        {
          year: 2026,
          limitPln: 240000,
          invoicedPln: 50000,
          plannedPln: 0,
          tendersPln: 0,
          extraPln: 20000,
          remainingBefore: 190000,
          remainingAfter: 170000,
          willExceed: false,
          shortfallPln: 0,
        },
      ],
      [2027, 2026]
    );

    expect(selected.map((r) => r.year)).toEqual([2026, 2027]);
    expect(selected[0].limitPln).toBe(240000);
    expect(selected[1].limitPln).toBeNull();
  });

  it('wyznacza flagę exceedsVatLimit z jednorazowego kontekstu i przekazuje ją w toTenderListItem', () => {
    const projects: Project[] = [
      {
        id: 'p-1',
        key: '2026-1_Z',
        name: 'Projekt bazowy',
        description: '',
        priority: 'medium',
        durationDays: 171,
        memberIds: [],
        color: '#0284c7',
        companyId: 'comp-zw',
        status: 'active',
        startDate: '2026-01-10',
        dueDate: '2026-06-30',
        projectValue: 160000,
        projectVatRate: 0,
        progress: 0,
      },
    ];

    const tenderExceeding: Tender = {
      id: 't-exc',
      name: 'Przetarg przekraczający',
      contractingAuthority: 'Gmina',
      resolutionDate: '2026-05-01',
      executionDate: '2026-11-30',
      status: 'announced',
      priceBasis: 'gross',
      bidders: [
        { id: 'b-1', name: 'Pracownia ZW', price: 60000, isOurs: true, companyId: 'comp-zw' },
      ],
      createdAt: '2026-04-01T00:00:00Z',
      createdBy: 'u-1',
      updatedAt: '2026-04-01T00:00:00Z',
      revision: 1,
    };

    const tenderNextYear: Tender = {
      id: 't-next',
      name: 'Przetarg w kolejnym roku',
      contractingAuthority: 'Gmina',
      resolutionDate: '2026-05-01',
      executionDate: '2027-03-15',
      status: 'announced',
      priceBasis: 'gross',
      bidders: [
        { id: 'b-2', name: 'Pracownia ZW', price: 60000, isOurs: true, companyId: 'comp-zw' },
      ],
      createdAt: '2026-04-01T00:00:00Z',
      createdBy: 'u-1',
      updatedAt: '2026-04-01T00:00:00Z',
      revision: 1,
    };

    const ctx = buildVatLimitTenderCheckContext({
      projects,
      tenders: [tenderExceeding, tenderNextYear],
      companies: [exemptCompany, vatCompany],
      limits: [
        { year: 2026, limitPln: 200000 },
        { year: 2027, limitPln: 200000 },
      ],
      todayIso: '2026-05-15',
    });

    expect(doesTenderExceedVatLimit(tenderExceeding, ctx)).toBe(true);
    expect(doesTenderExceedVatLimit(tenderNextYear, ctx)).toBe(false);

    const listMapped = [tenderExceeding, tenderNextYear].map(toTenderListItem);
    expect(listMapped[0].exceedsVatLimit).toBeUndefined();
    expect(listMapped[1].exceedsVatLimit).toBeUndefined();
  });

  it('exportEconomyCsv zawiera nowe kolumny Zafakturowane, Przewidywane, Przetargi, Wykorzystano razem', () => {
    const csv = exportEconomyCsv([], 'net', null, null, [exemptCompany], [
      {
        companyName: '=Pracownia ZW',
        companyLetter: 'Z',
        year: 2026,
        limitPln: 200000,
        invoicedPln: 40000,
        plannedPln: 30000,
        tendersPln: 20000,
        usedPln: 90000,
        remainingPln: 110000,
        percent: 45,
        exceeded: false,
      },
    ]);

    expect(csv).toContain(
      'Firma;Rok;Limit (PLN);Zafakturowane (PLN);Przewidywane (PLN);Przetargi (PLN);Wykorzystano razem (PLN);Pozostało (PLN);Wykorzystanie (%);Status'
    );
    expect(csv).toContain('40000,00;30000,00;20000,00;90000,00;110000,00;45%;W normie');
  });
});
