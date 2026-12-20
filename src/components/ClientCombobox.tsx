import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Client, ClientKind, User } from '../types';
import {
  CLIENT_KIND_LABELS,
  CLIENT_LIMITS,
  findClientMatchHighlightRanges,
  normalizeClientSearchText,
} from '../utils/clients';
import { can } from '../utils/permissions';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { parseApiErrorResponse, useFormSubmit } from '../hooks/useFormSubmit';
import { FormError } from './FormError';
import { ChevronDown, Plus, Search, X } from 'lucide-react';

export interface ClientComboboxProps {
  clients: Client[];
  value: string;
  onChange: (clientId: string, client: Client | null) => void;
  kindFilter?: 'all' | 'public' | 'private';
  activeOnly?: boolean;
  disabled?: boolean;
  currentUser?: User | null;
  onClientCreated?: (client: Client) => void;
  allowClear?: boolean;
  id?: string;
  label?: string;
  ariaLabel?: string;
  placeholder?: string;
  allLabel?: string;
  compact?: boolean;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
  error?: string;
  errorId?: string;
  required?: boolean;
}

const HighlightedClientText: React.FC<{ text: string; query: string }> = ({ text, query }) => {
  const ranges = useMemo(() => findClientMatchHighlightRanges(text, query), [text, query]);
  if (!query.trim() || ranges.length === 0) {
    return <>{text}</>;
  }

  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    const r = ranges[i];
    if (r.start > cursor) {
      parts.push(<React.Fragment key={`t-${i}-${cursor}`}>{text.slice(cursor, r.start)}</React.Fragment>);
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

export const ClientCombobox: React.FC<ClientComboboxProps> = ({
  clients,
  value,
  onChange,
  kindFilter = 'all',
  activeOnly = true,
  disabled = false,
  currentUser = null,
  onClientCreated,
  allowClear = false,
  id,
  label,
  ariaLabel,
  placeholder = 'Wyszukaj zamawiającego...',
  allLabel = 'Wszyscy zamawiający',
  compact = false,
  ariaInvalid,
  ariaDescribedBy,
  error,
  errorId,
  required = false,
}) => {
  const generatedId = useId();
  const inputId = id || `${generatedId}-input`;
  const listboxId = `${generatedId}-listbox`;
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const [isOpen, setIsOpen] = useState(false);
  const [hasTyped, setHasTyped] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState<number>(0);
  const suppressNextFocusOpenRef = useRef(false);

  // Quick-create modal state
  const [isQuickModalOpen, setIsQuickModalOpen] = useState(false);
  const quickModalRef = useRef<HTMLDivElement>(null);
  const quickCancelRef = useRef<HTMLButtonElement>(null);
  const quickSubmit = useFormSubmit<Client>();
  const [qName, setQName] = useState('');
  const [qShortName, setQShortName] = useState('');
  const [qKind, setQKind] = useState<ClientKind>(kindFilter === 'public' ? 'public' : 'private');
  const [qNip, setQNip] = useState('');
  const [qAddress, setQAddress] = useState('');
  const [qContactPerson, setQContactPerson] = useState('');
  const [qEmail, setQEmail] = useState('');
  const [qPhone, setQPhone] = useState('');

  const canCreateClient = can(currentUser, 'clients.edit');

  const selectedClient = useMemo(
    () => (value ? clients.find((c) => c.id === value) || null : null),
    [clients, value]
  );

  const eligibleClients = useMemo(() => {
    const filtered = clients.filter((c) => {
      if (!c) return false;
      const isSelected = c.id === value;
      if (kindFilter === 'public' && c.kind !== 'public') return false;
      if (kindFilter === 'private' && c.kind !== 'private') return false;
      if (activeOnly && c.isActive === false && !isSelected) return false;
      return true;
    });
    return filtered.sort((a, b) => a.name.localeCompare(b.name, 'pl', { sensitivity: 'base' }));
  }, [clients, value, kindFilter, activeOnly]);

  const activeQuery = hasTyped ? query : '';

  const filteredClients = useMemo(() => {
    const cleanQ = normalizeClientSearchText(activeQuery);
    if (!cleanQ) return eligibleClients;
    const tokens = cleanQ.split(' ').filter(Boolean);
    return eligibleClients.filter((c) => {
      const hay = normalizeClientSearchText(
        [c.name, c.shortName || '', c.nip || ''].filter(Boolean).join(' ')
      );
      return tokens.every((tok) => hay.includes(tok));
    });
  }, [eligibleClients, activeQuery]);

  // Options list may contain leading "clear/all" entry when allowClear && !activeQuery
  const showClearOption = allowClear && !activeQuery.trim();
  const totalOptions = (showClearOption ? 1 : 0) + filteredClients.length;

  useEffect(() => {
    if (!isOpen) return;
    setHighlightedIndex(0);
  }, [isOpen, activeQuery]);

  useEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (isQuickModalOpen) return;
      const target = e.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) {
        setIsOpen(false);
        setHasTyped(false);
        setQuery('');
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [isOpen, isQuickModalOpen]);

  const { backdropProps: quickBackdropProps, flashClassName: quickFlashClassName } =
    useDismissOnOutsideClick({
      isOpen: isQuickModalOpen,
      mode: 'form',
      panelRef: quickModalRef,
      onDismiss: () => setIsQuickModalOpen(false),
      disabled: quickSubmit.isSubmitting,
      cancelButtonRef: quickCancelRef,
    });

  useFocusTrap({
    isOpen: isQuickModalOpen,
    containerRef: quickModalRef,
    onClose: () => setIsQuickModalOpen(false),
    disableEscape: quickSubmit.isSubmitting,
  });

  const handleSelectClient = (client: Client | null) => {
    onChange(client ? client.id : '', client);
    setIsOpen(false);
    setHasTyped(false);
    setQuery('');
  };

  const openQuickCreateModal = () => {
    if (!canCreateClient || disabled) return;
    quickSubmit.clearError();
    setQName((hasTyped ? query : '').trim());
    setQShortName('');
    setQKind(kindFilter === 'public' ? 'public' : 'private');
    setQNip('');
    setQAddress('');
    setQContactPerson('');
    setQEmail('');
    setQPhone('');
    setIsOpen(false);
    suppressNextFocusOpenRef.current = true;
    setIsQuickModalOpen(true);
  };

  const handleQuickCreateSubmit = async (e?: React.SyntheticEvent) => {
    e?.preventDefault();
    e?.stopPropagation();
    const cleanName = qName.trim();
    if (!cleanName) {
      quickSubmit.setValidationError('Nazwa zamawiającego jest wymagana.', 'name');
      return;
    }

    await quickSubmit.submit(
      async () => {
        const res = await fetch('/api/clients', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: cleanName,
            ...(qShortName.trim() ? { shortName: qShortName.trim() } : {}),
            kind: kindFilter === 'public' ? 'public' : qKind,
            ...(qNip.trim() ? { nip: qNip.trim() } : {}),
            ...(qAddress.trim() ? { address: qAddress.trim() } : {}),
            ...(qContactPerson.trim() ? { contactPerson: qContactPerson.trim() } : {}),
            ...(qEmail.trim() ? { email: qEmail.trim() } : {}),
            ...(qPhone.trim() ? { phone: qPhone.trim() } : {}),
            isActive: true,
          }),
        });
        if (!res.ok) {
          const parsed = await parseApiErrorResponse(
            res,
            'Nie udało się utworzyć zamawiającego.'
          );
          return { ok: false, status: res.status, ...parsed };
        }
        const data = await res.json().catch(() => null);
        const created = data?.client as Client | undefined;
        if (!created) {
          return { ok: false, error: 'Serwer nie zwrócił utworzonego rekordu.' };
        }
        onClientCreated?.(created);
        handleSelectClient(created);
        setIsQuickModalOpen(false);
        return { ok: true, data: created };
      },
      { fallbackError: 'Nie udało się utworzyć zamawiającego.' }
    );
  };

  const getOptionElementId = (index: number): string | undefined => {
    if (!isOpen || totalOptions === 0 || index < 0 || index >= totalOptions) return undefined;
    return `${generatedId}-opt-${index}`;
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setHighlightedIndex(0);
      } else if (totalOptions > 0) {
        setHighlightedIndex((prev) => (prev + 1) % totalOptions);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
        setHighlightedIndex(Math.max(0, totalOptions - 1));
      } else if (totalOptions > 0) {
        setHighlightedIndex((prev) => (prev - 1 + totalOptions) % totalOptions);
      }
      return;
    }
    if (e.key === 'Enter') {
      if (isOpen) {
        e.preventDefault();
        if (totalOptions > 0) {
          const safeIdx = Math.min(Math.max(0, highlightedIndex), totalOptions - 1);
          if (showClearOption && safeIdx === 0) {
            handleSelectClient(null);
          } else {
            const clientIdx = showClearOption ? safeIdx - 1 : safeIdx;
            const target = filteredClients[clientIdx];
            if (target) {
              handleSelectClient(target);
            }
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
        setHasTyped(false);
        setQuery('');
      }
      return;
    }
    if (e.key === 'Tab') {
      if (isOpen) {
        setIsOpen(false);
        setHasTyped(false);
        setQuery('');
      }
    }
  };

  const displayValue = hasTyped ? query : selectedClient ? selectedClient.name : '';
  const resolvedErrorId = error ? errorId || `${generatedId}-error` : undefined;
  const mergedDescribedBy =
    [ariaDescribedBy, resolvedErrorId].filter(Boolean).join(' ') || undefined;

  return (
    <div ref={containerRef} className="relative">
      {label && (
        <label
          htmlFor={inputId}
          className="block text-[11px] font-semibold text-slate-700 dark:text-slate-200 mb-1"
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
          type="text"
          role="combobox"
          autoComplete="off"
          disabled={disabled}
          aria-label={!label ? ariaLabel || placeholder : undefined}
          aria-expanded={isOpen}
          aria-autocomplete="list"
          aria-controls={listboxId}
          aria-activedescendant={getOptionElementId(highlightedIndex)}
          aria-invalid={ariaInvalid || Boolean(error) || undefined}
          aria-describedby={mergedDescribedBy}
          aria-required={required || undefined}
          placeholder={placeholder}
          value={displayValue}
          onFocus={(e) => {
            if (disabled) return;
            if (suppressNextFocusOpenRef.current) {
              suppressNextFocusOpenRef.current = false;
              return;
            }
            setIsOpen(true);
            if (!hasTyped && e.currentTarget.value) {
              e.currentTarget.select();
            }
          }}
          onClick={() => {
            suppressNextFocusOpenRef.current = false;
            if (!disabled && !isOpen) {
              setIsOpen(true);
            }
          }}
          onChange={(e) => {
            const nextVal = e.target.value;
            setHasTyped(true);
            setQuery(nextVal);
            if (!isOpen) setIsOpen(true);
            if (nextVal === '' && (allowClear || !required)) {
              onChange('', null);
            }
          }}
          onKeyDown={handleKeyDown}
          className={`w-full rounded-lg border bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 pl-8 ${
            allowClear && value && !disabled ? 'pr-14' : 'pr-8'
          } ${compact ? 'py-1.5 text-xs' : 'py-1.5 text-xs'} focus:outline-none focus:ring-2 focus:ring-sky-500 disabled:opacity-60 ${
            error || ariaInvalid
              ? 'border-rose-500 dark:border-rose-500'
              : 'border-slate-300 dark:border-slate-700'
          }`}
        />

        <div className="absolute right-1.5 flex items-center gap-0.5">
          {allowClear && value && !disabled && (
            <button
              type="button"
              onClick={() => handleSelectClient(null)}
              aria-label="Wyczyść wybranego zamawiającego"
              className="p-1 rounded text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            tabIndex={-1}
            disabled={disabled}
            aria-label={isOpen ? 'Zwiń listę zamawiających' : 'Rozwiń listę zamawiających'}
            onClick={() => {
              if (disabled) return;
              if (isOpen) {
                suppressNextFocusOpenRef.current = true;
              }
              setIsOpen((prev) => !prev);
              inputRef.current?.focus();
            }}
            className="p-1 rounded text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-100 disabled:opacity-50"
          >
            <ChevronDown
              className={`w-3.5 h-3.5 transition-transform ${isOpen ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      {selectedClient && (
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-600 dark:text-slate-400">
          <span
            className={`px-1.5 py-0.2 rounded font-semibold border ${
              selectedClient.kind === 'public'
                ? 'bg-sky-50 dark:bg-sky-950/60 text-sky-800 dark:text-sky-300 border-sky-200 dark:border-sky-800'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
            }`}
          >
            {CLIENT_KIND_LABELS[selectedClient.kind]}
          </span>
          {selectedClient.shortName && (
            <span className="font-medium text-slate-700 dark:text-slate-300">
              {selectedClient.shortName}
            </span>
          )}
          {selectedClient.isActive === false && (
            <span className="px-1.5 py-0.2 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800 font-semibold">
              Nieaktywny
            </span>
          )}
        </div>
      )}

      {error && (
        <p
          id={resolvedErrorId}
          role="alert"
          data-testid={`${inputId}-error`}
          className="mt-1 text-[11px] font-medium text-rose-700 dark:text-rose-300"
        >
          {error}
        </p>
      )}

      {isOpen && (
        <div className="absolute z-50 left-0 right-0 mt-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xl overflow-hidden">
          <ul
            id={listboxId}
            role="listbox"
            aria-label={label || ariaLabel || 'Lista zamawiających'}
            className="max-h-60 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 text-xs"
          >
            {showClearOption && (
              <li
                id={`${generatedId}-opt-0`}
                role="option"
                aria-selected={!value}
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleSelectClient(null);
                }}
                onMouseEnter={() => setHighlightedIndex(0)}
                className={`px-3 py-2 cursor-pointer flex items-center justify-between ${
                  highlightedIndex === 0
                    ? 'bg-sky-50 dark:bg-sky-950/60 text-sky-900 dark:text-sky-100'
                    : 'text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800/70'
                }`}
              >
                <span className="font-medium">{allLabel}</span>
                {!value && (
                  <span className="text-[10px] font-bold text-sky-700 dark:text-sky-400">Wybrano</span>
                )}
              </li>
            )}

            {filteredClients.map((client, idx) => {
              const optionIdx = showClearOption ? idx + 1 : idx;
              const isHighlighted = highlightedIndex === optionIdx;
              const isSelected = client.id === value;
              return (
                <li
                  key={client.id}
                  id={`${generatedId}-opt-${optionIdx}`}
                  role="option"
                  aria-selected={isSelected}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleSelectClient(client);
                  }}
                  onMouseEnter={() => setHighlightedIndex(optionIdx)}
                  className={`px-3 py-2 cursor-pointer transition-colors ${
                    isHighlighted
                      ? 'bg-sky-50 dark:bg-sky-950/60 text-slate-900 dark:text-white'
                      : isSelected
                        ? 'bg-slate-50 dark:bg-slate-800/60 text-slate-900 dark:text-white'
                        : 'text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-semibold text-slate-900 dark:text-white truncate">
                      <HighlightedClientText text={client.name} query={activeQuery} />
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <span
                        className={`px-1.5 py-0.2 rounded text-[10px] font-semibold border ${
                          client.kind === 'public'
                            ? 'bg-sky-50 dark:bg-sky-950/60 text-sky-800 dark:text-sky-300 border-sky-200 dark:border-sky-800'
                            : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                        }`}
                      >
                        {CLIENT_KIND_LABELS[client.kind]}
                      </span>
                      {client.isActive === false && (
                        <span className="px-1.5 py-0.2 rounded text-[10px] font-semibold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800">
                          Nieaktywny
                        </span>
                      )}
                    </div>
                  </div>
                  {(client.shortName || client.nip) && (
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[10px] text-slate-600 dark:text-slate-400">
                      {client.shortName && (
                        <span>
                          Skrót: <HighlightedClientText text={client.shortName} query={activeQuery} />
                        </span>
                      )}
                      {client.nip && (
                        <span className="font-mono">
                          NIP: <HighlightedClientText text={client.nip} query={activeQuery} />
                        </span>
                      )}
                    </div>
                  )}
                </li>
              );
            })}

            {filteredClients.length === 0 && (
              <li className="px-3 py-3 text-center space-y-2 bg-slate-50/70 dark:bg-slate-900/80 text-slate-700 dark:text-slate-300">
                <p className="font-semibold text-slate-700 dark:text-slate-200">Brak na liście</p>
                {canCreateClient ? (
                  <button
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      openQuickCreateModal();
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 text-white text-[11px] font-semibold shadow-xs transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Dodaj zamawiającego</span>
                  </button>
                ) : (
                  <p className="text-[11px] text-slate-600 dark:text-slate-400">
                    Poproś administratora o dodanie
                  </p>
                )}
              </li>
            )}
          </ul>
        </div>
      )}

      {/* Quick-Create Client Dialog (portaled to document.body to avoid nested <form> inside parent forms) */}
      {isQuickModalOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="fixed inset-0 z-70 bg-slate-950/65 backdrop-blur-2xs flex items-center justify-center p-4"
            {...quickBackdropProps}
          >
            <div
              ref={quickModalRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby={`${generatedId}-quick-title`}
              className={`w-full max-w-lg rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl overflow-hidden ${quickFlashClassName}`}
            >
              <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-900 dark:text-slate-100 flex items-center justify-between">
                <h3 id={`${generatedId}-quick-title`} className="text-sm font-bold text-slate-900 dark:text-white">
                  Dodaj zamawiającego do bazy
                </h3>
                <button
                  type="button"
                  onClick={() => setIsQuickModalOpen(false)}
                  aria-label="Zamknij okno dodawania zamawiającego"
                  className="p-1 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>

              <div
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    (e.target as HTMLElement | null)?.tagName === 'INPUT' &&
                    !quickSubmit.isSubmitting
                  ) {
                    e.preventDefault();
                    e.stopPropagation();
                    void handleQuickCreateSubmit(e);
                  }
                }}
                className="p-5 space-y-3 text-xs"
              >
              <FormError
                id={`${generatedId}-quick-error`}
                error={quickSubmit.submitError}
                alertRef={quickSubmit.alertRef}
                onDismiss={quickSubmit.clearError}
              />

              <div>
                <label
                  htmlFor={`${generatedId}-q-name`}
                  className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                >
                  Pełna nazwa <span className="text-rose-600 dark:text-rose-400">*</span>
                </label>
                <input
                  id={`${generatedId}-q-name`}
                  type="text"
                  required
                  maxLength={CLIENT_LIMITS.nameMax}
                  disabled={quickSubmit.isSubmitting}
                  value={qName}
                  onChange={(e) => setQName(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-sky-500"
                  placeholder="np. Gmina Miasto Kraków"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor={`${generatedId}-q-short`}
                    className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                  >
                    Nazwa skrócona
                  </label>
                  <input
                    id={`${generatedId}-q-short`}
                    type="text"
                    maxLength={CLIENT_LIMITS.shortNameMax}
                    disabled={quickSubmit.isSubmitting}
                    value={qShortName}
                    onChange={(e) => setQShortName(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5"
                    placeholder="np. GMK"
                  />
                </div>

                <div>
                  <label
                    htmlFor={`${generatedId}-q-kind`}
                    className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                  >
                    Rodzaj
                  </label>
                  <select
                    id={`${generatedId}-q-kind`}
                    disabled={quickSubmit.isSubmitting || kindFilter === 'public'}
                    value={kindFilter === 'public' ? 'public' : qKind}
                    onChange={(e) => setQKind(e.target.value as ClientKind)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-2.5 py-1.5 disabled:opacity-60"
                  >
                    <option value="public">Publiczny</option>
                    <option value="private">Prywatny</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor={`${generatedId}-q-nip`}
                    className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                  >
                    NIP
                  </label>
                  <input
                    id={`${generatedId}-q-nip`}
                    type="text"
                    maxLength={CLIENT_LIMITS.nipMax}
                    disabled={quickSubmit.isSubmitting}
                    value={qNip}
                    onChange={(e) => setQNip(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5 font-mono"
                    placeholder="np. 676-101-37-17"
                  />
                </div>

                <div>
                  <label
                    htmlFor={`${generatedId}-q-contact`}
                    className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                  >
                    Osoba kontaktowa
                  </label>
                  <input
                    id={`${generatedId}-q-contact`}
                    type="text"
                    maxLength={CLIENT_LIMITS.fieldMax}
                    disabled={quickSubmit.isSubmitting}
                    value={qContactPerson}
                    onChange={(e) => setQContactPerson(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5"
                    placeholder="Imię i nazwisko"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor={`${generatedId}-q-email`}
                    className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                  >
                    E-mail
                  </label>
                  <input
                    id={`${generatedId}-q-email`}
                    type="email"
                    maxLength={CLIENT_LIMITS.fieldMax}
                    disabled={quickSubmit.isSubmitting}
                    value={qEmail}
                    onChange={(e) => setQEmail(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5"
                    placeholder="kontakt@instytucja.pl"
                  />
                </div>

                <div>
                  <label
                    htmlFor={`${generatedId}-q-phone`}
                    className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                  >
                    Telefon
                  </label>
                  <input
                    id={`${generatedId}-q-phone`}
                    type="text"
                    maxLength={CLIENT_LIMITS.fieldMax}
                    disabled={quickSubmit.isSubmitting}
                    value={qPhone}
                    onChange={(e) => setQPhone(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5"
                    placeholder="+48 ..."
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor={`${generatedId}-q-address`}
                  className="block font-semibold text-slate-700 dark:text-slate-200 mb-1"
                >
                  Adres
                </label>
                <input
                  id={`${generatedId}-q-address`}
                  type="text"
                  maxLength={CLIENT_LIMITS.fieldMax}
                  disabled={quickSubmit.isSubmitting}
                  value={qAddress}
                  onChange={(e) => setQAddress(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 px-3 py-1.5"
                  placeholder="ul. Przykładowa 1, 00-001 Miasto"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <button
                  ref={quickCancelRef}
                  type="button"
                  disabled={quickSubmit.isSubmitting}
                  onClick={() => setIsQuickModalOpen(false)}
                  className="px-3.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 font-semibold"
                >
                  Anuluj
                </button>
                <button
                  type="button"
                  disabled={quickSubmit.isSubmitting}
                  onClick={(e) => void handleQuickCreateSubmit(e)}
                  className="px-4 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:opacity-50 text-white font-semibold shadow-xs"
                >
                  {quickSubmit.isSubmitting ? 'Zapisywanie...' : 'Dodaj i wybierz'}
                </button>
              </div>
            </div>
          </div>
        </div>,
          document.body
        )}
    </div>
  );
};

export default ClientCombobox;
