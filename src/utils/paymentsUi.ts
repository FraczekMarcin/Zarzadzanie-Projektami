import type { Company, Project } from '../types/index.js';
import { formatCsvCell } from './economy.js';
import { formatMoney } from './money.js';
import type {
  PaymentDirection,
  PaymentEntry,
  PaymentStatus,
  PaymentsSummary,
} from './paymentsSummary.js';

export type PaymentsViewTab = 'upcoming' | 'confirmed' | 'summary';
export type PaymentsCompanyFilter = 'all' | 'none' | string;
export type PaymentsDirectionFilter = 'all' | PaymentDirection;
export type PaymentsDateSortDirection = 'desc' | 'asc';

export const PAYMENTS_EMPTY_TEXT = 'Brak płatności';
export const PAYMENTS_CUSTOM_YEAR_VALUE = 'custom';
export const PAYMENTS_CUSTOM_YEAR_LABEL = 'Niestandardowy';

const POLISH_MONTH_NAMES = [
  'Styczeń',
  'Luty',
  'Marzec',
  'Kwiecień',
  'Maj',
  'Czerwiec',
  'Lipiec',
  'Sierpień',
  'Wrzesień',
  'Październik',
  'Listopad',
  'Grudzień',
] as const;

export function formatPaymentDirectionLabel(direction: PaymentDirection): string {
  return direction === 'wplyw' ? 'Wpływ' : 'Wydatek';
}

export function formatPaymentStatusLabel(status: PaymentStatus): string {
  if (status === 'potwierdzona') return 'Potwierdzona';
  if (status === 'zalegla') return 'Zaległa';
  return 'Zaplanowana';
}

export function formatPaymentAmount(amount: number): string {
  const safe = Object.is(amount, -0) ? 0 : amount;
  return `${formatMoney(safe, { emptyAs: '0,00' })} zł`;
}

export function formatPaymentSignedAmount(amount: number): string {
  if (!Number.isFinite(amount) || amount === 0) return '0,00 zł';
  if (amount > 0) return `+${formatPaymentAmount(amount)}`;
  return `-${formatPaymentAmount(Math.abs(amount))}`;
}

export function formatPaymentMonthLabel(miesiac: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec((miesiac || '').trim());
  if (!match) return miesiac;
  const monthIdx = Number(match[2]) - 1;
  if (monthIdx < 0 || monthIdx > 11) return miesiac;
  return `${POLISH_MONTH_NAMES[monthIdx]} ${match[1]}`;
}

export function formatPaymentCsvNumber(amount: number): string {
  if (!Number.isFinite(amount)) return '0,00';
  const rounded = Object.is(amount, -0) ? 0 : Math.round((amount + Number.EPSILON) * 100) / 100;
  return rounded.toFixed(2).replace('.', ',');
}

export function resolvePaymentCompanyLabel(
  firmaId: string | null,
  companiesById: ReadonlyMap<string, Company>
): string {
  if (!firmaId) return 'Brak firmy';
  const comp = companiesById.get(firmaId);
  if (!comp) return firmaId;
  return comp.letter ? `${comp.letter} - ${comp.name}` : comp.name;
}

export function resolvePaymentProjectLabel(
  entry: Pick<PaymentEntry, 'projectId' | 'numer'>,
  projectsById: ReadonlyMap<string, Project>
): string {
  const proj = projectsById.get(entry.projectId);
  const name = proj?.name?.trim() || '';
  if (entry.numer && name) return `${entry.numer} — ${name}`;
  return entry.numer || name || entry.projectId;
}

export function sortPaymentsByDate(
  payments: readonly PaymentEntry[],
  direction: PaymentsDateSortDirection = 'desc'
): PaymentEntry[] {
  const mult = direction === 'desc' ? -1 : 1;
  return [...payments].sort((a, b) => {
    const dateCmp = a.data.localeCompare(b.data);
    if (dateCmp !== 0) return dateCmp * mult;
    if (a.kierunek !== b.kierunek) return a.kierunek === 'wplyw' ? -1 : 1;
    const numCmp = a.numer.localeCompare(b.numer, 'pl');
    if (numCmp !== 0) return numCmp;
    const descCmp = a.opis.localeCompare(b.opis, 'pl');
    if (descCmp !== 0) return descCmp;
    return a.itemId.localeCompare(b.itemId);
  });
}

export function getYearDateRange(year: number): { od: string; do: string } {
  return { od: `${year}-01-01`, do: `${year}-12-31` };
}

export function normalizePaymentYears(
  years: readonly number[] | null | undefined,
  currentYear: number
): number[] {
  const set = new Set<number>();
  if (Number.isInteger(currentYear) && currentYear >= 1900 && currentYear <= 2999) {
    set.add(currentYear);
  }
  if (Array.isArray(years)) {
    for (const y of years) {
      if (Number.isInteger(y) && y >= 1900 && y <= 2999) {
        set.add(y);
      }
    }
  }
  return Array.from(set).sort((a, b) => b - a);
}

export function resolveSelectedYearValue(
  dateFrom: string,
  dateTo: string,
  availableYears?: readonly number[]
): string {
  const fromMatch = /^(\d{4})-01-01$/.exec((dateFrom || '').trim());
  const toMatch = /^(\d{4})-12-31$/.exec((dateTo || '').trim());
  if (!fromMatch || !toMatch || fromMatch[1] !== toMatch[1]) {
    return PAYMENTS_CUSTOM_YEAR_VALUE;
  }
  const yearNum = Number(fromMatch[1]);
  if (Array.isArray(availableYears) && !availableYears.includes(yearNum)) {
    return PAYMENTS_CUSTOM_YEAR_VALUE;
  }
  return fromMatch[1];
}

export function splitUpcomingPayments(payments: readonly PaymentEntry[]): {
  overdue: PaymentEntry[];
  planned: PaymentEntry[];
} {
  const overdue: PaymentEntry[] = [];
  const planned: PaymentEntry[] = [];
  for (const item of payments) {
    if (item.status === 'zalegla') overdue.push(item);
    else if (item.status === 'zaplanowana') planned.push(item);
  }
  return { overdue, planned };
}

export function getConfirmedPayments(payments: readonly PaymentEntry[]): PaymentEntry[] {
  return payments.filter((item) => item.status === 'potwierdzona');
}

export function buildPaymentsExportFilename(tab: PaymentsViewTab, od: string, doDate: string): string {
  const suffix =
    tab === 'upcoming' ? 'nadchodzace' : tab === 'confirmed' ? 'wykonane' : 'zestawienie';
  return `ekonomia-platnosci-${suffix}-${od}_${doDate}.csv`;
}

export function exportPaymentsCsv(params: {
  tab: PaymentsViewTab;
  payments: readonly PaymentEntry[];
  summary: PaymentsSummary;
  companiesById: ReadonlyMap<string, Company>;
  projectsById: ReadonlyMap<string, Project>;
  sortDirection?: PaymentsDateSortDirection;
}): string {
  const { tab, payments, summary, companiesById, projectsById, sortDirection = 'desc' } = params;
  const lines: string[] = [];

  if (tab === 'summary') {
    lines.push(
      [
        'Zakres od',
        'Zakres do',
        'Liczba pozycji',
      ]
        .map(formatCsvCell)
        .join(';')
    );
    lines.push(
      [summary.od, summary.do, String(summary.liczbaPozycji)].map(formatCsvCell).join(';')
    );

    lines.push('');
    lines.push(formatCsvCell('Podsumowanie wg statusów'));
    lines.push(['Status', 'Wpływy (PLN)', 'Wydatki (PLN)', 'Saldo (PLN)'].map(formatCsvCell).join(';'));
    const statusRows: Array<[string, { wplywy: number; wydatki: number; saldo: number }]> = [
      ['Potwierdzone', summary.potwierdzone],
      ['Zaplanowane', summary.zaplanowane],
      ['Zaległe', summary.zalegle],
      ['Razem', summary.razem],
    ];
    for (const [label, bucket] of statusRows) {
      lines.push(
        [
          label,
          formatPaymentCsvNumber(bucket.wplywy),
          formatPaymentCsvNumber(bucket.wydatki),
          formatPaymentCsvNumber(bucket.saldo),
        ]
          .map(formatCsvCell)
          .join(';')
      );
    }

    lines.push('');
    lines.push(formatCsvCell('Rozbicie wg miesięcy'));
    lines.push(
      [
        'Miesiąc',
        'Potwierdzone wpływy (PLN)',
        'Potwierdzone wydatki (PLN)',
        'Zaplanowane wpływy (PLN)',
        'Zaplanowane wydatki (PLN)',
        'Zaległe wpływy (PLN)',
        'Zaległe wydatki (PLN)',
        'Saldo razem (PLN)',
      ]
        .map(formatCsvCell)
        .join(';')
    );
    for (const m of summary.wgMiesiecy) {
      lines.push(
        [
          m.miesiac,
          formatPaymentCsvNumber(m.potwierdzone.wplywy),
          formatPaymentCsvNumber(m.potwierdzone.wydatki),
          formatPaymentCsvNumber(m.zaplanowane.wplywy),
          formatPaymentCsvNumber(m.zaplanowane.wydatki),
          formatPaymentCsvNumber(m.zalegle.wplywy),
          formatPaymentCsvNumber(m.zalegle.wydatki),
          formatPaymentCsvNumber(m.razem.saldo),
        ]
          .map(formatCsvCell)
          .join(';')
      );
    }

    lines.push('');
    lines.push(formatCsvCell('Rozbicie wg firm'));
    lines.push(
      [
        'Firma',
        'Potwierdzone wpływy (PLN)',
        'Potwierdzone wydatki (PLN)',
        'Zaplanowane wpływy (PLN)',
        'Zaplanowane wydatki (PLN)',
        'Zaległe wpływy (PLN)',
        'Zaległe wydatki (PLN)',
        'Saldo razem (PLN)',
      ]
        .map(formatCsvCell)
        .join(';')
    );
    for (const f of summary.wgFirm) {
      const compLabel = f.firmaLitera && f.firmaId ? `${f.firmaLitera} - ${f.firmaNazwa}` : f.firmaNazwa;
      lines.push(
        [
          compLabel,
          formatPaymentCsvNumber(f.potwierdzone.wplywy),
          formatPaymentCsvNumber(f.potwierdzone.wydatki),
          formatPaymentCsvNumber(f.zaplanowane.wplywy),
          formatPaymentCsvNumber(f.zaplanowane.wydatki),
          formatPaymentCsvNumber(f.zalegle.wplywy),
          formatPaymentCsvNumber(f.zalegle.wydatki),
          formatPaymentCsvNumber(f.razem.saldo),
        ]
          .map(formatCsvCell)
          .join(';')
      );
    }
  } else {
    const rows =
      tab === 'confirmed'
        ? sortPaymentsByDate(getConfirmedPayments(payments), sortDirection)
        : (() => {
            const { overdue, planned } = splitUpcomingPayments(payments);
            return [
              ...sortPaymentsByDate(overdue, sortDirection),
              ...sortPaymentsByDate(planned, sortDirection),
            ];
          })();

    lines.push(
      ['Data', 'Projekt', 'Firma', 'Kierunek', 'Status', 'Opis', 'Kwota (PLN)']
        .map(formatCsvCell)
        .join(';')
    );
    for (const item of rows) {
      lines.push(
        [
          item.data,
          resolvePaymentProjectLabel(item, projectsById),
          resolvePaymentCompanyLabel(item.firmaId, companiesById),
          formatPaymentDirectionLabel(item.kierunek),
          formatPaymentStatusLabel(item.status),
          item.opis,
          formatPaymentCsvNumber(item.kwota),
        ]
          .map(formatCsvCell)
          .join(';')
      );
    }
  }

  return `\uFEFF${lines.join('\r\n')}`;
}
