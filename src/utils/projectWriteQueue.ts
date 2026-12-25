/**
 * Lekka kolejka zapisów per klucz (np. projectId) oraz pomocnik wykrywania
 * rzeczywistych konfliktów pól przy optymistycznym blokowaniu (HTTP 409 / If-Match).
 */

export const CONTRACTOR_ORDER_EDITABLE_FIELDS = [
  'contractorId',
  'orderStatus',
  'orderedAt',
  'deliveryDueDate',
  'deliveredAt',
  'blockingTaskIds',
  'remindersMuted',
] as const;

export type ContractorOrderEditableField = (typeof CONTRACTOR_ORDER_EDITABLE_FIELDS)[number];

const EDITABLE_FIELD_SET = new Set<string>(CONTRACTOR_ORDER_EDITABLE_FIELDS);

export type NormalizedOrderFieldValue = string | boolean | null;

export interface OrderFieldConflict {
  field: ContractorOrderEditableField;
  baselineValue: NormalizedOrderFieldValue;
  clientValue: NormalizedOrderFieldValue;
  serverValue: NormalizedOrderFieldValue;
}

export interface OrderConflictCheckResult {
  hasRealConflict: boolean;
  conflictingFields: OrderFieldConflict[];
}

export interface KeyedWriteQueue {
  /** Kolejkuje operację dla danego klucza; zadania o tym samym kluczu wykonują się ściśle po kolei. */
  enqueue<T>(key: string, task: () => Promise<T>): Promise<T>;
  /** Liczba aktywnych + oczekujących zadań dla danego klucza. */
  getPendingCount(key: string): number;
  /** Czy dla klucza istnieje dowolne aktywne lub oczekujące zadanie. */
  hasPending(key: string): boolean;
  /** Czy w kolejce za bieżącym zadaniem czeka już kolejne dla tego samego klucza. */
  hasQueuedAfterCurrent(key: string): boolean;
}

export function createKeyedWriteQueue(): KeyedWriteQueue {
  const tails = new Map<string, Promise<void>>();
  const counts = new Map<string, number>();

  return {
    enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
      const prevCount = counts.get(key) || 0;
      counts.set(key, prevCount + 1);

      const previous = tails.get(key) || Promise.resolve();
      const resultPromise = previous.then(() => task());

      const nextTail = resultPromise.then(
        () => undefined,
        () => undefined
      );
      tails.set(key, nextTail);

      return resultPromise.finally(() => {
        const current = (counts.get(key) || 1) - 1;
        if (current <= 0) {
          counts.delete(key);
          if (tails.get(key) === nextTail) {
            tails.delete(key);
          }
        } else {
          counts.set(key, current);
        }
      });
    },
    getPendingCount(key: string): number {
      return counts.get(key) || 0;
    },
    hasPending(key: string): boolean {
      return (counts.get(key) || 0) > 0;
    },
    hasQueuedAfterCurrent(key: string): boolean {
      return (counts.get(key) || 0) > 1;
    },
  };
}

export function isContractorOrderEditableField(
  key: string
): key is ContractorOrderEditableField {
  return EDITABLE_FIELD_SET.has(key);
}

export function normalizeOrderFieldValue(
  field: ContractorOrderEditableField,
  value: unknown
): NormalizedOrderFieldValue {
  if (field === 'remindersMuted') {
    return Boolean(value);
  }
  if (field === 'blockingTaskIds') {
    if (!Array.isArray(value)) return null;
    const cleaned = Array.from(
      new Set(
        value
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean)
      )
    ).sort();
    return cleaned.length > 0 ? cleaned.join(',') : null;
  }
  if (value === null || value === undefined) {
    return null;
  }
  const trimmed = String(value).trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Wyciąga z obiektu kosztu/zamówienia wyłącznie dozwolone, znormalizowane pola edycji.
 * Gdy `requestedKeys` podano i zawiera przynajmniej jedno dozwolone pole, zwraca tylko te pola;
 * w przeciwnym razie zwraca wszystkie dozwolone pola zamówienia (bez pól finansowych).
 */
export function extractOrderEditableValues(
  source: Record<string, unknown> | null | undefined,
  requestedKeys?: Iterable<string>
): Partial<Record<ContractorOrderEditableField, NormalizedOrderFieldValue>> {
  const picked: ContractorOrderEditableField[] = [];
  if (requestedKeys) {
    for (const rawKey of requestedKeys) {
      if (isContractorOrderEditableField(rawKey) && !picked.includes(rawKey)) {
        picked.push(rawKey);
      }
    }
  }
  const fieldsToInclude: readonly ContractorOrderEditableField[] =
    picked.length > 0 ? picked : CONTRACTOR_ORDER_EDITABLE_FIELDS;

  const out: Partial<Record<ContractorOrderEditableField, NormalizedOrderFieldValue>> = {};
  for (const field of fieldsToInclude) {
    out[field] = normalizeOrderFieldValue(field, source ? source[field] : undefined);
  }
  return out;
}

/**
 * Porównuje ostatnią znaną wartość edytowanych pól (`baseline`) z aktualną wartością na serwerze (`serverValues`).
 * Konflikt jest rzeczywisty tylko wtedy, gdy co najmniej jedno z pól z `patch` zmieniło się na serwerze
 * (lub serwer nie zwrócił jego aktualnej wartości).
 */
export function detectOrderConflict(
  baseline: Record<string, unknown> | null | undefined,
  patch: Record<string, unknown>,
  serverValues: Record<string, unknown> | null | undefined
): OrderConflictCheckResult {
  const conflictingFields: OrderFieldConflict[] = [];

  for (const key of Object.keys(patch)) {
    if (!isContractorOrderEditableField(key)) continue;
    if (patch[key] === undefined) continue;

    const baselineValue = normalizeOrderFieldValue(key, baseline ? baseline[key] : undefined);
    const clientValue = normalizeOrderFieldValue(key, patch[key]);

    if (!serverValues || !Object.prototype.hasOwnProperty.call(serverValues, key)) {
      conflictingFields.push({
        field: key,
        baselineValue,
        clientValue,
        serverValue: null,
      });
      continue;
    }

    const serverValue = normalizeOrderFieldValue(key, serverValues[key]);
    if (serverValue !== baselineValue) {
      conflictingFields.push({
        field: key,
        baselineValue,
        clientValue,
        serverValue,
      });
    }
  }

  return {
    hasRealConflict: conflictingFields.length > 0,
    conflictingFields,
  };
}
