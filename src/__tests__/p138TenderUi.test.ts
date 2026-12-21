import fs from 'fs';
import path from 'path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Company, User } from '../types/index.js';
import { SearchableSelect } from '../components/SearchableSelect';
import { VatLimitNotice } from '../components/VatLimitNotice';
import { TenderFormModal } from '../components/TenderFormModal';
import { TenderDetailModal } from '../components/TenderDetailModal';
import {
  resolveTenderCompanyDisplay,
  resolveTenderVatLimitMode,
  TENDER_PARTICIPATION_LABELS,
  TENDER_VAT_LIMIT_NOT_COUNTED_TEXT,
  TENDER_WATCHING_COPY_HINT,
  type TenderDetail,
} from '../utils/tenderUi';
import { toTenderDetail } from '../utils/tenders';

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

const adminUser: User = {
  id: 'u-admin',
  name: 'Administrator',
  email: 'admin@example.pl',
  role: 'admin',
  department: 'Zarząd',
  avatar: 'A',
  initials: 'AD',
};

function makeTenderDetail(overrides: Partial<TenderDetail> = {}): TenderDetail {
  const base = toTenderDetail({
    id: 't-1',
    name: 'Przebudowa drogi gminnej',
    contractingAuthority: 'Gmina Testowa',
    clientId: 'cli-1',
    resolutionDate: '2026-06-15',
    executionDate: '2026-09-30',
    status: 'announced',
    participation: 'bidding',
    companyId: 'comp-zw',
    priceBasis: 'gross',
    bidders: [
      {
        id: 'b-1',
        name: 'Pracownia ZW',
        price: 50000,
        isOurs: true,
        companyId: 'comp-vat',
      },
    ],
    createdAt: '2026-05-01T00:00:00.000Z',
    createdBy: 'u-admin',
    updatedAt: '2026-05-01T00:00:00.000Z',
    revision: 1,
  });
  return {
    ...base,
    ...overrides,
  };
}

describe('P138: etykiety, wybór firmy i trybu udziału przetargu', () => {
  it('udostępnia wymagane etykiety i treść blokady dla trybu Obserwujemy', () => {
    expect(TENDER_PARTICIPATION_LABELS).toEqual({
      bidding: 'Startujemy',
      watching: 'Obserwujemy',
    });
    expect(TENDER_WATCHING_COPY_HINT).toBe('Zmień udział na »Startujemy«, aby go wygrać');
    expect(TENDER_VAT_LIMIT_NOT_COUNTED_TEXT).toBe('Nie wlicza się do limitu');
  });

  it('preferuje tender.companyId nad bidder.companyId przy ustalaniu firmy przetargu', () => {
    const resolvedFromTender = resolveTenderCompanyDisplay(
      {
        companyId: 'comp-zw',
        bidders: [{ id: 'b-1', name: 'Nasza', isOurs: true, companyId: 'comp-vat' }],
      },
      [exemptCompany, vatCompany]
    );
    expect(resolvedFromTender?.id).toBe('comp-zw');

    const fallbackToBidder = resolveTenderCompanyDisplay(
      {
        companyId: undefined,
        bidders: [{ id: 'b-1', name: 'Nasza', isOurs: true, companyId: 'comp-vat' }],
      },
      new Map([
        [exemptCompany.id, exemptCompany],
        [vatCompany.id, vatCompany],
      ])
    );
    expect(fallbackToBidder?.id).toBe('comp-vat');

    const unassigned = resolveTenderCompanyDisplay({ bidders: [] }, [exemptCompany, vatCompany]);
    expect(unassigned).toBeUndefined();
  });

  it('poprawnie wyznacza tryb naliczania limitu VAT dla firm i trybu udziału', () => {
    expect(resolveTenderVatLimitMode(exemptCompany, 'bidding')).toEqual({
      countsTowardLimit: true,
      notCountedReason: null,
    });
    expect(resolveTenderVatLimitMode(exemptCompany, 'watching')).toEqual({
      countsTowardLimit: false,
      notCountedReason: 'Nie wlicza się do limitu (tryb »Obserwujemy«).',
    });
    expect(resolveTenderVatLimitMode(vatCompany, 'bidding')).toEqual({
      countsTowardLimit: false,
      notCountedReason: 'Nie wlicza się do limitu (firma jest płatnikiem VAT).',
    });
    expect(resolveTenderVatLimitMode(undefined, 'bidding')).toEqual({
      countsTowardLimit: false,
      notCountedReason: 'Nie wlicza się do limitu (brak przypisanej firmy).',
    });
  });

  it('SearchableSelect renderuje dostępny wzorzec ARIA combobox z opcją bez przypisania', () => {
    const emptyMarkup = renderToStaticMarkup(
      React.createElement(SearchableSelect, {
        id: 'company-select',
        label: 'Firma',
        testId: 'tender-company',
        options: [{ value: 'comp-zw', label: '[Z] Pracownia ZW', badge: 'Z' }],
        value: '',
        emptyLabel: '— bez przypisania —',
        onChange: () => {},
      })
    );
    expect(emptyMarkup).toContain('role="combobox"');
    expect(emptyMarkup).toContain('data-testid="tender-company"');
    expect(emptyMarkup).toContain('placeholder="— bez przypisania —"');
    expect(emptyMarkup).toContain('aria-expanded="false"');
    expect(emptyMarkup).toContain('Firma');

    const selectedMarkup = renderToStaticMarkup(
      React.createElement(SearchableSelect, {
        id: 'company-select',
        label: 'Firma',
        testId: 'tender-company',
        options: [{ value: 'comp-zw', label: '[Z] Pracownia ZW', badge: 'Z' }],
        value: 'comp-zw',
        emptyLabel: '— bez przypisania —',
        onChange: () => {},
      })
    );
    expect(selectedMarkup).toContain('value="[Z] Pracownia ZW"');
    expect(selectedMarkup).toContain('Wyczyść wybór: Firma');
  });

  it('VatLimitNotice pokazuje neutralny komunikat bez migania dla braku firmy, płatnika VAT i Obserwujemy', () => {
    const noCompanyHtml = renderToStaticMarkup(
      React.createElement(VatLimitNotice, {
        companyId: '',
        isVatExempt: false,
        participation: 'bidding',
        showNotCountedNote: true,
        entries: [],
        testId: 'tender-vat-limit-notice',
      })
    );
    expect(noCompanyHtml).toContain('data-limit-state="not-counted"');
    expect(noCompanyHtml).toContain('Nie wlicza się do limitu');
    expect(noCompanyHtml).toContain('brak przypisanej firmy');
    expect(noCompanyHtml).not.toContain('animate-limit-blink');

    const vatPayerHtml = renderToStaticMarkup(
      React.createElement(VatLimitNotice, {
        companyId: 'comp-vat',
        isVatExempt: false,
        participation: 'bidding',
        showNotCountedNote: true,
        entries: [],
        testId: 'tender-vat-limit-notice',
      })
    );
    expect(vatPayerHtml).toContain('data-limit-state="not-counted"');
    expect(vatPayerHtml).toContain('płatnikiem VAT');
    expect(vatPayerHtml).not.toContain('animate-limit-blink');

    const watchingHtml = renderToStaticMarkup(
      React.createElement(VatLimitNotice, {
        companyId: 'comp-zw',
        isVatExempt: true,
        participation: 'watching',
        showNotCountedNote: true,
        entries: [{ date: '2026-09-30', amountNet: 250000 }],
        testId: 'tender-vat-limit-notice',
      })
    );
    expect(watchingHtml).toContain('data-limit-state="not-counted"');
    expect(watchingHtml).toContain('Obserwujemy');
    expect(watchingHtml).not.toContain('animate-limit-blink');

    // Zachowuje poprzednie zachowanie (null) w miejscach bez showNotCountedNote (np. formularz projektu)
    const legacyNullHtml = renderToStaticMarkup(
      React.createElement(VatLimitNotice, {
        companyId: 'comp-vat',
        isVatExempt: false,
        entries: [],
      })
    );
    expect(legacyNullHtml).toBe('');
  });

  it('TenderFormModal renderuje pola Firma, Udział (Startujemy/Obserwujemy) i neutralny wskaźnik limitu', () => {
    const createHtml = renderToStaticMarkup(
      React.createElement(TenderFormModal, {
        isOpen: true,
        initialTender: null,
        companies: [exemptCompany, vatCompany],
        clients: [{ id: 'cli-1', name: 'Gmina Testowa', kind: 'public', isActive: true }],
        currentUser: adminUser,
        onClose: () => {},
        onSaved: () => {},
      })
    );
    expect(createHtml).toContain('data-testid="tender-company"');
    expect(createHtml).toContain('— bez przypisania —');
    expect(createHtml).toContain('data-testid="tender-participation-bidding"');
    expect(createHtml).toContain('data-testid="tender-participation-watching"');
    expect(createHtml).toContain('Startujemy');
    expect(createHtml).toContain('Obserwujemy');
    expect(createHtml).toContain('data-limit-state="not-counted"');
    expect(createHtml).not.toContain('animate-limit-blink');

    const editWatchingHtml = renderToStaticMarkup(
      React.createElement(TenderFormModal, {
        isOpen: true,
        initialTender: makeTenderDetail({ participation: 'watching', status: 'resolved' }),
        companies: [exemptCompany, vatCompany],
        clients: [{ id: 'cli-1', name: 'Gmina Testowa', kind: 'public', isActive: true }],
        currentUser: adminUser,
        onClose: () => {},
        onSaved: () => {},
      })
    );
    expect(editWatchingHtml).toContain('value="[Z] Pracownia ZW"');
    expect(editWatchingHtml).toContain('data-testid="tender-watching-winner-hint"');
    expect(editWatchingHtml).toContain('Zmień udział na »Startujemy«, aby go wygrać');
    expect(editWatchingHtml).toContain('data-limit-state="not-counted"');
    expect(editWatchingHtml).not.toContain('animate-limit-blink');
  });

  it('TenderDetailModal pokazuje firmę, plakietkę Obserwujemy i blokuje kopiowanie do projektu', () => {
    const html = renderToStaticMarkup(
      React.createElement(TenderDetailModal, {
        isOpen: true,
        tender: makeTenderDetail({
          participation: 'watching',
          status: 'resolved',
          wonByUs: true,
          companyId: 'comp-zw',
        }),
        companies: [exemptCompany, vatCompany],
        projects: [],
        currentUser: adminUser,
        onClose: () => {},
        onEdit: () => {},
        onDelete: async () => {},
        onCopyToProject: () => {},
        onOpenProject: () => {},
      })
    );

    expect(html).toContain('data-testid="tender-detail-participation-badge"');
    expect(html).toContain('Obserwujemy');
    expect(html).toContain('data-testid="tender-detail-company"');
    expect(html).toContain('[Z]');
    expect(html).toContain('Pracownia ZW');
    expect(html).toContain('data-testid="tender-copy-disabled-reason"');
    expect(html).toContain('Zmień udział na »Startujemy«, aby go wygrać');
    expect(html).toContain('disabled=""');
    expect(html).toContain('data-testid="tender-detail-vat-limit-notice"');
    expect(html).toContain('data-limit-state="not-counted"');
    expect(html).not.toContain('animate-limit-blink');
  });

  it('src/index.css wyłącza animację animate-limit-blink przy prefers-reduced-motion: reduce', () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
    const reducedBlockIdx = css.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(reducedBlockIdx).toBeGreaterThan(-1);
    const reducedSlice = css.slice(reducedBlockIdx, reducedBlockIdx + 2500);
    expect(reducedSlice).toContain('.animate-limit-blink');
    expect(reducedSlice).toContain('animation: none !important;');
  });
});
