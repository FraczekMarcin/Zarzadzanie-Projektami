import fs from 'fs';
import path from 'path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VatLimitBreakdownModal } from '../components/VatLimitBreakdownModal';
import { VatLimitNotice } from '../components/VatLimitNotice';
import type { VatLimitUsageWithTendersRow } from '../utils/vatLimitTenders';
import {
  formatVatLimitSimulateRow,
  getVatLimitTenderBadgeLabel,
} from '../utils/vatLimitUi';

const sampleRow: VatLimitUsageWithTendersRow = {
  companyId: 'c-zw',
  companyName: 'Pracownia ZW',
  companyLetter: 'Z',
  year: 2026,
  limitPln: 200_000,
  invoicedPln: 40_000,
  plannedPln: 10_000,
  tendersPln: 55_000,
  usedPln: 105_000,
  remainingPln: 95_000,
  percent: 52.5,
  exceeded: false,
  items: [
    {
      type: 'projekt',
      id: 'p-1',
      number: 'Z-01/26',
      name: 'Projekt Szkoły',
      invoicedPln: 40_000,
      plannedPln: 10_000,
      totalPln: 50_000,
    },
    {
      type: 'przetarg',
      id: 't-ongoing',
      number: 'ZP/2026/10',
      name: 'Przetarg Trwający',
      status: 'trwajacy',
      invoicedPln: 0,
      plannedPln: 25_000,
      totalPln: 25_000,
    },
    {
      type: 'przetarg',
      id: 't-won',
      number: 'ZP/2026/11',
      name: 'Przetarg Wygrany',
      status: 'wygrany',
      invoicedPln: 0,
      plannedPln: 30_000,
      totalPln: 30_000,
    },
  ],
  itemsTotal: {
    invoicedPln: 40_000,
    plannedPln: 65_000,
    totalPln: 105_000,
  },
};

describe('P146: plakietki statusu przetargu, nawigacja z okna limitu i odświeżanie', () => {
  it('zwraca czytelne etykiety plakietek statusu przetargu', () => {
    expect(getVatLimitTenderBadgeLabel('trwajacy')).toBe('Przetarg · Trwający');
    expect(getVatLimitTenderBadgeLabel('wygrany')).toBe('Przetarg · Wygrany');
    expect(getVatLimitTenderBadgeLabel(undefined)).toBe('Przetarg · Trwający');
  });

  it('VatLimitBreakdownModal z onSelectTender renderuje plakietki ze statusem i jeden przycisk na przetarg', () => {
    const html = renderToStaticMarkup(
      React.createElement(VatLimitBreakdownModal, {
        row: sampleRow,
        visibleProjectIds: new Set(['p-1']),
        onClose: () => {},
        onSelectProject: () => {},
        onSelectTender: () => true,
      })
    );

    expect(html).toContain('data-testid="vat-limit-breakdown-open-tender-t-ongoing"');
    expect(html).toContain('data-testid="vat-limit-breakdown-open-tender-t-won"');
    expect(html).toContain('Przetarg · Trwający');
    expect(html).toContain('Przetarg · Wygrany');
    expect(html).toContain('aria-label="Otwórz przetarg (Przetarg · Trwający): ZP/2026/10 — Przetarg Trwający"');
    expect(html).toContain('aria-label="Otwórz przetarg (Przetarg · Wygrany): ZP/2026/11 — Przetarg Wygrany"');
    expect(html).not.toContain('Przetargi mają charakter informacyjny');

    // Każdy wiersz przetargu zawiera dokładnie 1 element <button> i 0 <a>
    const ongoingRowMatch = html.match(
      /data-testid="vat-limit-breakdown-item-przetarg-t-ongoing"[\s\S]*?<\/tr>/
    );
    expect(ongoingRowMatch).toBeTruthy();
    expect((ongoingRowMatch![0].match(/<button\b/g) || []).length).toBe(1);
    expect((ongoingRowMatch![0].match(/<a\b/g) || []).length).toBe(0);

    const wonRowMatch = html.match(
      /data-testid="vat-limit-breakdown-item-przetarg-t-won"[\s\S]*?<\/tr>/
    );
    expect(wonRowMatch).toBeTruthy();
    expect((wonRowMatch![0].match(/<button\b/g) || []).length).toBe(1);
    expect((wonRowMatch![0].match(/<a\b/g) || []).length).toBe(0);
  });

  it('VatLimitBreakdownModal bez onSelectTender nadal pokazuje status tekstowy bez przycisku', () => {
    const html = renderToStaticMarkup(
      React.createElement(VatLimitBreakdownModal, {
        row: sampleRow,
        visibleProjectIds: new Set(['p-1']),
        onClose: () => {},
        onSelectProject: () => {},
      })
    );

    expect(html).toContain('Przetarg · Trwający');
    expect(html).toContain('Przetarg · Wygrany');
    expect(html).not.toContain('vat-limit-breakdown-open-tender-t-ongoing');
    expect(html).not.toContain('vat-limit-breakdown-open-tender-t-won');
  });

  it('formatVatLimitSimulateRow przekazuje extraPln i VatLimitNotice obsługuje isExcluded dla unieważnionych/przegranych', () => {
    const formatted = formatVatLimitSimulateRow(
      {
        year: 2026,
        limitPln: 200_000,
        invoicedPln: 20_000,
        plannedPln: 0,
        tendersPln: 10_000,
        extraPln: 45_000,
        remainingBefore: 170_000,
        remainingAfter: 125_000,
        willExceed: false,
        shortfallPln: 0,
      },
      'po uwzględnieniu przetargu'
    );
    expect(formatted.extraPln).toBe(45_000);

    const excludedHtml = renderToStaticMarkup(
      React.createElement(VatLimitNotice, {
        companyId: 'c-zw',
        isVatExempt: true,
        participation: 'bidding',
        isExcluded: true,
        showNotCountedNote: true,
        notCountedMessage: 'Nie wlicza się do limitu (przetarg unieważniony).',
        entries: [],
        testId: 'tender-vat-limit-notice',
      })
    );
    expect(excludedHtml).toContain('data-limit-state="not-counted"');
    expect(excludedHtml).toContain('Nie wlicza się do limitu (przetarg unieważniony).');
    expect(excludedHtml).not.toContain('animate-limit-blink');
  });

  it('źródła łączą stateRevision z odświeżaniem tabeli limitu, otwartego okna i wskaźnika w formularzu', () => {
    const economySrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/EconomyView.tsx'),
      'utf8'
    );
    expect(economySrc).toContain('selectedVatLimitDetailKey');
    expect(economySrc).toContain('stateRevision');
    expect(economySrc).toContain('onSelectTender');

    const noticeSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/VatLimitNotice.tsx'),
      'utf8'
    );
    expect(noticeSrc).toContain('Wartość wchodzi do wykorzystanego limitu');
    expect(noticeSrc).toContain('refreshKey');
  });
});
