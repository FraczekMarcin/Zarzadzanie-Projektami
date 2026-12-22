import React, { useId, useState } from 'react';
import { ChevronDown, SlidersHorizontal } from 'lucide-react';
import { ScrollRegion } from './ScrollRegion';

export interface ViewShellProps {
  /** Opis przewijanego obszaru zawartości po polsku (aria-label dla ScrollRegion). */
  label: string;
  /** Pasek tytułu, przełączników i głównych akcji widoku (nie przewija się). */
  header: React.ReactNode;
  /** Opcjonalna sekcja filtrów i podsumowania (na ekranach < 768 px zwijana pod przyciskiem „Filtry”). */
  filters?: React.ReactNode;
  /** Etykieta przycisku zwijania filtrów na urządzeniach mobilnych (domyślnie „Filtry”). */
  filtersLabel?: string;
  /** Liczba aktywnych filtrów wyświetlana na przycisku mobilnym. */
  activeFiltersCount?: number;
  /** Dodatkowa akcja wyświetlana obok przycisku „Filtry” na ekranach < 768 px. */
  mobileFilterActions?: React.ReactNode;
  /** Opcjonalna stopka pod zawartością (np. paginacja, legenda), nie przewija się. */
  footer?: React.ReactNode;
  /** Tryb zawartości: 'scroll' (jeden ScrollRegion) lub 'custom' (np. Kanban na desktopie / Gantt). */
  contentMode?: 'scroll' | 'custom';
  /** Dodatkowe klasy głównego kontenera ViewShell. */
  className?: string;
  /** Dodatkowe klasy stałego nagłówka. */
  headerClassName?: string;
  /** Dodatkowe klasy kontenera zawartości. */
  contentClassName?: string;
  /** Referencja przekazywana do ScrollRegion w trybie 'scroll'. */
  contentRef?: React.Ref<HTMLDivElement>;
  /** Identyfikator data-testid kontenera ViewShell. */
  testId?: string;
  /** Opcjonalna referencja do głównego kontenera ViewShell. */
  rootRef?: React.Ref<HTMLDivElement>;
  /** Identyfikator data-testid kontenera zawartości (domyślnie 'view-shell-content'). */
  contentTestId?: string;
  children: React.ReactNode;
}

/**
 * Wspólna powłoka widoku zapewniająca stały pasek narzędzi/filtrów oraz przewijaną zawartość
 * wypełniającą dostępną wysokość pod paskiem aplikacji (bez przewijania całego dokumentu).
 */
export const ViewShell: React.FC<ViewShellProps> = ({
  label,
  header,
  filters,
  filtersLabel = 'Filtry',
  activeFiltersCount,
  mobileFilterActions,
  footer,
  contentMode = 'scroll',
  className = '',
  headerClassName = '',
  contentClassName = '',
  contentRef,
  testId,
  rootRef,
  contentTestId = 'view-shell-content',
  children,
}) => {
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const filtersRegionId = useId();

  return (
    <div
      ref={rootRef}
      data-testid={testId}
      className={`flex-1 min-h-0 flex flex-col gap-2.5 sm:gap-3 ${className}`}
    >
      <div
        data-testid="view-shell-header"
        className={`shrink-0 relative z-20 flex flex-col gap-2 ${headerClassName}`}
      >
        {header}

        {filters && (
          <div className="flex flex-col gap-2">
            <div className="flex md:hidden items-center justify-between gap-2">
              <button
                type="button"
                aria-expanded={mobileFiltersOpen}
                aria-controls={filtersRegionId}
                onClick={() => setMobileFiltersOpen((prev) => !prev)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 text-xs font-semibold transition-colors"
              >
                <SlidersHorizontal className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                <span>{filtersLabel}</span>
                {typeof activeFiltersCount === 'number' && activeFiltersCount > 0 && (
                  <span className="inline-flex items-center justify-center min-w-[18px] h-4 px-1 rounded-full bg-sky-700 text-white text-[10px] font-bold tabular-nums">
                    {activeFiltersCount}
                  </span>
                )}
                <ChevronDown
                  className={`w-3.5 h-3.5 transition-transform ${mobileFiltersOpen ? 'rotate-180' : ''}`}
                  aria-hidden="true"
                />
              </button>
              {mobileFilterActions}
            </div>

            <div
              id={filtersRegionId}
              className={mobileFiltersOpen ? 'block' : 'hidden md:block'}
            >
              {filters}
            </div>
          </div>
        )}
      </div>

      {contentMode === 'scroll' ? (
        <ScrollRegion
          ref={contentRef}
          label={label}
          data-testid={contentTestId}
          className={`flex-1 min-h-0 overflow-auto ${contentClassName}`}
        >
          {children}
        </ScrollRegion>
      ) : (
        <div
          data-testid={contentTestId}
          className={`flex-1 min-h-0 flex flex-col ${contentClassName}`}
        >
          {children}
        </div>
      )}

      {footer && (
        <div data-testid="view-shell-footer" className="shrink-0">
          {footer}
        </div>
      )}
    </div>
  );
};

export default ViewShell;
