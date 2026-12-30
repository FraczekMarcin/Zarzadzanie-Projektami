import type { ContractAnnex, PaymentTranche, Project } from '../types/index.js';
import { addMoney, calcGrossFromNet, parseMoney, roundMoney, toGrosze } from './money.js';
import {
  calculateDueDateFromDuration,
  calculateDurationDays,
  normalizeDurationDays,
} from './deadlines.js';

export const MAX_CONTRACT_ANNEXES = 100;
export const MAX_CONTRACT_DURATION_DAYS = 3650;

export const CONTRACT_FIELD_LIMITS = {
  contractNumber: 100,
  annexId: 200,
  annexNumber: 100,
  notes: 2000,
} as const;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidContractDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!ISO_DATE_RE.test(trimmed)) return false;
  const [y, m, d] = trimmed.split('-').map(Number);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y < 1900 || y > 2999 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Liczba dni kalendarzowych (dzień startu = 0) w UTC.
 */
export function calculateInclusiveDurationDays(startDate: string, dueDate: string): number {
  if (!isValidContractDate(startDate) || !isValidContractDate(dueDate)) return 0;
  return calculateDurationDays(startDate, dueDate);
}

/**
 * Sortuje aneksy chronologicznie po dacie (rosnąco), a przy tej samej dacie
 * zachowuje kolejność dodania (indeks w tablicy).
 */
export function sortContractAnnexes(annexes: readonly ContractAnnex[] | undefined | null): ContractAnnex[] {
  if (!Array.isArray(annexes) || annexes.length === 0) return [];
  return annexes
    .map((annex, index) => ({ annex, index }))
    .sort((a, b) => {
      const dateA = typeof a.annex.date === 'string' ? a.annex.date.trim() : '';
      const dateB = typeof b.annex.date === 'string' ? b.annex.date.trim() : '';
      if (dateA !== dateB) {
        return dateA.localeCompare(dateB);
      }
      return a.index - b.index;
    })
    .map(({ annex }) => annex);
}

export function stripAnnexFinanceFields(
  annexes: readonly ContractAnnex[] | undefined | null
): ContractAnnex[] {
  if (!Array.isArray(annexes)) return [];
  return annexes.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const { newValueNet: _omit, ...safe } = item;
    return safe;
  });
}

export interface ValidateContractAnnexOptions {
  contractDate?: string | null;
  valueFromMilestones?: boolean;
  existingAnnexes?: readonly ContractAnnex[];
  editingAnnexId?: string | null;
}

export type ValidateContractAnnexResult =
  | { ok: true; annex: ContractAnnex }
  | { ok: false; error: string; field?: string };

export function validateContractAnnexInput(
  raw: unknown,
  options: ValidateContractAnnexOptions
): ValidateContractAnnexResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Nieprawidłowe dane aneksu.' };
  }
  const obj = raw as Record<string, unknown>;
  const contractDate = typeof options.contractDate === 'string' ? options.contractDate.trim() : '';

  if (!isValidContractDate(contractDate)) {
    return {
      ok: false,
      error: 'Aby dodać lub edytować aneks, najpierw uzupełnij poprawną datę umowy.',
      field: 'contractDate',
    };
  }

  const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (rawId.length > CONTRACT_FIELD_LIMITS.annexId) {
    return { ok: false, error: 'Identyfikator aneksu przekracza dopuszczalną długość.', field: 'id' };
  }

  const number = typeof obj.number === 'string' ? obj.number.trim() : '';
  if (!number) {
    return { ok: false, error: 'Numer aneksu jest wymagany.', field: 'number' };
  }
  if (number.length > CONTRACT_FIELD_LIMITS.annexNumber) {
    return {
      ok: false,
      error: `Numer aneksu nie może przekraczać ${CONTRACT_FIELD_LIMITS.annexNumber} znaków.`,
      field: 'number',
    };
  }

  const normalizedNumber = number.toLocaleLowerCase('pl-PL');
  const existing = Array.isArray(options.existingAnnexes) ? options.existingAnnexes : [];
  const editingId = options.editingAnnexId || rawId || null;
  const duplicate = existing.some((item) => {
    if (!item || typeof item !== 'object') return false;
    if (editingId && item.id === editingId) return false;
    const otherNum = typeof item.number === 'string' ? item.number.trim().toLocaleLowerCase('pl-PL') : '';
    return otherNum === normalizedNumber;
  });
  if (duplicate) {
    return {
      ok: false,
      error: `Aneks o numerze „${number}” już istnieje w tym projekcie.`,
      field: 'number',
    };
  }

  const date = typeof obj.date === 'string' ? obj.date.trim() : '';
  if (!isValidContractDate(date)) {
    return { ok: false, error: 'Podaj poprawną datę aneksu (RRRR-MM-DD).', field: 'date' };
  }
  if (date < contractDate) {
    return {
      ok: false,
      error: `Data aneksu (${date}) nie może być wcześniejsza niż data umowy (${contractDate}).`,
      field: 'date',
    };
  }

  let newDurationDays: number | undefined;
  const hasRawDuration =
    obj.newDurationDays !== undefined &&
    obj.newDurationDays !== null &&
    String(obj.newDurationDays).trim() !== '';

  if (hasRawDuration) {
    const parsedDays =
      typeof obj.newDurationDays === 'number'
        ? obj.newDurationDays
        : Number(String(obj.newDurationDays).trim());
    if (
      !Number.isFinite(parsedDays) ||
      !Number.isInteger(parsedDays) ||
      parsedDays < 0 ||
      parsedDays > MAX_CONTRACT_DURATION_DAYS
    ) {
      return {
        ok: false,
        error: `Nowy czas trwania umowy musi być liczbą całkowitą od 0 do ${MAX_CONTRACT_DURATION_DAYS} dni.`,
        field: 'newDurationDays',
      };
    }
    newDurationDays = parsedDays;
  }

  let newDueDate: string | undefined;
  const hasRawDueDate =
    obj.newDueDate !== undefined &&
    obj.newDueDate !== null &&
    String(obj.newDueDate).trim() !== '';

  if (hasRawDueDate) {
    const trimmedDue = String(obj.newDueDate).trim();
    if (!isValidContractDate(trimmedDue)) {
      return {
        ok: false,
        error: 'Podaj poprawny nowy termin zakończenia (RRRR-MM-DD).',
        field: 'newDueDate',
      };
    }
    if (trimmedDue < contractDate) {
      return {
        ok: false,
        error: `Nowy termin zakończenia (${trimmedDue}) nie może być wcześniejszy niż data umowy (${contractDate}).`,
        field: 'newDueDate',
      };
    }
    newDueDate = trimmedDue;
  }

  if (newDurationDays !== undefined && newDueDate === undefined) {
    newDueDate = calculateDueDateFromDuration(contractDate, newDurationDays);
  } else if (newDueDate !== undefined && newDurationDays === undefined) {
    newDurationDays = calculateDurationDays(contractDate, newDueDate);
  } else if (newDurationDays !== undefined && newDueDate !== undefined) {
    const expectedDue = calculateDueDateFromDuration(contractDate, newDurationDays);
    if (expectedDue !== newDueDate) {
      return {
        ok: false,
        error: `Podany czas trwania (${newDurationDays} dni) nie odpowiada terminowi zakończenia (${newDueDate}) liczonym od daty umowy (${contractDate}).`,
        field: 'newDurationDays',
      };
    }
  }

  let newValueNet: number | undefined;
  const hasRawValue =
    obj.newValueNet !== undefined &&
    obj.newValueNet !== null &&
    (typeof obj.newValueNet === 'number' || String(obj.newValueNet).trim() !== '');

  if (hasRawValue) {
    if (options.valueFromMilestones) {
      return {
        ok: false,
        error: 'Gdy wartość projektu pochodzi z odbiorów częściowych, aneks nie może zmieniać kwoty umowy.',
        field: 'newValueNet',
      };
    }
    if (typeof obj.newValueNet === 'number') {
      if (!Number.isFinite(obj.newValueNet) || obj.newValueNet < 0) {
        return {
          ok: false,
          error: 'Nowa kwota netto umowy musi być liczbą nieujemną.',
          field: 'newValueNet',
        };
      }
      const rounded = roundMoney(obj.newValueNet);
      if (Math.abs(obj.newValueNet - rounded) > 1e-7) {
        return {
          ok: false,
          error: 'Nowa kwota netto umowy może mieć maksymalnie 2 miejsca po przecinku.',
          field: 'newValueNet',
        };
      }
      newValueNet = rounded;
    } else if (typeof obj.newValueNet === 'string') {
      const parsed = parseMoney(obj.newValueNet);
      if (parsed === null || parsed < 0) {
        return {
          ok: false,
          error: 'Nowa kwota netto umowy musi być poprawną liczbą nieujemną (maks. 2 miejsca po przecinku).',
          field: 'newValueNet',
        };
      }
      newValueNet = parsed;
    } else {
      return {
        ok: false,
        error: 'Nowa kwota netto umowy musi być liczbą.',
        field: 'newValueNet',
      };
    }
  }

  if (newDueDate === undefined && newDurationDays === undefined && newValueNet === undefined) {
    return {
      ok: false,
      error: 'Aneks musi określać nowy czas trwania umowy, nowy termin zakończenia lub nową kwotę netto umowy.',
      field: 'newDueDate',
    };
  }

  let notes: string | undefined;
  if (obj.notes !== undefined && obj.notes !== null) {
    if (typeof obj.notes !== 'string') {
      return { ok: false, error: 'Uwagi aneksu muszą być tekstem.', field: 'notes' };
    }
    const trimmedNotes = obj.notes.trim();
    if (trimmedNotes.length > CONTRACT_FIELD_LIMITS.notes) {
      return {
        ok: false,
        error: `Uwagi aneksu nie mogą przekraczać ${CONTRACT_FIELD_LIMITS.notes} znaków.`,
        field: 'notes',
      };
    }
    if (trimmedNotes) notes = trimmedNotes;
  }

  const annex: ContractAnnex = {
    id: rawId,
    number,
    date,
    ...(newDurationDays !== undefined ? { newDurationDays } : {}),
    ...(newDueDate !== undefined ? { newDueDate } : {}),
    ...(newValueNet !== undefined ? { newValueNet } : {}),
    ...(notes !== undefined ? { notes } : {}),
    ...(typeof obj.createdAt === 'string' && obj.createdAt.trim()
      ? { createdAt: obj.createdAt.trim().slice(0, 64) }
      : {}),
  };

  return { ok: true, annex };
}

export type ValidateContractAnnexesListResult =
  | { ok: true; annexes: ContractAnnex[] }
  | { ok: false; error: string; field?: string };

export function validateContractAnnexesList(
  rawList: unknown,
  options: {
    contractDate?: string | null;
    valueFromMilestones?: boolean;
    generateId?: () => string;
    nowIso?: string;
    existingById?: Map<string, ContractAnnex>;
  }
): ValidateContractAnnexesListResult {
  if (!Array.isArray(rawList)) {
    return { ok: false, error: 'Lista aneksów musi być tablicą.', field: 'contractAnnexes' };
  }
  if (rawList.length > MAX_CONTRACT_ANNEXES) {
    return {
      ok: false,
      error: `Projekt może zawierać maksymalnie ${MAX_CONTRACT_ANNEXES} aneksów.`,
      field: 'contractAnnexes',
    };
  }
  if (rawList.length === 0) {
    return { ok: true, annexes: [] };
  }

  const contractDate = typeof options.contractDate === 'string' ? options.contractDate.trim() : '';
  if (!isValidContractDate(contractDate)) {
    return {
      ok: false,
      error: 'Aneksy wymagają wypełnionej daty umowy.',
      field: 'contractDate',
    };
  }

  const validated: ContractAnnex[] = [];
  const seenIds = new Set<string>();
  const nowIso = options.nowIso || new Date().toISOString();

  for (let i = 0; i < rawList.length; i++) {
    const res = validateContractAnnexInput(rawList[i], {
      contractDate,
      valueFromMilestones: options.valueFromMilestones,
      existingAnnexes: validated,
      editingAnnexId: null,
    });
    if (!res.ok) {
      return { ok: false, error: `Aneks #${i + 1}: ${res.error}`, field: res.field || 'contractAnnexes' };
    }
    const existing = res.annex.id ? options.existingById?.get(res.annex.id) : undefined;
    let id = res.annex.id || (options.generateId ? options.generateId() : `anx-${i + 1}`);
    if (seenIds.has(id)) {
      return {
        ok: false,
        error: `Powielony identyfikator aneksu „${id}”.`,
        field: 'contractAnnexes',
      };
    }
    seenIds.add(id);
    validated.push({
      ...res.annex,
      id,
      createdAt: existing?.createdAt || res.annex.createdAt || nowIso,
    });
  }

  return { ok: true, annexes: validated };
}

export interface ContractTrancheMismatchInfo {
  tranchesTotalNet: number;
  contractValueNet: number;
  diffNet: number;
  message: string;
}

export function getContractTrancheMismatchWarning(
  contractValueNet: number | undefined | null,
  paymentTranches: readonly PaymentTranche[] | undefined | null
): ContractTrancheMismatchInfo | null {
  if (contractValueNet === undefined || contractValueNet === null || !Number.isFinite(contractValueNet)) {
    return null;
  }
  if (!Array.isArray(paymentTranches) || paymentTranches.length === 0) return null;
  const activeTranches = paymentTranches.filter((t) => t && !t.isSkipped);
  if (activeTranches.length === 0) return null;

  const tranchesTotalNet = addMoney(...activeTranches.map((t) => Number(t.amountNet) || 0));
  const diffGrosze = toGrosze(tranchesTotalNet) - toGrosze(contractValueNet);
  if (diffGrosze === 0) return null;

  const diffNet = roundMoney(diffGrosze / 100);
  const fmt = (n: number) =>
    n.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  return {
    tranchesTotalNet,
    contractValueNet: roundMoney(contractValueNet),
    diffNet,
    message: `Suma aktywnych transz płatności (${fmt(tranchesTotalNet)} PLN netto) nie zgadza się z obowiązującą kwotą umowy (${fmt(contractValueNet)} PLN netto). Różnica: ${diffNet > 0 ? '+' : ''}${fmt(diffNet)} PLN.`,
  };
}

export interface EffectiveContractTerms {
  hasAnnexes: boolean;
  sortedAnnexes: ContractAnnex[];
  effectiveStartDate: string;
  originalDueDate?: string;
  originalDurationDays?: number;
  effectiveDueDate: string;
  effectiveDurationDays: number;
  originalValueNet?: number;
  effectiveValueNet?: number;
  effectiveValueGross?: number;
  dueDateChangedByAnnex: boolean;
  valueChangedByAnnex: boolean;
  trancheMismatch: ContractTrancheMismatchInfo | null;
}

/**
 * Jedna wspólna czysta funkcja (klient + serwer) obliczająca obowiązujący
 * termin rozpoczęcia, termin zakończenia umowy, czas trwania umowy (dzień 0)
 * oraz kwoty netto/brutto umowy na podstawie wartości pierwotnych i aneksów
 * posortowanych po dacie (a przy równej dacie — wg kolejności dodania).
 */
export function computeEffectiveContractTerms(
  project: Pick<
    Project,
    | 'startDate'
    | 'dueDate'
    | 'durationDays'
    | 'projectValue'
    | 'projectVatRate'
    | 'valueFromMilestones'
    | 'contractDate'
    | 'contractDurationDays'
    | 'contractEndDate'
    | 'originalDueDate'
    | 'originalDurationDays'
    | 'originalValueNet'
    | 'contractAnnexes'
    | 'paymentTranches'
  >,
  options: { isVatExempt?: boolean; defaultVatRate?: number } = {}
): EffectiveContractTerms {
  const rawAnnexes = Array.isArray(project.contractAnnexes) ? project.contractAnnexes : [];
  const sortedAnnexes = sortContractAnnexes(rawAnnexes);
  const hasAnnexes = sortedAnnexes.length > 0;

  const contractDate =
    typeof project.contractDate === 'string' && isValidContractDate(project.contractDate)
      ? project.contractDate.trim()
      : undefined;

  const effectiveStartDate = contractDate || project.startDate;

  const hasValidOriginalDue =
    typeof project.originalDueDate === 'string' && isValidContractDate(project.originalDueDate);
  const hasValidOriginalDuration =
    typeof project.originalDurationDays === 'number' &&
    Number.isFinite(project.originalDurationDays) &&
    project.originalDurationDays >= 0;
  const hasValidContractEnd =
    typeof project.contractEndDate === 'string' && isValidContractDate(project.contractEndDate);
  const hasValidContractDuration =
    typeof project.contractDurationDays === 'number' &&
    Number.isFinite(project.contractDurationDays) &&
    project.contractDurationDays >= 0;

  let baseDueDate = project.dueDate;
  if (hasValidOriginalDue) {
    baseDueDate = project.originalDueDate!.trim();
  } else if (hasValidOriginalDuration && isValidContractDate(effectiveStartDate)) {
    baseDueDate = calculateDueDateFromDuration(
      effectiveStartDate,
      Math.round(project.originalDurationDays!)
    );
  } else if (hasValidContractEnd) {
    baseDueDate = project.contractEndDate!.trim();
  } else if (hasValidContractDuration && isValidContractDate(effectiveStartDate)) {
    baseDueDate = calculateDueDateFromDuration(
      effectiveStartDate,
      Math.round(project.contractDurationDays!)
    );
  }

  const baseDurationDays =
    hasValidOriginalDuration && (hasAnnexes || !hasValidContractDuration)
      ? Math.round(project.originalDurationDays!)
      : isValidContractDate(effectiveStartDate) && isValidContractDate(baseDueDate)
      ? calculateDurationDays(effectiveStartDate, baseDueDate)
      : hasValidContractDuration
      ? Math.round(project.contractDurationDays!)
      : normalizeDurationDays(project.durationDays, 0);

  let effectiveDueDate = baseDueDate;
  let effectiveDurationDays = baseDurationDays;
  let dueDateChangedByAnnex = false;

  const baseValueNet =
    typeof project.originalValueNet === 'number' && Number.isFinite(project.originalValueNet)
      ? roundMoney(project.originalValueNet)
      : typeof project.projectValue === 'number' && Number.isFinite(project.projectValue)
      ? roundMoney(project.projectValue)
      : undefined;

  let effectiveValueNet = baseValueNet;
  let valueChangedByAnnex = false;

  for (const annex of sortedAnnexes) {
    const hasAnnexDue =
      typeof annex.newDueDate === 'string' && isValidContractDate(annex.newDueDate);
    const hasAnnexDuration =
      typeof annex.newDurationDays === 'number' &&
      Number.isFinite(annex.newDurationDays) &&
      annex.newDurationDays >= 0;

    if (hasAnnexDue) {
      effectiveDueDate = annex.newDueDate!.trim();
      effectiveDurationDays = isValidContractDate(effectiveStartDate)
        ? calculateDurationDays(effectiveStartDate, effectiveDueDate)
        : hasAnnexDuration
        ? Math.round(annex.newDurationDays!)
        : effectiveDurationDays;
      dueDateChangedByAnnex = true;
    } else if (hasAnnexDuration) {
      effectiveDurationDays = Math.round(annex.newDurationDays!);
      if (isValidContractDate(effectiveStartDate)) {
        effectiveDueDate = calculateDueDateFromDuration(
          effectiveStartDate,
          effectiveDurationDays
        );
      }
      dueDateChangedByAnnex = true;
    }

    if (
      !project.valueFromMilestones &&
      typeof annex.newValueNet === 'number' &&
      Number.isFinite(annex.newValueNet) &&
      annex.newValueNet >= 0
    ) {
      effectiveValueNet = roundMoney(annex.newValueNet);
      valueChangedByAnnex = true;
    }
  }

  if (!dueDateChangedByAnnex && isValidContractDate(effectiveStartDate) && isValidContractDate(effectiveDueDate)) {
    effectiveDurationDays = calculateDurationDays(effectiveStartDate, effectiveDueDate);
  }

  const vatRate = options.isVatExempt
    ? 0
    : typeof project.projectVatRate === 'number' && Number.isFinite(project.projectVatRate)
    ? project.projectVatRate
    : options.defaultVatRate ?? 23;

  const effectiveValueGross =
    effectiveValueNet !== undefined
      ? options.isVatExempt
        ? effectiveValueNet
        : calcGrossFromNet(effectiveValueNet, vatRate)
      : undefined;

  const trancheMismatch = project.valueFromMilestones
    ? null
    : getContractTrancheMismatchWarning(effectiveValueNet, project.paymentTranches);

  return {
    hasAnnexes,
    sortedAnnexes,
    effectiveStartDate,
    originalDueDate: hasAnnexes ? baseDueDate : project.originalDueDate,
    originalDurationDays: hasAnnexes ? baseDurationDays : project.originalDurationDays,
    effectiveDueDate,
    effectiveDurationDays,
    originalValueNet: hasAnnexes ? baseValueNet : project.originalValueNet,
    effectiveValueNet,
    effectiveValueGross,
    dueDateChangedByAnnex,
    valueChangedByAnnex,
    trancheMismatch,
  };
}

/**
 * Idempotentna migracja istniejących projektów przy odczycie:
 * - gdy projekt ma poprawną datę umowy (`contractDate`), a nie ma `contractEndDate`,
 *   ustawia `contractEndDate` na dotychczasowy obowiązujący termin umowy
 *   (wynikający z `originalDueDate` + aneksów lub `dueDate`),
 * - gdy brak `contractDurationDays`, wylicza go od `contractDate` wg reguły dnia 0,
 * - nigdy nie zmienia `dueDate` (terminu harmonogramu).
 * Ponowne wywołanie daje dokładnie ten sam wynik.
 */
export function normalizeProjectContractTerms<
  T extends Partial<Project> & Record<string, any>
>(project: T): T {
  if (!project || typeof project !== 'object') return project;
  const contractDate =
    typeof project.contractDate === 'string' && isValidContractDate(project.contractDate)
      ? project.contractDate.trim()
      : undefined;
  if (!contractDate) return project;

  const hasValidEnd =
    typeof project.contractEndDate === 'string' && isValidContractDate(project.contractEndDate);
  const hasValidDur =
    typeof project.contractDurationDays === 'number' &&
    Number.isFinite(project.contractDurationDays) &&
    Number.isInteger(project.contractDurationDays) &&
    project.contractDurationDays >= 0;

  if (!hasValidEnd && hasValidDur) {
    project.contractEndDate = calculateDueDateFromDuration(
      contractDate,
      project.contractDurationDays!
    );
    return project;
  }

  if (hasValidEnd && !hasValidDur) {
    project.contractDurationDays = calculateDurationDays(
      contractDate,
      project.contractEndDate!.trim()
    );
    return project;
  }

  if (!hasValidEnd && !hasValidDur) {
    const terms = computeEffectiveContractTerms({
      startDate: project.startDate || contractDate,
      dueDate: project.dueDate || contractDate,
      durationDays: normalizeDurationDays(project.durationDays, 0),
      projectValue: project.projectValue,
      projectVatRate: project.projectVatRate,
      valueFromMilestones: project.valueFromMilestones,
      contractDate,
      originalDueDate: project.originalDueDate,
      originalDurationDays: project.originalDurationDays,
      originalValueNet: project.originalValueNet,
      contractAnnexes: project.contractAnnexes,
      paymentTranches: project.paymentTranches,
    });
    if (isValidContractDate(terms.effectiveDueDate)) {
      project.contractEndDate = terms.effectiveDueDate;
      project.contractDurationDays = calculateDurationDays(contractDate, terms.effectiveDueDate);
    }
    if (
      Array.isArray(project.contractAnnexes) &&
      project.contractAnnexes.length > 0 &&
      project.originalDurationDays === undefined &&
      isValidContractDate(terms.originalDueDate)
    ) {
      project.originalDurationDays = calculateDurationDays(
        contractDate,
        terms.originalDueDate!
      );
    }
  }

  return project;
}

/**
 * Walidacja aneksów umowy w importowanym pliku app_state.json.
 */
export function validateImportedContractAnnexes(
  rawAnnexes: unknown,
  projectLabel: string
): string | null {
  if (rawAnnexes === undefined) return null;
  if (!Array.isArray(rawAnnexes)) {
    return `Pole „contractAnnexes” w ${projectLabel} musi być tablicą.`;
  }
  if (rawAnnexes.length > MAX_CONTRACT_ANNEXES) {
    return `Pole „contractAnnexes” w ${projectLabel} może zawierać maks. ${MAX_CONTRACT_ANNEXES} elementów.`;
  }
  const seenNumbers = new Set<string>();
  const seenIds = new Set<string>();
  for (let i = 0; i < rawAnnexes.length; i++) {
    const item = rawAnnexes[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return `Element ${projectLabel}.contractAnnexes[${i}] musi być obiektem.`;
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== 'string' || !obj.id.trim() || obj.id.length > CONTRACT_FIELD_LIMITS.annexId) {
      return `Nieprawidłowe pole „id” w ${projectLabel}.contractAnnexes[${i}].`;
    }
    if (seenIds.has(obj.id)) {
      return `Powielone „id” (${obj.id}) w ${projectLabel}.contractAnnexes[${i}].`;
    }
    seenIds.add(obj.id);

    if (
      typeof obj.number !== 'string' ||
      !obj.number.trim() ||
      obj.number.length > CONTRACT_FIELD_LIMITS.annexNumber
    ) {
      return `Nieprawidłowe pole „number” w ${projectLabel}.contractAnnexes[${i}].`;
    }
    const normNum = obj.number.trim().toLocaleLowerCase('pl-PL');
    if (seenNumbers.has(normNum)) {
      return `Powielony numer aneksu „${obj.number}” w ${projectLabel}.contractAnnexes[${i}].`;
    }
    seenNumbers.add(normNum);

    if (!isValidContractDate(obj.date)) {
      return `Nieprawidłowa data aneksu „date” w ${projectLabel}.contractAnnexes[${i}].`;
    }
    if (obj.newDurationDays !== undefined && obj.newDurationDays !== null) {
      if (
        typeof obj.newDurationDays !== 'number' ||
        !Number.isFinite(obj.newDurationDays) ||
        !Number.isInteger(obj.newDurationDays) ||
        obj.newDurationDays < 0 ||
        obj.newDurationDays > MAX_CONTRACT_DURATION_DAYS
      ) {
        return `Nieprawidłowa liczba dni „newDurationDays” w ${projectLabel}.contractAnnexes[${i}].`;
      }
    }
    if (obj.newDueDate !== undefined && obj.newDueDate !== null && obj.newDueDate !== '') {
      if (!isValidContractDate(obj.newDueDate)) {
        return `Nieprawidłowa data „newDueDate” w ${projectLabel}.contractAnnexes[${i}].`;
      }
    }
    if (obj.newValueNet !== undefined && obj.newValueNet !== null) {
      if (typeof obj.newValueNet !== 'number' || !Number.isFinite(obj.newValueNet) || obj.newValueNet < 0) {
        return `Nieprawidłowa kwota „newValueNet” w ${projectLabel}.contractAnnexes[${i}].`;
      }
    }
    if (obj.notes !== undefined && obj.notes !== null) {
      if (typeof obj.notes !== 'string' || obj.notes.length > CONTRACT_FIELD_LIMITS.notes) {
        return `Nieprawidłowe pole „notes” w ${projectLabel}.contractAnnexes[${i}].`;
      }
    }
    if (obj.createdAt !== undefined && obj.createdAt !== null) {
      if (typeof obj.createdAt !== 'string' || obj.createdAt.length > 100) {
        return `Nieprawidłowe pole „createdAt” w ${projectLabel}.contractAnnexes[${i}].`;
      }
    }
  }
  return null;
}

/**
 * Sprawdza, czy zmiana tablicy contractAnnexes dotyczy danych finansowych (kwoty newValueNet).
 * Zwraca true, jeśli:
 * - dodano lub zmieniono wartość `newValueNet` na dowolnym aneksie,
 * - usunięto aneks, który posiadał `newValueNet`,
 * - jawnie przesłano `newValueNet` (nawet null) na aneksie, który miał wcześniej kwotę.
 */
export function doesAnnexPatchTouchFinance(
  prevAnnexes: readonly ContractAnnex[] | undefined,
  nextAnnexes: unknown
): boolean {
  if (!Array.isArray(nextAnnexes)) return false;
  const prevList = Array.isArray(prevAnnexes) ? prevAnnexes : [];
  const prevById = new Map<string, ContractAnnex>();
  for (const p of prevList) {
    if (p && typeof p.id === 'string') prevById.set(p.id, p);
  }

  const nextIds = new Set<string>();
  for (const raw of nextAnnexes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id : '';
    if (id) nextIds.add(id);

    const hasNewValueProp = Object.prototype.hasOwnProperty.call(item, 'newValueNet');
    const prev = id ? prevById.get(id) : undefined;
    const prevVal = prev?.newValueNet;

    if (hasNewValueProp) {
      const rawVal = item.newValueNet;
      if (rawVal === undefined || rawVal === null || rawVal === '') {
        if (prevVal !== undefined) return true;
      } else {
        const nextNum = typeof rawVal === 'number' ? rawVal : parseMoney(String(rawVal));
        if (prevVal === undefined || nextNum === null || toGrosze(nextNum) !== toGrosze(prevVal)) {
          return true;
        }
      }
    }
  }

  for (const prev of prevList) {
    if (prev.newValueNet !== undefined && !nextIds.has(prev.id)) {
      return true;
    }
  }

  return false;
}

/**
 * Dla użytkownika bez uprawnień do edycji finansów przywraca zapisane po stronie serwera
 * wartości `newValueNet` na istniejących aneksach (żeby aktualizacja terminu nie skasowała kwoty).
 */
export function preserveAnnexFinanceValues(
  prevAnnexes: readonly ContractAnnex[] | undefined,
  nextAnnexes: unknown
): unknown {
  if (!Array.isArray(nextAnnexes)) return nextAnnexes;
  const prevById = new Map<string, ContractAnnex>();
  for (const p of Array.isArray(prevAnnexes) ? prevAnnexes : []) {
    if (p && typeof p.id === 'string') prevById.set(p.id, p);
  }
  return nextAnnexes.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id : '';
    const prev = id ? prevById.get(id) : undefined;
    if (prev && prev.newValueNet !== undefined) {
      return { ...item, newValueNet: prev.newValueNet };
    }
    const { newValueNet: _omit, ...rest } = item;
    return rest;
  });
}
