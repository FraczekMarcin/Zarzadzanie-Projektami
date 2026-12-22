import React, { useMemo } from 'react';
import { Filter, Search } from 'lucide-react';
import type { Client, ProjectStatusOption, ProjectTypeOption } from '../../types';
import { ClientCombobox } from '../ClientCombobox';
import {
  getOrderedProjectStatuses,
  getOrderedProjectSubtypes,
  getOrderedProjectTypes,
} from '../../utils/projectMeta';
import type { ProjectFiltersState, ProjectStatusCounts } from '../../utils/projectFilters';
import type { ProjectListSortDirection, ProjectListSortKey } from './projectsViewUtils';

export interface ProjectFiltersSortConfig {
  sortKey: ProjectListSortKey | null;
  sortDir: ProjectListSortDirection;
  onChange: (key: ProjectListSortKey | null, dir: ProjectListSortDirection) => void;
}

export interface ProjectFiltersBarProps {
  idPrefix: string;
  filters: ProjectFiltersState;
  onChange: (next: ProjectFiltersState) => void;
  statusCounts: ProjectStatusCounts;
  projectStatuses: readonly ProjectStatusOption[];
  projectTypes: readonly ProjectTypeOption[];
  clients: Client[];
  showClientFilter: boolean;
  showSearch?: boolean;
  showStatusChips?: boolean;
  statusChipsSlot?: React.ReactNode;
  sort?: ProjectFiltersSortConfig;
  actionsSlot?: React.ReactNode;
  compact?: boolean;
}

export const ProjectFiltersBar: React.FC<ProjectFiltersBarProps> = ({
  idPrefix,
  filters,
  onChange,
  statusCounts,
  projectStatuses,
  projectTypes,
  clients,
  showClientFilter,
  showSearch = true,
  showStatusChips = true,
  statusChipsSlot,
  sort,
  actionsSlot,
  compact = false,
}) => {
  const orderedStatuses = useMemo(
    () => getOrderedProjectStatuses(projectStatuses as ProjectStatusOption[]),
    [projectStatuses]
  );

  const orderedProjectTypes = useMemo(
    () => getOrderedProjectTypes(projectTypes as ProjectTypeOption[]),
    [projectTypes]
  );

  const filterSelectedTypeObj = useMemo(
    () =>
      filters.typeId !== 'all' && filters.typeId !== 'none'
        ? orderedProjectTypes.find((t) => t.id === filters.typeId)
        : undefined,
    [filters.typeId, orderedProjectTypes]
  );

  const filterSubtypeOptions = useMemo(
    () => (filterSelectedTypeObj ? getOrderedProjectSubtypes(filterSelectedTypeObj) : []),
    [filterSelectedTypeObj]
  );

  const searchInputId = `${idPrefix}-search-input`;
  const statusSelectId = `${idPrefix}-status-filter`;
  const typeSelectId = `${idPrefix}-type-filter`;
  const subtypeSelectId = `${idPrefix}-subtype-filter`;
  const clientFilterId = `${idPrefix}-client-filter`;
  const sortSelectId = `${idPrefix}-sort-select`;

  const update = (patch: Partial<ProjectFiltersState>) => {
    onChange({ ...filters, ...patch });
  };

  const chipPadding = compact ? 'px-2.5 py-0.5 text-[11px]' : 'px-3 py-1 text-xs';
  const controlPy = compact ? 'py-1' : 'py-1.5';

  return (
    <div
      data-testid={`${idPrefix}-filters-bar`}
      className={compact ? 'space-y-1.5 min-w-0 max-w-full' : 'space-y-2.5 min-w-0 max-w-full'}
    >
      {statusChipsSlot
        ? statusChipsSlot
        : showStatusChips && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-400 mr-0.5 flex items-center gap-1">
                <Filter className="w-3 h-3" aria-hidden="true" />
                <span>Filtruj stan projektów:</span>
              </span>

              <button
                type="button"
                aria-pressed={filters.statusGroup === 'all'}
                onClick={() => update({ statusGroup: 'all' })}
                className={`${chipPadding} rounded-full font-semibold transition-all whitespace-nowrap ${
                  filters.statusGroup === 'all'
                    ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900 shadow-xs'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                }`}
              >
                Wszystkie ({statusCounts.all})
              </button>

              <button
                type="button"
                aria-pressed={filters.statusGroup === 'critical'}
                onClick={() => update({ statusGroup: 'critical' })}
                className={`${chipPadding} rounded-full font-semibold flex items-center gap-1 transition-all whitespace-nowrap ${
                  filters.statusGroup === 'critical'
                    ? 'bg-rose-700 text-white shadow-xs'
                    : 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-900/40 hover:bg-rose-100'
                }`}
              >
                <span>
                  <span aria-hidden="true">🔴 </span>Krytyczne ({statusCounts.critical})
                </span>
              </button>

              <button
                type="button"
                aria-pressed={filters.statusGroup === 'blocked'}
                onClick={() => update({ statusGroup: 'blocked' })}
                className={`${chipPadding} rounded-full font-semibold flex items-center gap-1 transition-all whitespace-nowrap ${
                  filters.statusGroup === 'blocked'
                    ? 'bg-amber-700 text-white shadow-xs'
                    : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-900/40 hover:bg-amber-100'
                }`}
              >
                <span>
                  <span aria-hidden="true">🔒 </span>Zablokowane ({statusCounts.blocked})
                </span>
              </button>

              <button
                type="button"
                aria-pressed={filters.statusGroup === 'in_progress'}
                onClick={() => update({ statusGroup: 'in_progress' })}
                className={`${chipPadding} rounded-full font-semibold flex items-center gap-1 transition-all whitespace-nowrap ${
                  filters.statusGroup === 'in_progress'
                    ? 'bg-sky-700 text-white shadow-xs'
                    : 'bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-900/40 hover:bg-sky-100'
                }`}
              >
                <span>
                  <span aria-hidden="true">⚡ </span>W toku ({statusCounts.inProgress})
                </span>
              </button>

              <button
                type="button"
                aria-pressed={filters.statusGroup === 'completed'}
                onClick={() => update({ statusGroup: 'completed' })}
                className={`${chipPadding} rounded-full font-semibold flex items-center gap-1 transition-all whitespace-nowrap ${
                  filters.statusGroup === 'completed'
                    ? 'bg-emerald-700 text-white shadow-xs'
                    : 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-900/40 hover:bg-emerald-100'
                }`}
              >
                <span>
                  <span aria-hidden="true">✅ </span>Ukończone ({statusCounts.completed})
                </span>
              </button>
            </div>
          )}

      <div className="flex flex-wrap items-center gap-2 min-w-0">
        {showSearch && (
          <div className="relative flex-1 min-w-[180px] max-w-xs">
            <Search
              className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              id={searchInputId}
              type="search"
              value={filters.searchQuery}
              onChange={(e) => update({ searchQuery: e.target.value })}
              aria-label="Szukaj projektu po nazwie, nazwie skróconej lub kodzie"
              placeholder="Szukaj projektu (nazwa, skrót, kod)..."
              className={`w-full pl-8 pr-2.5 ${controlPy} rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-600`}
            />
          </div>
        )}

        <div className="flex items-center gap-1.5 min-w-0">
          <label
            htmlFor={statusSelectId}
            className="text-[11px] font-semibold text-slate-600 dark:text-slate-400 shrink-0"
          >
            Stan:
          </label>
          <select
            id={statusSelectId}
            value={filters.exactStatus}
            onChange={(e) => update({ exactStatus: e.target.value })}
            className={`min-w-0 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 ${controlPy} text-xs text-slate-900 dark:text-white`}
          >
            <option value="all">Wszystkie stany</option>
            {orderedStatuses.map((st) => (
              <option key={st.id} value={st.id}>
                {st.label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-1.5 min-w-0">
          <label
            htmlFor={typeSelectId}
            className="text-[11px] font-semibold text-slate-600 dark:text-slate-400 shrink-0"
          >
            Rodzaj:
          </label>
          <select
            id={typeSelectId}
            value={filters.typeId}
            onChange={(e) =>
              update({
                typeId: e.target.value,
                subtypeId: 'all',
              })
            }
            className={`min-w-0 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 ${controlPy} text-xs text-slate-900 dark:text-white`}
          >
            <option value="all">Wszystkie rodzaje</option>
            <option value="none">Brak rodzaju</option>
            {orderedProjectTypes.map((pt) => (
              <option key={pt.id} value={pt.id}>
                {pt.label}
              </option>
            ))}
          </select>
        </div>

        {filterSubtypeOptions.length > 0 && (
          <div className="flex items-center gap-1.5 min-w-0">
            <label
              htmlFor={subtypeSelectId}
              className="text-[11px] font-semibold text-slate-600 dark:text-slate-400 shrink-0"
            >
              Podrodzaj:
            </label>
            <select
              id={subtypeSelectId}
              value={filters.subtypeId}
              onChange={(e) => update({ subtypeId: e.target.value })}
              className={`min-w-0 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 ${controlPy} text-xs text-slate-900 dark:text-white`}
            >
              <option value="all">Wszystkie podrodzaje</option>
              <option value="none">Brak podrodzaju</option>
              {filterSubtypeOptions.map((st) => (
                <option key={st.id} value={st.id}>
                  {st.label}
                </option>
              ))}
            </select>
          </div>
        )}

        {showClientFilter && clients.length > 0 && (
          <div className="min-w-[180px] max-w-[260px] flex-1 sm:flex-initial">
            <ClientCombobox
              id={clientFilterId}
              ariaLabel="Filtruj po zamawiającym"
              clients={clients}
              value={filters.clientId}
              kindFilter="all"
              activeOnly={false}
              allowClear
              allLabel="Wszyscy zamawiający"
              placeholder="Wszyscy zamawiający..."
              compact
              onChange={(cid) => update({ clientId: cid })}
            />
          </div>
        )}

        {sort && (
          <div className="flex items-center gap-1.5 min-w-0">
            <label
              htmlFor={sortSelectId}
              className="text-[11px] font-semibold text-slate-600 dark:text-slate-400 shrink-0"
            >
              Sortuj:
            </label>
            <select
              id={sortSelectId}
              value={sort.sortKey ? `${sort.sortKey}:${sort.sortDir}` : ''}
              onChange={(e) => {
                const val = e.target.value;
                if (!val) {
                  sort.onChange(null, 'asc');
                } else {
                  const [k, d] = val.split(':') as [
                    ProjectListSortKey,
                    ProjectListSortDirection,
                  ];
                  sort.onChange(k, d === 'desc' ? 'desc' : 'asc');
                }
              }}
              className={`min-w-0 bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 ${controlPy} text-xs text-slate-900 dark:text-white`}
            >
              <option value="">Domyślna kolejność</option>
              <option value="name:asc">Nazwa (A–Z)</option>
              <option value="name:desc">Nazwa (Z–A)</option>
              <option value="key:asc">Numer (rosnąco)</option>
              <option value="key:desc">Numer (malejąco)</option>
              <option value="type:asc">Rodzaj (A–Z)</option>
              <option value="dueDate:asc">Termin (najbliższe)</option>
              <option value="progress:desc">Postęp (malejąco)</option>
              <option value="priority:asc">Priorytet</option>
              <option value="status:asc">Status</option>
            </select>
          </div>
        )}

        {actionsSlot && (
          <div className="sm:ml-auto flex flex-wrap items-center gap-2 shrink-0 max-w-full">
            {actionsSlot}
          </div>
        )}
      </div>
    </div>
  );
};
