import React, { useId, useRef } from 'react';
import { ArrowDownLeft, ArrowUpRight, X } from 'lucide-react';
import type {
  ExpectedPaymentBreakdownItem,
  ExpectedPaymentsBreakdownResult,
  ExpectedPaymentsTileKind,
} from '../utils/economy';
import { formatPln, formatSignedPln } from '../utils/economy';
import { getCompanyBadgeColors } from '../utils/colorContrast';
import { useIsDarkTheme } from '../hooks/useIsDarkTheme';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { ScrollRegion } from './ScrollRegion';

export interface ExpectedPaymentsBreakdownModalProps {
  breakdown: ExpectedPaymentsBreakdownResult | null;
  onClose: () => void;
  onSelectItem: (item: ExpectedPaymentBreakdownItem) => void;
}

const MODAL_TITLES: Record<ExpectedPaymentsTileKind, string> = {
  inflow: 'Oczekiwane wpływy',
  outflow: 'Oczekiwane wydatki',
  both: 'Przewidywane płatności',
};

const SOURCE_LABELS: Record<ExpectedPaymentBreakdownItem['sourceType'], string> = {
  tranza: 'Transza',
  koszt: 'Koszt',
  wycena: 'Wycena',
};

/**
 * Modal grupy A (tylko podgląd — zamyka się na kliknięcie tła, Esc, przycisk X oraz Zamknij)
 * prezentujący pozycje składające się na kafle „Oczekiwane wpływy”, „Oczekiwane wydatki”
 * i „Przewidywane płatności” w widoku Ekonomii.
 */
export const ExpectedPaymentsBreakdownModal: React.FC<ExpectedPaymentsBreakdownModalProps> = ({
  breakdown,
  onClose,
  onSelectItem,
}) => {
  const isOpen = breakdown !== null;
  const isDark = useIsDarkTheme();
  const titleId = useId();
  const descId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useFocusTrap({
    isOpen,
    onClose,
    containerRef: panelRef,
    initialFocusRef: closeButtonRef,
  });

  const { backdropProps } = useDismissOnOutsideClick({
    isOpen,
    mode: 'dismiss',
    panelRef,
    onDismiss: onClose,
  });

  if (!breakdown) return null;

  const { kind, amountMode, datedItems, undatedItems } = breakdown;
  const titleText = MODAL_TITLES[kind];
  const modeLabel = amountMode === 'gross' ? 'brutto / ZW bez VAT' : 'netto / ZW brutto';
  const showSigned = kind === 'both';

  const formatRowAmount = (item: ExpectedPaymentBreakdownItem): string => {
    if (showSigned) {
      return item.direction === 'wplyw'
        ? `+${formatPln(item.displayAmount)}`
        : formatSignedPln(-item.displayAmount);
    }
    return formatPln(item.displayAmount);
  };

  const renderItemRow = (item: ExpectedPaymentBreakdownItem, isUndated: boolean) => {
    const isInflow = item.direction === 'wplyw';
    const directionLabel = isInflow ? 'Wpływ' : 'Wydatek';

    return (
      <li
        key={item.key}
        data-testid={`expected-payment-item-${item.sourceType}-${item.itemId}`}
        data-undated={isUndated ? 'true' : undefined}
      >
        <button
          type="button"
          data-testid={`expected-payment-open-${item.sourceType}-${item.itemId}`}
          onClick={() => onSelectItem(item)}
          className="w-full text-left px-3 py-2.5 flex flex-col gap-1.5 md:grid md:grid-cols-[6.75rem_minmax(0,1.25fr)_minmax(0,0.95fr)_6.5rem_minmax(0,1.35fr)_7.75rem] md:items-center md:gap-3 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50 active:bg-slate-100 dark:active:bg-slate-800 focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 focus-visible:-outline-offset-2 motion-safe:transition-colors motion-reduce:transition-none"
        >
          <span className="flex items-center justify-between gap-2 md:contents">
            <span
              className={`whitespace-nowrap ${
                isUndated
                  ? 'text-[11px] font-semibold text-amber-900 dark:text-amber-200'
                  : 'font-mono tabular-nums text-slate-800 dark:text-slate-200'
              }`}
            >
              {isUndated ? 'Bez terminu' : item.dueDate}
            </span>
            <span
              className={`md:order-6 text-right font-semibold tabular-nums whitespace-nowrap ${
                isInflow
                  ? 'text-emerald-800 dark:text-emerald-300'
                  : 'text-rose-800 dark:text-rose-300'
              }`}
            >
              {formatRowAmount(item)}
            </span>
          </span>

          <span className="md:order-2 text-slate-900 dark:text-slate-100 min-w-0">
            <span className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
              {item.projectKey && (
                <span className="font-mono text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                  {item.projectKey}
                </span>
              )}
              <span className="font-medium break-words">
                {item.projectName || (item.projectKey ? '' : item.projectId)}
              </span>
            </span>
          </span>

          <span className="md:order-3 min-w-0">
            {item.company ? (
              <span className="inline-flex items-center gap-1.5 max-w-full">
                <span
                  style={getCompanyBadgeColors(item.company, isDark ? 'dark' : 'light')}
                  className="text-[11px] font-bold px-1.5 py-0.5 rounded border shrink-0"
                >
                  {item.company.letter}
                </span>
                <span className="text-slate-900 dark:text-slate-100 font-medium truncate">
                  {item.company.name}
                </span>
              </span>
            ) : (
              <span className="text-slate-700 dark:text-slate-300">Brak firmy</span>
            )}
          </span>

          <span className="md:order-4 whitespace-nowrap">
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] font-semibold ${
                isInflow
                  ? 'bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950/70 dark:text-emerald-200 dark:border-emerald-700'
                  : 'bg-rose-100 text-rose-800 border-rose-300 dark:bg-rose-950/70 dark:text-rose-200 dark:border-rose-700'
              }`}
            >
              {isInflow ? (
                <ArrowDownLeft className="w-3 h-3" aria-hidden="true" />
              ) : (
                <ArrowUpRight className="w-3 h-3" aria-hidden="true" />
              )}
              <span>{directionLabel}</span>
            </span>
          </span>

          <span className="md:order-5 text-slate-800 dark:text-slate-200 break-words min-w-0">
            <span>{item.description}</span>
            <span className="ml-1.5 text-[10px] font-medium text-slate-600 dark:text-slate-300">
              ({SOURCE_LABELS[item.sourceType]})
            </span>
          </span>

          <span className="sr-only"> — otwórz w ekonomii projektu</span>
        </button>
      </li>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-[1px]"
      {...backdropProps}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-testid="expected-payments-breakdown-modal"
        data-tile-kind={kind}
        className="w-full max-w-4xl max-h-[85vh] flex flex-col rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl overflow-hidden"
      >
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="min-w-0 space-y-1">
            <h2
              id={titleId}
              className="text-base font-bold text-slate-900 dark:text-white leading-snug"
            >
              {titleText}
            </h2>
            <p
              id={descId}
              className="text-xs text-slate-700 dark:text-slate-300 flex flex-wrap items-center gap-x-3 gap-y-1"
            >
              <span>
                {showSigned ? 'Saldo z terminem (kafel): ' : 'Suma z terminem (kafel): '}
                <strong
                  data-testid="expected-payments-header-total"
                  className={`font-bold tabular-nums ${
                    showSigned
                      ? breakdown.datedTotalAmount >= 0
                        ? 'text-emerald-800 dark:text-emerald-300'
                        : 'text-rose-800 dark:text-rose-300'
                      : kind === 'inflow'
                        ? 'text-emerald-800 dark:text-emerald-300'
                        : 'text-rose-800 dark:text-rose-300'
                  }`}
                >
                  {showSigned
                    ? formatSignedPln(breakdown.datedTotalAmount)
                    : formatPln(breakdown.datedTotalAmount)}
                </strong>
              </span>
              <span>Tryb: {modeLabel}</span>
              <span>Pozycji z terminem: {datedItems.length}</span>
              {undatedItems.length > 0 && (
                <span className="text-amber-900 dark:text-amber-200 font-medium">
                  Bez terminu (poza kaflem): {undatedItems.length}
                </span>
              )}
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="Zamknij"
            data-testid="expected-payments-close-icon"
            className="p-1.5 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-300 dark:hover:text-white dark:hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <ScrollRegion
          label={`Lista pozycji dla kafla ${titleText}`}
          className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-4"
        >
          {datedItems.length === 0 && undatedItems.length === 0 ? (
            <div
              data-testid="expected-payments-empty"
              className="py-10 text-center text-sm text-slate-700 dark:text-slate-300 border border-dashed border-slate-300 dark:border-slate-700 rounded-lg"
            >
              Brak nieopłaconych pozycji dla bieżących filtrów.
            </div>
          ) : (
            <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden bg-white dark:bg-slate-900">
              <div
                aria-hidden="true"
                className="hidden md:grid md:grid-cols-[6.75rem_minmax(0,1.25fr)_minmax(0,0.95fr)_6.5rem_minmax(0,1.35fr)_7.75rem] md:items-center md:gap-3 px-3 py-2 bg-slate-50 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200 border-b border-slate-200 dark:border-slate-700 text-xs font-semibold"
              >
                <span className="whitespace-nowrap">Data</span>
                <span>Projekt</span>
                <span>Firma</span>
                <span className="whitespace-nowrap">Kierunek</span>
                <span>Opis</span>
                <span className="text-right whitespace-nowrap">Kwota</span>
              </div>

              {datedItems.length > 0 && (
                <ul
                  data-testid="expected-payments-dated-list"
                  className="divide-y divide-slate-200 dark:divide-slate-800 text-xs"
                >
                  {datedItems.map((item) => renderItemRow(item, false))}
                </ul>
              )}

              {datedItems.length > 0 && (
                <div
                  data-testid="expected-payments-dated-summary"
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white border-t border-slate-300 dark:border-slate-700 text-xs font-bold"
                >
                  <span>
                    {showSigned
                      ? `Saldo pozycji z terminem (${datedItems.length})`
                      : `Suma pozycji z terminem (${datedItems.length})`}
                  </span>
                  <span
                    data-testid="expected-payments-dated-sum-value"
                    className="tabular-nums"
                  >
                    {showSigned
                      ? formatSignedPln(breakdown.datedTotalAmount)
                      : formatPln(breakdown.datedTotalAmount)}
                  </span>
                </div>
              )}

              {undatedItems.length > 0 && (
                <div
                  data-testid="expected-payments-undated-section"
                  className={datedItems.length > 0 ? 'border-t-2 border-amber-300 dark:border-amber-700' : ''}
                >
                  <div className="px-3 py-2 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 border-b border-amber-200 dark:border-amber-800 text-[11px] font-semibold flex flex-wrap items-center justify-between gap-2">
                    <span>
                      Pozycje bez terminu ({undatedItems.length}) — nieuwzględnione w sumie kafla
                    </span>
                    <span
                      data-testid="expected-payments-undated-sum-value"
                      className="tabular-nums font-bold"
                    >
                      {showSigned
                        ? formatSignedPln(breakdown.undatedTotalAmount)
                        : formatPln(breakdown.undatedTotalAmount)}
                    </span>
                  </div>
                  <ul
                    data-testid="expected-payments-undated-list"
                    className="divide-y divide-slate-200 dark:divide-slate-800 text-xs"
                  >
                    {undatedItems.map((item) => renderItemRow(item, true))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </ScrollRegion>

        <div className="flex items-center justify-between gap-3 px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/80">
          <span className="text-[11px] text-slate-700 dark:text-slate-300">
            Kliknij pozycję, aby przejść do jej wiersza w ekonomii projektu.
          </span>
          <button
            type="button"
            onClick={onClose}
            data-testid="expected-payments-close-btn"
            className="px-3.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 shrink-0"
          >
            Zamknij
          </button>
        </div>
      </div>
    </div>
  );
};
