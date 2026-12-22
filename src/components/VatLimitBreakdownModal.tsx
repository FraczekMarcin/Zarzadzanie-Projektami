import React, { useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, Gavel, X } from 'lucide-react';
import type { Company } from '../types';
import type { VatLimitUsageWithTendersRow } from '../utils/vatLimitTenders';
import { formatPln } from '../utils/economy';
import { getCompanyBadgeColors } from '../utils/colorContrast';
import {
  formatVatLimitPercent,
  getVatLimitStatusBadgeKind,
  getVatLimitStatusLabel,
  getVatLimitTenderBadgeLabel,
} from '../utils/vatLimitUi';
import { useIsDarkTheme } from '../hooks/useIsDarkTheme';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { ScrollRegion } from './ScrollRegion';

export interface VatLimitBreakdownModalProps {
  row: VatLimitUsageWithTendersRow | null;
  company?: Company;
  visibleProjectIds: ReadonlySet<string>;
  onClose: () => void;
  onSelectProject: (projectId: string) => void;
  onSelectTender?: (tenderId: string) => Promise<boolean> | boolean | void;
}

/**
 * Modal grupy A (tylko podgląd — brak Zapisz/Anuluj, zamyka się na kliknięcie tła i Esc)
 * prezentujący listę projektów i przetargów składających się na wiersz limitu przychodu VAT.
 */
export const VatLimitBreakdownModal: React.FC<VatLimitBreakdownModalProps> = ({
  row,
  company,
  visibleProjectIds,
  onClose,
  onSelectProject,
  onSelectTender,
}) => {
  const isOpen = row !== null;
  const isDark = useIsDarkTheme();
  const titleId = useId();
  const descId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [tenderError, setTenderError] = useState<string | null>(null);
  const [openingTenderId, setOpeningTenderId] = useState<string | null>(null);

  useEffect(() => {
    setTenderError(null);
    setOpeningTenderId(null);
  }, [row?.companyId, row?.year, isOpen]);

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

  if (!row) return null;

  const badgeKind = getVatLimitStatusBadgeKind(row);
  const statusLabel = getVatLimitStatusLabel(row);
  const pctText = formatVatLimitPercent(row.percent);
  const statusBadgeClass =
    badgeKind === 'exceeded'
      ? 'bg-rose-100 text-rose-800 border-rose-300 dark:bg-rose-950/70 dark:text-rose-200 dark:border-rose-700'
      : badgeKind === 'warning'
        ? 'bg-amber-100 text-amber-900 border-amber-300 dark:bg-amber-950/70 dark:text-amber-200 dark:border-amber-700'
        : 'bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-950/70 dark:text-emerald-200 dark:border-emerald-700';

  const items = Array.isArray(row.items) ? row.items : [];
  const itemsTotal = row.itemsTotal ?? {
    invoicedPln: row.invoicedPln,
    plannedPln: row.plannedPln + (row.tendersPln || 0),
    totalPln: row.usedPln,
  };

  const handleOpenTender = async (tenderId: string) => {
    if (!onSelectTender || openingTenderId) return;
    setTenderError(null);
    setOpeningTenderId(tenderId);
    try {
      const result = await onSelectTender(tenderId);
      if (result === false) {
        setTenderError('Nie znaleziono przetargu');
        return;
      }
      onClose();
    } catch {
      setTenderError('Nie znaleziono przetargu');
    } finally {
      setOpeningTenderId(null);
    }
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
        data-testid="vat-limit-breakdown-modal"
        className="w-full max-w-3xl max-h-[85vh] flex flex-col rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl overflow-hidden"
      >
        <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span
                style={
                  company ? getCompanyBadgeColors(company, isDark ? 'dark' : 'light') : undefined
                }
                className="text-[11px] font-bold px-1.5 py-0.5 rounded border shrink-0"
              >
                {row.companyLetter}
              </span>
              <h2
                id={titleId}
                className="text-base font-bold text-slate-900 dark:text-white leading-snug"
              >
                Wykorzystanie limitu przychodu — {row.companyName} ({row.year})
              </h2>
            </div>
            <p
              id={descId}
              className="text-xs text-slate-600 dark:text-slate-300 flex flex-wrap items-center gap-x-3 gap-y-1"
            >
              <span>
                Limit:{' '}
                <strong className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                  {formatPln(row.limitPln)}
                </strong>
              </span>
              <span>
                Wykorzystano:{' '}
                <strong className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                  {formatPln(row.usedPln)}
                </strong>{' '}
                ({pctText})
              </span>
              <span>
                Pozostało:{' '}
                <strong
                  className={`font-semibold tabular-nums ${
                    row.exceeded
                      ? 'text-rose-700 dark:text-rose-300'
                      : 'text-emerald-700 dark:text-emerald-300'
                  }`}
                >
                  {formatPln(row.remainingPln)}
                </strong>
              </span>
              <span
                className={`inline-block px-2 py-0.5 rounded border text-[11px] font-semibold ${statusBadgeClass}`}
              >
                {statusLabel}
              </span>
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="Zamknij"
            data-testid="vat-limit-breakdown-close-icon"
            className="p-1.5 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-slate-100 dark:text-slate-300 dark:hover:text-white dark:hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <ScrollRegion
          label="Szczegóły wykorzystania limitu przychodu"
          className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-3"
        >
          {tenderError && (
            <div
              role="alert"
              data-testid="vat-limit-breakdown-tender-error"
              className="flex items-center gap-2 rounded-lg border border-rose-300 dark:border-rose-700 bg-rose-50 dark:bg-rose-950/70 px-3 py-2 text-xs font-medium text-rose-900 dark:text-rose-100"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 text-rose-700 dark:text-rose-300" aria-hidden="true" />
              <span>{tenderError}</span>
            </div>
          )}

          {items.length === 0 ? (
            <div
              data-testid="vat-limit-breakdown-empty"
              className="py-10 text-center text-sm text-slate-600 dark:text-slate-300 border border-dashed border-slate-300 dark:border-slate-700 rounded-lg"
            >
              Brak projektów i przetargów wliczonych do limitu w tym roku.
            </div>
          ) : (
            <ScrollRegion
              label="Lista projektów i przetargów składających się na wykorzystanie limitu"
              className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg"
            >
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800/80 text-slate-700 dark:text-slate-200 border-b border-slate-200 dark:border-slate-700">
                  <tr>
                    <th scope="col" className="px-3 py-2 font-semibold">
                      Pozycja
                    </th>
                    <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                      Zafakturowane
                    </th>
                    <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                      Przewidywane
                    </th>
                    <th scope="col" className="px-3 py-2 font-semibold text-right whitespace-nowrap">
                      Razem
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {items.map((item) => {
                    const isTender = item.type === 'przetarg';
                    const canOpenProject = !isTender && visibleProjectIds.has(item.id);
                    const canOpenTender = isTender && Boolean(onSelectTender);
                    const labelText = item.number ? `${item.number} — ${item.name}` : item.name;
                    const tenderBadgeLabel = isTender
                      ? getVatLimitTenderBadgeLabel(item.status)
                      : '';
                    const tenderBadgeClass =
                      item.status === 'wygrany'
                        ? 'bg-emerald-100 text-emerald-900 border-emerald-300 dark:bg-emerald-950/70 dark:text-emerald-200 dark:border-emerald-700'
                        : 'bg-amber-100 text-amber-900 border-amber-300 dark:bg-amber-950/70 dark:text-amber-200 dark:border-amber-700';

                    return (
                      <tr
                        key={`${item.type}-${item.id}`}
                        data-testid={`vat-limit-breakdown-item-${item.type}-${item.id}`}
                        className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40"
                      >
                        <td className="px-3 py-2.5 min-w-[240px]">
                          <div className="flex items-center gap-2 min-w-0">
                            {isTender ? (
                              canOpenTender ? (
                                <button
                                  type="button"
                                  data-testid={`vat-limit-breakdown-open-tender-${item.id}`}
                                  disabled={openingTenderId === item.id}
                                  onClick={() => void handleOpenTender(item.id)}
                                  aria-label={`Otwórz przetarg (${tenderBadgeLabel}): ${labelText}`}
                                  className="group inline-flex items-center gap-2 text-left min-w-0 rounded-xs font-medium text-sky-800 hover:text-sky-950 dark:text-sky-300 dark:hover:text-sky-100 disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400"
                                >
                                  <span
                                    data-testid={`vat-limit-breakdown-tender-badge-${item.id}`}
                                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[11px] font-semibold shrink-0 whitespace-nowrap ${tenderBadgeClass}`}
                                  >
                                    <Gavel className="w-3 h-3" aria-hidden="true" />
                                    <span>{tenderBadgeLabel}</span>
                                  </span>
                                  <span className="break-words group-hover:underline">
                                    {item.number ? (
                                      <>
                                        <span className="font-mono text-[11px] text-slate-600 dark:text-slate-300 mr-1.5">
                                          {item.number}
                                        </span>
                                        <span>{item.name}</span>
                                      </>
                                    ) : (
                                      item.name
                                    )}
                                  </span>
                                  <ArrowRight
                                    className="w-3.5 h-3.5 shrink-0 opacity-70 group-hover:translate-x-0.5 transition-transform"
                                    aria-hidden="true"
                                  />
                                </button>
                              ) : (
                                <>
                                  <span
                                    data-testid={`vat-limit-breakdown-tender-badge-${item.id}`}
                                    className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[11px] font-semibold shrink-0 whitespace-nowrap ${tenderBadgeClass}`}
                                  >
                                    <Gavel className="w-3 h-3" aria-hidden="true" />
                                    <span>{tenderBadgeLabel}</span>
                                  </span>
                                  <span className="text-slate-900 dark:text-slate-100 font-medium break-words">
                                    {item.number ? (
                                      <>
                                        <span className="font-mono text-[11px] text-slate-600 dark:text-slate-300 mr-1.5">
                                          {item.number}
                                        </span>
                                        <span>{item.name}</span>
                                      </>
                                    ) : (
                                      item.name
                                    )}
                                  </span>
                                </>
                              )
                            ) : canOpenProject ? (
                              <button
                                type="button"
                                data-testid={`vat-limit-breakdown-open-project-${item.id}`}
                                onClick={() => onSelectProject(item.id)}
                                className="group inline-flex items-center gap-1.5 text-left font-medium text-sky-700 hover:text-sky-900 dark:text-sky-300 dark:hover:text-sky-100 hover:underline focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 rounded-xs"
                                aria-label={`Otwórz ekonomię projektu: ${labelText}`}
                              >
                                <span className="break-words">
                                  {item.number ? (
                                    <>
                                      <span className="font-mono text-[11px] mr-1.5">
                                        {item.number}
                                      </span>
                                      <span>{item.name}</span>
                                    </>
                                  ) : (
                                    item.name
                                  )}
                                </span>
                                <ArrowRight
                                  className="w-3.5 h-3.5 shrink-0 opacity-70 group-hover:translate-x-0.5 transition-transform"
                                  aria-hidden="true"
                                />
                              </button>
                            ) : (
                              <span className="text-slate-900 dark:text-slate-100 font-medium break-words">
                                {item.number ? (
                                  <>
                                    <span className="font-mono text-[11px] text-slate-600 dark:text-slate-300 mr-1.5">
                                      {item.number}
                                    </span>
                                    <span>{item.name}</span>
                                  </>
                                ) : (
                                  item.name
                                )}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                          {formatPln(item.invoicedPln)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-slate-800 dark:text-slate-200 whitespace-nowrap">
                          {formatPln(item.plannedPln)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                          {formatPln(item.totalPln)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot
                  data-testid="vat-limit-breakdown-summary"
                  className="bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white border-t-2 border-slate-300 dark:border-slate-600"
                >
                  <tr>
                    <th scope="row" className="px-3 py-2.5 font-bold">
                      Suma pozycji ({items.length})
                    </th>
                    <td
                      data-testid="vat-limit-breakdown-sum-invoiced"
                      className="px-3 py-2.5 text-right tabular-nums font-bold whitespace-nowrap"
                    >
                      {formatPln(itemsTotal.invoicedPln)}
                    </td>
                    <td
                      data-testid="vat-limit-breakdown-sum-planned"
                      className="px-3 py-2.5 text-right tabular-nums font-bold whitespace-nowrap"
                    >
                      {formatPln(itemsTotal.plannedPln)}
                    </td>
                    <td
                      data-testid="vat-limit-breakdown-sum-total"
                      className="px-3 py-2.5 text-right tabular-nums font-bold whitespace-nowrap"
                    >
                      {formatPln(itemsTotal.totalPln)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </ScrollRegion>
          )}
        </ScrollRegion>

        <div className="flex items-center justify-between gap-3 px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/80">
          <span className="text-[11px] text-slate-600 dark:text-slate-300">
            {onSelectTender
              ? 'Kliknij projekt, aby przejść do jego ekonomii, lub przetarg, aby otworzyć jego szczegóły.'
              : 'Kliknij projekt, aby przejść do jego ekonomii.'}
          </span>
          <button
            type="button"
            onClick={onClose}
            data-testid="vat-limit-breakdown-close-btn"
            className="px-3.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold focus-visible:outline-2 focus-visible:outline-sky-600 dark:focus-visible:outline-sky-400 shrink-0"
          >
            Zamknij
          </button>
        </div>
      </div>
    </div>
  );
};
