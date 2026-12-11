import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Archive, Search } from 'lucide-react';
import type { Company, Project, TrashEntry, User } from '../types';
import { useMenuDismiss } from '../hooks/useDismissOnOutsideClick';
import { useIsDarkTheme } from '../hooks/useIsDarkTheme';
import { getCompanyBadgeColors } from '../utils/colorContrast';
import { hasDistinctShortName } from '../utils/projectMeta';
import { getOpenDialogCount } from '../utils/useFocusTrap';
import {
  selectHeaderProjectSearchResults,
  shouldFocusSearchOnSlashKey,
} from '../utils/headerProjectSearch';

export interface HeaderProjectSearchProps {
  projects: readonly Project[];
  companies: readonly Company[];
  currentUser: User | null | undefined;
  trash?: readonly TrashEntry[];
  onSelectProject: (project: Project) => void;
  onPreloadProjectsView?: () => void;
}

export const HeaderProjectSearch: React.FC<HeaderProjectSearchProps> = ({
  projects,
  companies,
  currentUser,
  trash,
  onSelectProject,
  onPreloadProjectsView,
}) => {
  const generatedId = useId();
  const inputId = `${generatedId}-input`;
  const listboxId = `${generatedId}-listbox`;

  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const mobileToggleRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLLIElement | null>>([]);

  const isDark = useIsDarkTheme();

  const [query, setQuery] = useState('');
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [isMobileExpanded, setIsMobileExpanded] = useState(false);

  const results = useMemo(
    () =>
      selectHeaderProjectSearchResults(projects, query, currentUser, {
        companies,
        trash,
      }),
    [projects, query, currentUser, companies, trash]
  );

  const hasQuery = query.trim().length > 0;
  const showEmptyStatus = isOpen && hasQuery && results.length === 0;
  const showListbox = isOpen && results.length > 0;
  const isPopupVisible = showListbox || showEmptyStatus;

  const safeActiveIndex =
    showListbox && results.length > 0
      ? Math.min(Math.max(0, activeIndex), results.length - 1)
      : -1;
  const activeOptionId =
    safeActiveIndex >= 0 ? `${generatedId}-opt-${safeActiveIndex}` : undefined;

  const closeAndClear = useCallback(
    (collapseMobile = false) => {
      setIsOpen(false);
      setQuery('');
      setActiveIndex(0);
      if (collapseMobile) {
        setIsMobileExpanded(false);
      }
    },
    []
  );

  const handleDismissOutside = useCallback(() => {
    setIsOpen(false);
    setActiveIndex(0);
    setIsMobileExpanded(false);
  }, []);

  useMenuDismiss({
    isOpen: isPopupVisible || isMobileExpanded,
    menuRef: containerRef,
    triggerRef: () => null,
    onClose: handleDismissOutside,
  });

  // Reset active highlight when query or result set changes
  useEffect(() => {
    setActiveIndex(0);
  }, [query, results.length]);

  // Keep active option visible inside scrollable listbox during keyboard navigation
  useEffect(() => {
    if (!showListbox || safeActiveIndex < 0) return;
    const optionEl = optionRefs.current[safeActiveIndex];
    if (optionEl && typeof optionEl.scrollIntoView === 'function') {
      optionEl.scrollIntoView({ block: 'nearest' });
    }
  }, [showListbox, safeActiveIndex]);

  // Global "/" shortcut to focus the header project search input
  useEffect(() => {
    if (!currentUser || typeof window === 'undefined') return;

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (
        !shouldFocusSearchOnSlashKey(e, {
          openDialogCount: getOpenDialogCount(),
        })
      ) {
        return;
      }
      e.preventDefault();
      onPreloadProjectsView?.();
      setIsMobileExpanded(true);
      window.requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [currentUser, onPreloadProjectsView]);

  // Capture-phase Escape handler before document-level listeners so Escape always closes and clears query
  useEffect(() => {
    if ((!isPopupVisible && !isMobileExpanded) || typeof window === 'undefined') return;

    const handleEscapeCapture = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || getOpenDialogCount() > 0) return;
      const isFocusedInside = Boolean(
        containerRef.current &&
          document.activeElement &&
          containerRef.current.contains(document.activeElement)
      );
      if (!isPopupVisible && !isFocusedInside) return;

      e.preventDefault();
      e.stopPropagation();

      if (isPopupVisible || query.length > 0) {
        closeAndClear(false);
      } else if (isMobileExpanded) {
        setIsMobileExpanded(false);
        window.requestAnimationFrame(() => {
          mobileToggleRef.current?.focus({ preventScroll: true });
        });
      }
    };

    window.addEventListener('keydown', handleEscapeCapture, true);
    return () => window.removeEventListener('keydown', handleEscapeCapture, true);
  }, [isPopupVisible, isMobileExpanded, query, closeAndClear]);

  const handleSelect = useCallback(
    (project: Project) => {
      closeAndClear(true);
      onSelectProject(project);
    },
    [closeAndClear, onSelectProject]
  );

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      onPreloadProjectsView?.();
      if (!isOpen) {
        setIsOpen(true);
        setActiveIndex(0);
      } else if (results.length > 0) {
        setActiveIndex((prev) => (prev + 1) % results.length);
      }
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      onPreloadProjectsView?.();
      if (!isOpen) {
        setIsOpen(true);
        setActiveIndex(Math.max(0, results.length - 1));
      } else if (results.length > 0) {
        setActiveIndex((prev) => (prev - 1 + results.length) % results.length);
      }
      return;
    }

    if (e.key === 'Enter') {
      if (isOpen && results.length > 0 && safeActiveIndex >= 0) {
        e.preventDefault();
        handleSelect(results[safeActiveIndex].project);
      } else {
        e.preventDefault();
      }
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (isOpen || query.length > 0) {
        closeAndClear(false);
      } else if (isMobileExpanded) {
        setIsMobileExpanded(false);
        window.requestAnimationFrame(() => {
          mobileToggleRef.current?.focus({ preventScroll: true });
        });
      }
      return;
    }

    if (e.key === 'Tab') {
      setIsOpen(false);
      setActiveIndex(0);
    }
  };

  return (
    <div
      ref={containerRef}
      className={`relative ${
        isMobileExpanded
          ? 'order-2 w-full sm:order-none sm:w-44 lg:flex-1 lg:min-w-[148px] lg:max-w-[208px] 2xl:flex-none 2xl:w-52'
          : 'w-auto sm:w-44 lg:flex-1 lg:min-w-[148px] lg:max-w-[208px] 2xl:flex-none 2xl:w-52'
      }`}
    >
      {!isMobileExpanded && (
        <button
          ref={mobileToggleRef}
          type="button"
          onClick={() => {
            onPreloadProjectsView?.();
            setIsMobileExpanded(true);
            window.requestAnimationFrame(() => {
              inputRef.current?.focus();
            });
          }}
          aria-label="Szukaj projektu"
          aria-expanded={false}
          title="Szukaj projektu (/)"
          className="sm:hidden inline-flex items-center justify-center p-1.5 rounded-lg bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
        >
          <Search className="w-4 h-4" aria-hidden="true" />
        </button>
      )}

      <div className={isMobileExpanded ? 'block' : 'hidden sm:block'}>
        <div className="relative">
          <Search
            className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            ref={inputRef}
            id={inputId}
            type="search"
            role="combobox"
            autoComplete="off"
            value={query}
            aria-label="Szukaj projektu"
            aria-expanded={isPopupVisible}
            aria-autocomplete="list"
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            placeholder="Szukaj projektu"
            title="Szukaj projektu (skrót: /)"
            onFocus={() => {
              onPreloadProjectsView?.();
              if (hasQuery) {
                setIsOpen(true);
              }
            }}
            onClick={() => {
              onPreloadProjectsView?.();
              if (!isOpen && (results.length > 0 || hasQuery)) {
                setIsOpen(true);
              }
            }}
            onChange={(e) => {
              onPreloadProjectsView?.();
              const next = e.target.value;
              setQuery(next);
              if (next.trim().length > 0) {
                setIsOpen(true);
              } else {
                setIsOpen(false);
              }
            }}
            onKeyDown={handleInputKeyDown}
            className="w-full bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg pl-8 pr-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-500 dark:placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-600"
          />
        </div>

        <div
          className={
            isPopupVisible
              ? 'absolute z-50 left-0 right-0 sm:min-w-[320px] mt-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xl overflow-hidden'
              : undefined
          }
        >
          <ul
            id={listboxId}
            role="listbox"
            aria-label="Wyniki wyszukiwania projektów"
            hidden={!showListbox}
            className={
              showListbox
                ? 'max-h-80 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 text-xs'
                : 'hidden'
            }
          >
            {showListbox &&
              results.map((item, idx) => {
                const isActive = idx === safeActiveIndex;
                const badgeStyle = item.company
                  ? getCompanyBadgeColors(item.company, isDark ? 'dark' : 'light')
                  : undefined;

                return (
                  <li
                    key={item.project.id}
                    ref={(el) => {
                      optionRefs.current[idx] = el;
                    }}
                    id={`${generatedId}-opt-${idx}`}
                    role="option"
                    aria-selected={isActive}
                    onMouseDown={(e) => {
                      e.preventDefault();
                    }}
                    onClick={() => handleSelect(item.project)}
                    onMouseEnter={() => setActiveIndex(idx)}
                    className={`px-3 py-2 cursor-pointer transition-colors flex items-center gap-2 ${
                      isActive
                        ? 'bg-sky-50 dark:bg-sky-950/70 text-slate-900 dark:text-white'
                        : 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800/80'
                    }`}
                  >
                    {item.company && (
                      <span
                        style={badgeStyle}
                        title={item.company.name}
                        className="w-5 h-5 rounded border text-[10px] font-bold inline-flex items-center justify-center shrink-0"
                      >
                        {item.company.letter}
                      </span>
                    )}

                    <span className="font-mono text-[11px] font-bold text-sky-800 dark:text-sky-300 shrink-0">
                      {item.code}
                    </span>

                    <span className="min-w-0 flex-1 truncate font-semibold text-slate-900 dark:text-white">
                      {item.displayName}
                      {hasDistinctShortName(item.project) && (
                        <span className="ml-1 font-normal text-slate-600 dark:text-slate-400">
                          ({item.fullName})
                        </span>
                      )}
                    </span>

                    {item.isArchived && (
                      <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-purple-100 dark:bg-purple-950/60 text-purple-800 dark:text-purple-200 font-semibold border border-purple-200 dark:border-purple-800 shrink-0">
                        <Archive className="w-2.5 h-2.5" aria-hidden="true" />
                        <span>Archiwum</span>
                      </span>
                    )}
                  </li>
                );
              })}
          </ul>

          {showEmptyStatus && (
            <div
              role="status"
              aria-live="polite"
              className="px-3 py-3 text-xs text-slate-600 dark:text-slate-300 text-center"
            >
              Brak projektów pasujących do wyszukiwania
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default HeaderProjectSearch;
