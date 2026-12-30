import React, { useId, useMemo } from 'react';
import { Landmark, X } from 'lucide-react';
import type { OfficeRecord } from '../../types';

export interface OfficeFilterSelectProps {
  offices: readonly OfficeRecord[];
  value: string;
  onChange: (nextOfficeId: string) => void;
}

export const OfficeFilterSelect: React.FC<OfficeFilterSelectProps> = ({
  offices,
  value,
  onChange,
}) => {
  const selectId = useId();
  const sortedOffices = useMemo(
    () =>
      [...offices]
        .filter((o) => o && typeof o.id === 'string' && o.id.trim() !== '')
        .sort((a, b) => a.name.localeCompare(b.name, 'pl')),
    [offices]
  );

  const activeValue = value || 'all';
  const isFiltered = activeValue !== 'all';

  return (
    <div
      data-testid="workspace-office-filter"
      className="inline-flex items-center gap-1.5 min-w-0 max-w-full shrink-0"
    >
      <label
        htmlFor={selectId}
        className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-700 dark:text-slate-300 whitespace-nowrap"
      >
        <Landmark className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400 shrink-0" aria-hidden="true" />
        <span>Urzędy</span>
      </label>

      <div className="inline-flex items-center gap-1 min-w-0">
        <select
          id={selectId}
          data-testid="workspace-office-filter-select"
          value={activeValue}
          onChange={(e) => onChange(e.target.value || 'all')}
          className={`px-2 py-1 rounded-lg text-[11px] font-semibold border transition-colors max-w-[200px] focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-600 ${
            isFiltered
              ? 'bg-sky-700 text-white border-sky-800 dark:bg-sky-700 dark:text-white dark:border-sky-400'
              : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border-slate-300 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700'
          }`}
        >
          <option value="all" className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100">
            Wszystkie
          </option>
          {sortedOffices.map((office) => (
            <option
              key={office.id}
              value={office.id}
              className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100"
            >
              {office.name}
            </option>
          ))}
        </select>

        {isFiltered && (
          <button
            type="button"
            data-testid="workspace-office-filter-clear"
            onClick={() => onChange('all')}
            aria-label="Wyczyść filtr urzędu"
            title="Wyczyść filtr urzędu"
            className="inline-flex items-center justify-center w-6 h-6 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-600 shrink-0"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
};

export default OfficeFilterSelect;
