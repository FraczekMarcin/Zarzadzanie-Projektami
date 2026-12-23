import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import { computeComboboxNextIndex } from '../utils/projectFilters';

export interface SearchableSelectOption {
  value: string;
  label: string;
  description?: string;
  searchText?: string;
  badge?: string;
}

export interface SearchableSelectProps {
  id?: string;
  label?: string;
  ariaLabel?: string;
  required?: boolean;
  disabled?: boolean;
  options: readonly SearchableSelectOption[];
  value: string;
  onChange: (value: string) => void;
  emptyLabel?: string;
  placeholder?: string;
  noResultsText?: string;
  testId?: string;
  error?: string;
  errorId?: string;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
  allowEmptyOption?: boolean;
  showClearButton?: boolean;
  className?: string;
}

function normalizeSearchText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

export const SearchableSelect: React.FC<SearchableSelectProps> = ({
  id,
  label,
  ariaLabel,
  required = false,
  disabled = false,
  options,
  value,
  onChange,
  emptyLabel = '— bez przypisania —',
  placeholder,
  noResultsText = 'Brak pasujących pozycji.',
  testId,
  error,
  errorId,
  ariaInvalid,
  ariaDescribedBy,
  allowEmptyOption = true,
  showClearButton = true,
  className = '',
}) => {
  const generatedId = useId();
  const inputId = id || `${generatedId}-input`;
  const listboxId = `${generatedId}-listbox`;
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [hasTyped, setHasTyped] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(0);

  const selectedOption = useMemo(
    () => (value ? options.find((opt) => opt.value === value) || null : null),
    [options, value]
  );

  const visibleItems = useMemo(() => {
    const emptyOption: SearchableSelectOption = {
      value: '',
      label: emptyLabel,
    };
    const needle = hasTyped ? normalizeSearchText(query) : '';
    if (!needle) {
      return allowEmptyOption ? [emptyOption, ...options] : [...options];
    }
    const matches: SearchableSelectOption[] = [];
    if (allowEmptyOption && normalizeSearchText(emptyLabel).includes(needle)) {
      matches.push(emptyOption);
    }
    for (const opt of options) {
      const haystack = normalizeSearchText(
        `${opt.label} ${opt.description || ''} ${opt.badge || ''} ${opt.searchText || ''}`
      );
      if (haystack.includes(needle)) {
        matches.push(opt);
      }
    }
    return matches;
  }, [options, emptyLabel, allowEmptyOption, query, hasTyped]);

  useEffect(() => {
    if (!isOpen) return;
    if (visibleItems.length === 0) {
      setHighlightedIndex(-1);
      return;
    }
    if (!hasTyped) {
      const currentIdx = visibleItems.findIndex((item) => item.value === value);
      setHighlightedIndex(currentIdx >= 0 ? currentIdx : 0);
    } else {
      setHighlightedIndex(0);
    }
  }, [isOpen, hasTyped, query, visibleItems, value]);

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
        setHasTyped(false);
        setQuery('');
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [isOpen]);

  const openMenu = () => {
    if (disabled) return;
    setIsOpen(true);
    setHasTyped(false);
    setQuery('');
  };

  const closeMenu = () => {
    setIsOpen(false);
    setHasTyped(false);
    setQuery('');
  };

  const selectValue = (nextValue: string) => {
    onChange(nextValue);
    closeMenu();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) {
        openMenu();
      } else {
        setHighlightedIndex((prev) =>
          computeComboboxNextIndex(prev, visibleItems.length, e.key as 'ArrowDown' | 'ArrowUp')
        );
      }
      return;
    }

    if (e.key === 'Home' || e.key === 'End') {
      if (isOpen && visibleItems.length > 0) {
        e.preventDefault();
        setHighlightedIndex(
          computeComboboxNextIndex(highlightedIndex, visibleItems.length, e.key)
        );
      }
      return;
    }

    if (e.key === 'Enter') {
      if (isOpen) {
        e.preventDefault();
        const picked =
          highlightedIndex >= 0 && highlightedIndex < visibleItems.length
            ? visibleItems[highlightedIndex]
            : visibleItems[0];
        if (picked) {
          selectValue(picked.value);
        }
      }
      return;
    }

    if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
      }
      return;
    }

    if (e.key === 'Tab' && isOpen) {
      closeMenu();
    }
  };

  const activeOptionId =
    isOpen &&
    visibleItems.length > 0 &&
    highlightedIndex >= 0 &&
    highlightedIndex < visibleItems.length
      ? `${generatedId}-opt-${highlightedIndex}`
      : undefined;

  const displayValue = isOpen
    ? hasTyped
      ? query
      : selectedOption
        ? selectedOption.label
        : ''
    : selectedOption
      ? selectedOption.label
      : '';

  const describedByValue = [ariaDescribedBy, error && errorId ? errorId : undefined]
    .filter(Boolean)
    .join(' ') || undefined;

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      {label && (
        <label
          htmlFor={inputId}
          className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
        >
          {label}
          {required && <span className="text-rose-600 dark:text-rose-400"> *</span>}
        </label>
      )}

      <div className="relative flex items-center">
        <Search
          className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 absolute left-2.5 pointer-events-none"
          aria-hidden="true"
        />
        <input
          ref={inputRef}
          id={inputId}
          data-testid={testId}
          type="text"
          role="combobox"
          autoComplete="off"
          disabled={disabled}
          aria-label={!label ? ariaLabel : undefined}
          aria-autocomplete="list"
          aria-expanded={isOpen}
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          aria-invalid={Boolean(ariaInvalid || error) || undefined}
          aria-describedby={describedByValue}
          value={displayValue}
          placeholder={placeholder || emptyLabel}
          onFocus={() => {
            if (!isOpen && !disabled) {
              openMenu();
            }
          }}
          onClick={() => {
            if (!isOpen && !disabled) {
              openMenu();
            }
          }}
          onChange={(e) => {
            const nextQuery = e.target.value;
            setQuery(nextQuery);
            setHasTyped(true);
            if (!isOpen) setIsOpen(true);
          }}
          onKeyDown={handleKeyDown}
          className={`w-full rounded-lg border bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-500 dark:placeholder:text-slate-400 pl-8 ${
            showClearButton ? 'pr-12' : 'pr-8'
          } py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-sky-500 disabled:opacity-50 disabled:cursor-not-allowed ${
            error || ariaInvalid
              ? 'border-rose-500 dark:border-rose-400'
              : 'border-slate-300 dark:border-slate-700'
          }`}
        />

        <div className="absolute right-1.5 flex items-center gap-0.5">
          {showClearButton && value && !disabled && (
            <button
              type="button"
              tabIndex={-1}
              aria-label={`Wyczyść wybór${label ? `: ${label}` : ''}`}
              onClick={() => {
                onChange('');
                setQuery('');
                setHasTyped(false);
                inputRef.current?.focus();
              }}
              className="p-1 rounded text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-700"
            >
              <X className="w-3 h-3" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            tabIndex={-1}
            disabled={disabled}
            aria-label={isOpen ? 'Zwiń listę' : 'Rozwiń listę'}
            onClick={() => {
              if (isOpen) {
                closeMenu();
              } else {
                openMenu();
                inputRef.current?.focus();
              }
            }}
            className="p-1 rounded text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-40"
          >
            <ChevronDown
              className={`w-3.5 h-3.5 transition-transform ${isOpen ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      {isOpen && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label={label || ariaLabel || 'Opcje wyboru'}
          className="absolute z-40 mt-1 w-full max-h-60 overflow-y-auto rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xl py-1 text-xs"
        >
          {visibleItems.length === 0 ? (
            <li className="px-3 py-2 text-slate-600 dark:text-slate-400 italic">
              {noResultsText}
            </li>
          ) : (
            visibleItems.map((item, idx) => {
              const isSelected = item.value === value;
              const isHighlighted = idx === highlightedIndex;
              return (
                <li
                  key={item.value || '__empty__'}
                  id={`${generatedId}-opt-${idx}`}
                  role="option"
                  aria-selected={isSelected}
                  data-value={item.value}
                  onMouseEnter={() => setHighlightedIndex(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    selectValue(item.value);
                  }}
                  className={`px-3 py-1.5 flex items-center justify-between gap-2 cursor-pointer ${
                    isHighlighted
                      ? 'bg-sky-100 dark:bg-sky-900/70 text-slate-900 dark:text-white'
                      : isSelected
                        ? 'bg-slate-100 dark:bg-slate-800/80 text-slate-900 dark:text-white'
                        : 'text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <div className="min-w-0 flex-1 flex items-center gap-2">
                    {item.badge && (
                      <span className="inline-flex items-center justify-center px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-slate-900 dark:text-slate-100 font-mono font-bold text-[10px] shrink-0">
                        {item.badge}
                      </span>
                    )}
                    <div className="min-w-0">
                      <div
                        className={`truncate ${
                          item.value === ''
                            ? 'text-slate-600 dark:text-slate-300 italic'
                            : 'font-medium'
                        }`}
                      >
                        {item.label}
                      </div>
                      {item.description && (
                        <div className="text-[10px] text-slate-600 dark:text-slate-400 truncate">
                          {item.description}
                        </div>
                      )}
                    </div>
                  </div>
                  {isSelected && (
                    <Check
                      className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400 shrink-0"
                      aria-hidden="true"
                    />
                  )}
                </li>
              );
            })
          )}
        </ul>
      )}

      {error && (
        <p id={errorId} className="mt-1 text-[11px] text-rose-700 dark:text-rose-300">
          {error}
        </p>
      )}
    </div>
  );
};

export default SearchableSelect;
