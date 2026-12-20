import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown, Search, X, Check } from 'lucide-react';
import type { Company, Project, ProjectStatusOption, User } from '../../types';
import { findClientMatchHighlightRanges } from '../../utils/clients';
import { getCompanyBadgeColors } from '../../utils/colorContrast';
import {
  computeComboboxNextIndex,
  filterProjectSearchSuggestions,
  type ProjectCompanyFilter,
} from '../../utils/projectFilters';
import {
  getProjectDisplayName,
  hasDistinctShortName,
  resolveProjectStatus,
} from '../../utils/projectMeta';

export interface ProjectSearchComboboxProps {
  id?: string;
  projects: readonly Project[];
  companies: readonly Company[];
  projectStatuses: readonly ProjectStatusOption[];
  companyFilter: ProjectCompanyFilter;
  selectedProjectId: string | null;
  value: string;
  onChange: (query: string) => void;
  onSelectProject: (project: Project) => void;
  currentUser: User | null | undefined;
  isDarkTheme?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  compact?: boolean;
}

const HighlightedProjectText: React.FC<{ text: string; query: string }> = ({ text, query }) => {
  const ranges = useMemo(() => findClientMatchHighlightRanges(text, query), [text, query]);
  if (!query.trim() || ranges.length === 0) {
    return <>{text}</>;
  }

  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    const r = ranges[i];
    if (r.start > cursor) {
      parts.push(
        <React.Fragment key={`t-${i}-${cursor}`}>{text.slice(cursor, r.start)}</React.Fragment>
      );
    }
    const safeStart = Math.max(cursor, r.start);
    if (r.end > safeStart) {
      parts.push(
        <mark
          key={`m-${i}-${safeStart}`}
          className="bg-amber-200 dark:bg-amber-800 text-slate-900 dark:text-amber-50 rounded-2xs px-0.5 font-semibold"
        >
          {text.slice(safeStart, r.end)}
        </mark>
      );
      cursor = r.end;
    }
  }
  if (cursor < text.length) {
    parts.push(<React.Fragment key={`t-end-${cursor}`}>{text.slice(cursor)}</React.Fragment>);
  }
  return <>{parts}</>;
};

export const ProjectSearchCombobox: React.FC<ProjectSearchComboboxProps> = ({
  id = 'workspace-projects-search-input',
  projects,
  companies,
  projectStatuses,
  companyFilter,
  selectedProjectId,
  value,
  onChange,
  onSelectProject,
  currentUser,
  isDarkTheme = false,
  placeholder = 'Szukaj projektu (numer, nazwa, skrót)...',
  ariaLabel = 'Szukaj projektu po numerze, nazwie lub nazwie skróconej',
  compact = true,
}) => {
  const generatedId = useId();
  const inputId = id;
  const listboxId = `${generatedId}-listbox`;
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxRef = useRef<HTMLUListElement>(null);
  const suppressNextFocusOpenRef = useRef(false);

  const [isOpen, setIsOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(0);

  const companiesById = useMemo(() => {
    const map = new Map<string, Company>();
    for (const c of companies) {
      if (c && c.id) map.set(c.id, c);
    }
    return map;
  }, [companies]);

  const matchingProjects = useMemo(
    () =>
      filterProjectSearchSuggestions(projects, value, {
        companyFilter,
        currentUser,
      }),
    [projects, value, companyFilter, currentUser]
  );

  useEffect(() => {
    if (!isOpen) return;
    setHighlightedIndex(matchingProjects.length > 0 ? 0 : -1);
  }, [isOpen, value, companyFilter, matchingProjects.length]);

  useEffect(() => {
    if (!isOpen || highlightedIndex < 0) return;
    const optEl = document.getElementById(`${generatedId}-opt-${highlightedIndex}`);
    if (optEl && typeof optEl.scrollIntoView === 'function') {
      optEl.scrollIntoView({ block: 'nearest' });
    }
  }, [isOpen, highlightedIndex, generatedId]);

  useEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [isOpen]);

  const handleSelectProject = (project: Project) => {
    onSelectProject(project);
    setIsOpen(false);
  };

  const handleClear = () => {
    onChange('');
    setHighlightedIndex(0);
    inputRef.current?.focus();
  };

  const activeOptionId =
    isOpen && matchingProjects.length > 0 && highlightedIndex >= 0 && highlightedIndex < matchingProjects.length
      ? `${generatedId}-opt-${highlightedIndex}`
      : undefined;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setHighlightedIndex(
          computeComboboxNextIndex(-1, matchingProjects.length, e.key)
        );
      } else {
        setHighlightedIndex((prev) =>
          computeComboboxNextIndex(prev, matchingProjects.length, e.key as 'ArrowDown' | 'ArrowUp')
        );
      }
      return;
    }
    if (e.key === 'Home' || e.key === 'End') {
      if (isOpen && matchingProjects.length > 0) {
        e.preventDefault();
        setHighlightedIndex(
          computeComboboxNextIndex(highlightedIndex, matchingProjects.length, e.key)
        );
      }
      return;
    }
    if (e.key === 'Enter') {
      if (isOpen) {
        e.preventDefault();
        if (matchingProjects.length > 0) {
          const safeIdx = Math.min(Math.max(0, highlightedIndex), matchingProjects.length - 1);
          const target = matchingProjects[safeIdx];
          if (target) {
            handleSelectProject(target);
          }
        }
      }
      return;
    }
    if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        e.stopPropagation();
        setIsOpen(false);
      }
      return;
    }
    if (e.key === 'Tab') {
      if (isOpen) {
        setIsOpen(false);
      }
    }
  };

  const pyClass = compact ? 'py-1' : 'py-1.5';

  return (
    <div
      ref={containerRef}
      data-testid="workspace-project-search"
      className="relative flex-1 min-w-[200px] sm:min-w-[260px] max-w-sm"
    >
      <div className="relative flex items-center">
        <Search
          className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 absolute left-2.5 pointer-events-none"
          aria-hidden="true"
        />
        <input
          ref={inputRef}
          id={inputId}
          data-testid="workspace-project-search-input"
          type="text"
          role="combobox"
          autoComplete="off"
          aria-label={ariaLabel}
          aria-expanded={isOpen}
          aria-autocomplete="list"
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          placeholder={placeholder}
          value={value}
          onFocus={() => {
            if (suppressNextFocusOpenRef.current) {
              suppressNextFocusOpenRef.current = false;
              return;
            }
            if (value.trim()) {
              setIsOpen(true);
            }
          }}
          onClick={() => {
            suppressNextFocusOpenRef.current = false;
            if (!isOpen) {
              setIsOpen(true);
            }
          }}
          onChange={(e) => {
            const nextVal = e.target.value;
            onChange(nextVal);
            if (!isOpen) {
              setIsOpen(true);
            }
          }}
          onKeyDown={handleKeyDown}
          className={`w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 pl-8 ${
            value ? 'pr-14' : 'pr-8'
          } ${pyClass} text-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-600`}
        />

        <div className="absolute right-1.5 flex items-center gap-0.5">
          {value && (
            <button
              type="button"
              data-testid="workspace-project-search-clear"
              onClick={handleClear}
              aria-label="Wyczyść wyszukiwanie projektu"
              className="p-0.5 rounded text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            tabIndex={-1}
            aria-label={isOpen ? 'Zwiń listę projektów' : 'Rozwiń listę projektów'}
            onClick={() => {
              if (isOpen) {
                suppressNextFocusOpenRef.current = true;
              }
              setIsOpen((prev) => !prev);
              inputRef.current?.focus();
            }}
            className="p-0.5 rounded text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-100"
          >
            <ChevronDown
              className={`w-3.5 h-3.5 transition-transform ${isOpen ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      {isOpen && (
        <div className="absolute z-50 left-0 right-0 sm:min-w-[340px] mt-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xl overflow-hidden">
          <ul
            ref={listboxRef}
            id={listboxId}
            role="listbox"
            data-testid="workspace-project-search-listbox"
            aria-label="Pasujące projekty"
            className="max-h-[304px] overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 text-xs"
          >
            {matchingProjects.map((project, idx) => {
              const isHighlighted = highlightedIndex === idx;
              const isSelected = project.id === selectedProjectId;
              const comp = project.companyId ? companiesById.get(project.companyId) : undefined;
              const statusMeta = resolveProjectStatus(project.status, projectStatuses as ProjectStatusOption[]);
              const displayName = getProjectDisplayName(project);
              const showFullName = hasDistinctShortName(project);

              return (
                <li
                  key={project.id}
                  id={`${generatedId}-opt-${idx}`}
                  role="option"
                  aria-selected={isSelected}
                  data-testid="workspace-project-search-option"
                  data-project-id={project.id}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleSelectProject(project);
                  }}
                  onMouseEnter={() => setHighlightedIndex(idx)}
                  className={`px-3 py-2 cursor-pointer transition-colors ${
                    isHighlighted
                      ? 'bg-sky-50 dark:bg-sky-950/60 text-slate-900 dark:text-white'
                      : isSelected
                        ? 'bg-slate-50 dark:bg-slate-800/60 text-slate-900 dark:text-white'
                        : 'text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="font-mono text-[11px] font-bold text-slate-700 dark:text-slate-300 shrink-0">
                        <HighlightedProjectText text={project.key} query={value} />
                      </span>
                      <span className="font-semibold text-slate-900 dark:text-white truncate">
                        <HighlightedProjectText text={displayName} query={value} />
                      </span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {isSelected && (
                        <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-sky-700 dark:text-sky-300">
                          <Check className="w-3 h-3" aria-hidden="true" />
                          <span className="sr-only">Aktywny projekt</span>
                        </span>
                      )}
                      <span
                        className={`px-1.5 py-0.2 rounded text-[10px] font-semibold border whitespace-nowrap ${statusMeta.badgeClass}`}
                      >
                        {statusMeta.label}
                      </span>
                    </div>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-600 dark:text-slate-400">
                    {comp ? (
                      <span className="inline-flex items-center gap-1 min-w-0">
                        <span
                          style={getCompanyBadgeColors(comp, isDarkTheme ? 'dark' : 'light')}
                          className="font-mono text-[9px] font-bold px-1 rounded border shrink-0"
                        >
                          {comp.letter}
                        </span>
                        <span className="truncate">{comp.name}</span>
                      </span>
                    ) : (
                      <span className="text-slate-600 dark:text-slate-400">Bez firmy</span>
                    )}
                    {showFullName && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="truncate">
                          <HighlightedProjectText text={project.name} query={value} />
                        </span>
                      </>
                    )}
                    {project.isArchived && (
                      <span className="px-1 rounded bg-purple-100 dark:bg-purple-950/60 text-purple-800 dark:text-purple-200 border border-purple-200 dark:border-purple-800 font-semibold">
                        Archiwalny
                      </span>
                    )}
                  </div>
                </li>
              );
            })}

            {matchingProjects.length === 0 && (
              <li
                role="option"
                aria-disabled="true"
                aria-selected="false"
                data-testid="workspace-project-search-empty"
                className="px-3 py-3 text-center text-slate-700 dark:text-slate-300 font-medium bg-slate-50/70 dark:bg-slate-900/80"
              >
                Brak wyników
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
};

export default ProjectSearchCombobox;
