import React, { useMemo } from 'react';
import { Building2, Check } from 'lucide-react';
import type { Company } from '../../types';
import type { ProjectCompanyFilter } from '../../utils/projectFilters';

export interface CompanyFilterButtonsProps {
  companies: readonly Company[];
  value: ProjectCompanyFilter;
  onChange: (next: ProjectCompanyFilter) => void;
  ariaLabel?: string;
}

export const CompanyFilterButtons: React.FC<CompanyFilterButtonsProps> = ({
  companies,
  value,
  onChange,
  ariaLabel = 'Filtruj projekty według firmy',
}) => {
  const activeCompanies = useMemo(
    () =>
      companies
        .filter((c) => c && c.isActive)
        .sort((a, b) => a.letter.localeCompare(b.letter, 'pl')),
    [companies]
  );

  const btnBase =
    'inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-colors whitespace-nowrap shrink-0 border focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-600';
  const btnActive =
    'bg-sky-700 text-white border-sky-800 dark:bg-sky-700 dark:text-white dark:border-sky-400 shadow-2xs';
  const btnIdle =
    'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border-slate-300 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700';

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      data-testid="workspace-company-filter"
      className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full"
    >
      <button
        type="button"
        data-testid="workspace-company-filter-all"
        aria-pressed={value === 'all'}
        onClick={() => onChange('all')}
        className={`${btnBase} ${value === 'all' ? btnActive : btnIdle}`}
      >
        {value === 'all' ? (
          <Check className="w-3 h-3 shrink-0" aria-hidden="true" />
        ) : (
          <Building2 className="w-3 h-3 shrink-0" aria-hidden="true" />
        )}
        <span>Wszystkie</span>
        {value === 'all' && <span className="sr-only"> (aktywny filtr)</span>}
      </button>

      {activeCompanies.map((comp) => {
        const isActive = value === comp.id;
        return (
          <button
            key={comp.id}
            type="button"
            data-testid={`workspace-company-filter-${comp.id}`}
            aria-pressed={isActive}
            onClick={() => onChange(comp.id)}
            className={`${btnBase} ${isActive ? btnActive : btnIdle}`}
          >
            {isActive && <Check className="w-3 h-3 shrink-0" aria-hidden="true" />}
            <span>
              {comp.letter} - {comp.name}
            </span>
            {comp.vatPayer === false && (
              <span
                className={`px-1 py-0.2 rounded text-[10px] font-semibold border ${
                  isActive
                    ? 'bg-amber-100 text-amber-950 border-amber-200'
                    : 'bg-amber-100 dark:bg-amber-950/70 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700'
                }`}
              >
                Zwolniona z VAT
              </span>
            )}
            {isActive && <span className="sr-only"> (aktywny filtr)</span>}
          </button>
        );
      })}

      <button
        type="button"
        data-testid="workspace-company-filter-none"
        aria-pressed={value === 'none'}
        onClick={() => onChange('none')}
        className={`${btnBase} ${value === 'none' ? btnActive : btnIdle}`}
      >
        {value === 'none' && <Check className="w-3 h-3 shrink-0" aria-hidden="true" />}
        <span>Bez firmy</span>
        {value === 'none' && <span className="sr-only"> (aktywny filtr)</span>}
      </button>
    </div>
  );
};

export default CompanyFilterButtons;
