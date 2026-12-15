import type {
  PaymentTranche,
  Project,
  ProjectDeliverable,
  ProjectDeliverableSubitem,
  TemplateDeliverableBlueprint,
  TemplateDeliverableSubitemBlueprint,
} from '../types/index.js';

export const DELIVERABLE_LIMITS = {
  maxItems: 100,
  maxSubitemsPerItem: 20,
  maxTotalEntries: 200,
  idMax: 100,
  nameMax: 200,
  copiesMin: 1,
  copiesMax: 999,
  defaultCopies: 1,
  unitMax: 20,
  defaultUnit: 'egz.',
  notesMax: 500,
} as const;

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const ALLOWED_PROJECT_DELIVERABLE_KEYS = new Set([
  'id',
  'name',
  'copies',
  'baseCopies',
  'unit',
  'doneCopies',
  'isDone',
  'doneAt',
  'doneBy',
  'notes',
  'trancheId',
  'subitems',
]);

const ALLOWED_PROJECT_SUBITEM_KEYS = new Set([
  'id',
  'name',
  'copies',
  'unit',
  'doneCopies',
  'isDone',
  'doneAt',
  'doneBy',
  'notes',
]);

const ALLOWED_TEMPLATE_DELIVERABLE_KEYS = new Set([
  'id',
  'name',
  'copies',
  'unit',
  'notes',
  'subitems',
]);

const ALLOWED_TEMPLATE_SUBITEM_KEYS = new Set([
  'id',
  'name',
  'copies',
  'unit',
  'notes',
]);

function hasOwnForbiddenKey(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false;
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) return true;
  }
  return false;
}

function findUnknownObjectKey(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>
): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) return key;
  }
  return null;
}

function generateDeliverableId(prefix = 'del'): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function allocateUniqueId(seenIds: Set<string>, prefix = 'del'): string {
  let candidate = generateDeliverableId(prefix);
  while (seenIds.has(candidate)) {
    candidate = generateDeliverableId(prefix);
  }
  seenIds.add(candidate);
  return candidate;
}

export function normalizeDeliverableSubitem(
  raw: ProjectDeliverableSubitem
): ProjectDeliverableSubitem {
  const copies =
    typeof raw?.copies === 'number' && Number.isFinite(raw.copies) && raw.copies >= 0
      ? Math.round(raw.copies)
      : DELIVERABLE_LIMITS.defaultCopies;

  const doneCopies =
    typeof raw?.doneCopies === 'number' && Number.isFinite(raw.doneCopies)
      ? Math.min(copies, Math.max(0, Math.round(raw.doneCopies)))
      : raw?.isDone === true
        ? copies
        : 0;

  const isDone = doneCopies === copies && copies > 0;
  const unit =
    typeof raw?.unit === 'string' && raw.unit.trim()
      ? raw.unit.trim()
      : DELIVERABLE_LIMITS.defaultUnit;
  const notes =
    typeof raw?.notes === 'string' && raw.notes.trim() ? raw.notes.trim() : undefined;

  return {
    id: typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : generateDeliverableId('dsub'),
    name: typeof raw?.name === 'string' ? raw.name : '',
    copies,
    unit,
    doneCopies,
    isDone,
    ...(isDone && typeof raw?.doneAt === 'string' && raw.doneAt ? { doneAt: raw.doneAt } : {}),
    ...(isDone && typeof raw?.doneBy === 'string' && raw.doneBy ? { doneBy: raw.doneBy } : {}),
    ...(notes ? { notes } : {}),
  };
}

export function normalizeDeliverable(raw: ProjectDeliverable): ProjectDeliverable {
  const unit =
    typeof raw?.unit === 'string' && raw.unit.trim()
      ? raw.unit.trim()
      : DELIVERABLE_LIMITS.defaultUnit;
  const notes =
    typeof raw?.notes === 'string' && raw.notes.trim() ? raw.notes.trim() : undefined;
  const trancheId =
    typeof raw?.trancheId === 'string' && raw.trancheId.trim() ? raw.trancheId.trim() : undefined;

  if (Array.isArray(raw?.subitems) && raw.subitems.length > 0) {
    const normalizedSubitems = raw.subitems
      .filter((s): s is ProjectDeliverableSubitem => Boolean(s && typeof s === 'object'))
      .map((s) => normalizeDeliverableSubitem(s));

    if (normalizedSubitems.length > 0) {
      const copies = normalizedSubitems.reduce((sum, s) => sum + s.copies, 0);
      const doneCopies = normalizedSubitems.reduce((sum, s) => sum + (s.doneCopies ?? 0), 0);
      const isDone = normalizedSubitems.every((s) => s.isDone);
      const baseCopies =
        typeof raw?.baseCopies === 'number' &&
        Number.isFinite(raw.baseCopies) &&
        raw.baseCopies >= DELIVERABLE_LIMITS.copiesMin
          ? Math.min(
              DELIVERABLE_LIMITS.copiesMax,
              Math.max(DELIVERABLE_LIMITS.copiesMin, Math.round(raw.baseCopies))
            )
          : undefined;

      return {
        id: typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : generateDeliverableId(),
        name: typeof raw?.name === 'string' ? raw.name : '',
        copies,
        ...(baseCopies !== undefined ? { baseCopies } : {}),
        unit,
        doneCopies,
        isDone,
        ...(isDone && typeof raw?.doneAt === 'string' && raw.doneAt ? { doneAt: raw.doneAt } : {}),
        ...(isDone && typeof raw?.doneBy === 'string' && raw.doneBy ? { doneBy: raw.doneBy } : {}),
        ...(notes ? { notes } : {}),
        ...(trancheId ? { trancheId } : {}),
        subitems: normalizedSubitems,
      };
    }
  }

  const copies =
    typeof raw?.copies === 'number' && Number.isFinite(raw.copies) && raw.copies >= 0
      ? Math.round(raw.copies)
      : DELIVERABLE_LIMITS.defaultCopies;

  const doneCopies =
    typeof raw?.doneCopies === 'number' && Number.isFinite(raw.doneCopies)
      ? Math.min(copies, Math.max(0, Math.round(raw.doneCopies)))
      : raw?.isDone === true
        ? copies
        : 0;

  const isDone = doneCopies === copies && copies > 0;

  return {
    id: typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : generateDeliverableId(),
    name: typeof raw?.name === 'string' ? raw.name : '',
    copies,
    unit,
    doneCopies,
    isDone,
    ...(isDone && typeof raw?.doneAt === 'string' && raw.doneAt ? { doneAt: raw.doneAt } : {}),
    ...(isDone && typeof raw?.doneBy === 'string' && raw.doneBy ? { doneBy: raw.doneBy } : {}),
    ...(notes ? { notes } : {}),
    ...(trancheId ? { trancheId } : {}),
  };
}

export function normalizeDeliverablesList(
  deliverables?: readonly ProjectDeliverable[] | null
): ProjectDeliverable[] {
  if (!Array.isArray(deliverables) || deliverables.length === 0) return [];
  return deliverables
    .filter((d): d is ProjectDeliverable => Boolean(d && typeof d === 'object'))
    .map((d) => normalizeDeliverable(d));
}

function clampDeliverableCopies(val: number): number {
  return Math.min(
    DELIVERABLE_LIMITS.copiesMax,
    Math.max(DELIVERABLE_LIMITS.copiesMin, Math.round(val))
  );
}

/**
 * Zwraca sugerowaną liczbę egzemplarzy dla nowej podkategorii:
 * baseCopies -> ostatnia użyta ilość z istniejących podkategorii -> 1 (zawsze w zakresie copiesMin..copiesMax).
 */
export function suggestSubitemCopies(
  deliverable?: Pick<ProjectDeliverable, 'baseCopies' | 'subitems'> | null
): number {
  if (
    typeof deliverable?.baseCopies === 'number' &&
    Number.isFinite(deliverable.baseCopies) &&
    deliverable.baseCopies >= DELIVERABLE_LIMITS.copiesMin
  ) {
    return clampDeliverableCopies(deliverable.baseCopies);
  }
  const subs = Array.isArray(deliverable?.subitems) ? deliverable!.subitems! : [];
  for (let i = subs.length - 1; i >= 0; i -= 1) {
    const c = subs[i]?.copies;
    if (typeof c === 'number' && Number.isFinite(c) && c >= DELIVERABLE_LIMITS.copiesMin) {
      return clampDeliverableCopies(c);
    }
  }
  return DELIVERABLE_LIMITS.defaultCopies;
}

export function clearOrphanedDeliverableTrancheLinks(
  deliverables?: readonly ProjectDeliverable[] | null,
  validTrancheIds?: ReadonlySet<string> | readonly string[] | null
): ProjectDeliverable[] {
  const normalized = normalizeDeliverablesList(deliverables);
  if (normalized.length === 0) return [];
  const validSet =
    validTrancheIds instanceof Set
      ? validTrancheIds
      : Array.isArray(validTrancheIds)
        ? new Set(
            validTrancheIds
              .filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
              .map((id) => id.trim())
          )
        : new Set<string>();

  return normalized.map((item) => {
    if (!item.trancheId || validSet.has(item.trancheId)) {
      return item;
    }
    const { trancheId: _removed, ...rest } = item;
    return rest;
  });
}

export interface TrancheDeliverableStatus {
  trancheId: string;
  itemCount: number;
  doneItemCount: number;
  copiesTotal: number;
  copiesDone: number;
  percent: number;
  allDone: boolean;
  unfinishedNames: string[];
}

export function getTrancheDeliverableStatus(
  project: Pick<Project, 'deliverables'> | null | undefined,
  trancheId: string
): TrancheDeliverableStatus {
  const cleanTrancheId = typeof trancheId === 'string' ? trancheId.trim() : '';
  const deliverables = normalizeDeliverablesList(project?.deliverables);
  const linked = cleanTrancheId
    ? deliverables.filter((d) => d.trancheId === cleanTrancheId)
    : [];

  if (linked.length === 0) {
    return {
      trancheId: cleanTrancheId,
      itemCount: 0,
      doneItemCount: 0,
      copiesTotal: 0,
      copiesDone: 0,
      percent: 0,
      allDone: false,
      unfinishedNames: [],
    };
  }

  let doneItemCount = 0;
  let copiesTotal = 0;
  let copiesDone = 0;
  const unfinishedNames: string[] = [];

  for (const item of linked) {
    if (item.isDone) {
      doneItemCount += 1;
    } else {
      unfinishedNames.push(item.name);
    }
    copiesTotal += item.copies;
    copiesDone += item.doneCopies ?? 0;
  }

  const percent = copiesTotal > 0 ? Math.round((copiesDone / copiesTotal) * 100) : 0;

  return {
    trancheId: cleanTrancheId,
    itemCount: linked.length,
    doneItemCount,
    copiesTotal,
    copiesDone,
    percent,
    allDone: doneItemCount === linked.length,
    unfinishedNames,
  };
}

export function getUnassignedDeliverables(
  project: {
    deliverables?: readonly ProjectDeliverable[] | null;
    paymentTranches?: readonly Pick<PaymentTranche, 'id'>[] | null;
  } | null | undefined
): ProjectDeliverable[] {
  const deliverables = normalizeDeliverablesList(project?.deliverables);
  if (deliverables.length === 0) return [];
  if (Array.isArray(project?.paymentTranches)) {
    const validIds = new Set(
      project!.paymentTranches!
        .filter((t) => t && typeof t.id === 'string' && Boolean(t.id.trim()))
        .map((t) => t.id.trim())
    );
    return deliverables.filter((d) => !d.trancheId || !validIds.has(d.trancheId));
  }
  return deliverables.filter((d) => !d.trancheId);
}

export interface DeliverablesSummary {
  done: number;
  total: number;
  copiesDone: number;
  copiesTotal: number;
  percent: number;
  label: string;
}

export function getDeliverablesSummary(
  deliverables?: readonly ProjectDeliverable[] | null
): DeliverablesSummary {
  const normalized = normalizeDeliverablesList(deliverables);
  if (normalized.length === 0) {
    return {
      done: 0,
      total: 0,
      copiesDone: 0,
      copiesTotal: 0,
      percent: 0,
      label: '0/0 egz. (0/0 poz.)',
    };
  }

  let total = 0;
  let done = 0;
  let copiesTotal = 0;
  let copiesDone = 0;

  for (const item of normalized) {
    const leaves =
      item.subitems && item.subitems.length > 0 ? item.subitems : [item];
    for (const leaf of leaves) {
      total += 1;
      if (leaf.isDone) done += 1;
      copiesTotal += leaf.copies;
      copiesDone += leaf.doneCopies ?? 0;
    }
  }

  const percent = copiesTotal > 0 ? Math.round((copiesDone / copiesTotal) * 100) : 0;
  return {
    done,
    total,
    copiesDone,
    copiesTotal,
    percent,
    label: `${copiesDone}/${copiesTotal} egz. (${done}/${total} poz.)`,
  };
}

export interface FlattenedDeliverableRow {
  kind: 'item' | 'subitem';
  level: 0 | 1;
  item: ProjectDeliverable;
  subitem?: ProjectDeliverableSubitem;
  deliverableId: string;
  subitemId?: string;
  id: string;
  name: string;
  copies: number;
  doneCopies: number;
  unit: string;
  isDone: boolean;
  hasSubitems: boolean;
  doneAt?: string;
  doneBy?: string;
  notes?: string;
  parentIndex: number;
  subitemIndex?: number;
}

export function flattenDeliverables(
  deliverables?: readonly ProjectDeliverable[] | null
): FlattenedDeliverableRow[] {
  const normalized = normalizeDeliverablesList(deliverables);
  const rows: FlattenedDeliverableRow[] = [];

  normalized.forEach((item, parentIndex) => {
    const hasSubitems = Boolean(item.subitems && item.subitems.length > 0);
    rows.push({
      kind: 'item',
      level: 0,
      item,
      deliverableId: item.id,
      id: item.id,
      name: item.name,
      copies: item.copies,
      doneCopies: item.doneCopies ?? 0,
      unit: item.unit,
      isDone: item.isDone,
      hasSubitems,
      ...(item.doneAt ? { doneAt: item.doneAt } : {}),
      ...(item.doneBy ? { doneBy: item.doneBy } : {}),
      ...(item.notes ? { notes: item.notes } : {}),
      parentIndex,
    });

    if (item.subitems && item.subitems.length > 0) {
      item.subitems.forEach((subitem, subitemIndex) => {
        rows.push({
          kind: 'subitem',
          level: 1,
          item,
          subitem,
          deliverableId: item.id,
          subitemId: subitem.id,
          id: subitem.id,
          name: subitem.name,
          copies: subitem.copies,
          doneCopies: subitem.doneCopies ?? 0,
          unit: subitem.unit,
          isDone: subitem.isDone,
          hasSubitems: false,
          ...(subitem.doneAt ? { doneAt: subitem.doneAt } : {}),
          ...(subitem.doneBy ? { doneBy: subitem.doneBy } : {}),
          ...(subitem.notes ? { notes: subitem.notes } : {}),
          parentIndex,
          subitemIndex,
        });
      });
    }
  });

  return rows;
}

function validateCommonLeafProgress(params: {
  obj: Record<string, unknown>;
  name: string;
  copies: number;
  prev?: { copies: number; doneCopies?: number; isDone: boolean; doneAt?: string; doneBy?: string };
  actorName: string;
  nowIso: string;
  itemNoun: string;
}):
  | { ok: true; doneCopies: number; isDone: boolean; doneAt?: string; doneBy?: string }
  | { ok: false; error: string; field: 'deliverables' } {
  const { obj, name, copies, prev, actorName, nowIso, itemNoun } = params;

  if (obj.isDone !== undefined && typeof obj.isDone !== 'boolean') {
    return {
      ok: false,
      error: `Pole isDone ${itemNoun} "${name}" musi być wartością logiczną.`,
      field: 'deliverables',
    };
  }

  const resolvedPrevDoneCopies = prev
    ? typeof prev.doneCopies === 'number'
      ? prev.doneCopies
      : prev.isDone
        ? prev.copies
        : 0
    : 0;

  let doneCopies: number;
  if (obj.doneCopies !== undefined && obj.doneCopies !== null) {
    if (
      typeof obj.doneCopies !== 'number' ||
      !Number.isInteger(obj.doneCopies) ||
      obj.doneCopies < 0
    ) {
      return {
        ok: false,
        error: `Pole doneCopies ${itemNoun} "${name}" musi być nieujemną liczbą całkowitą.`,
        field: 'deliverables',
      };
    }

    let resolvedDoneCopies = obj.doneCopies;
    if (resolvedDoneCopies > copies) {
      const copiesShrankFromPrev =
        Boolean(prev) &&
        copies < prev!.copies &&
        resolvedDoneCopies <= Math.max(prev!.copies, resolvedPrevDoneCopies);
      if (copiesShrankFromPrev) {
        resolvedDoneCopies = copies;
      } else {
        return {
          ok: false,
          error: `Pole doneCopies (${resolvedDoneCopies}) ${itemNoun} "${name}" nie może przekraczać liczby egzemplarzy (${copies}).`,
          field: 'deliverables',
        };
      }
    }

    const isLegacyCheckboxToggle =
      Boolean(prev) &&
      copies === prev!.copies &&
      resolvedDoneCopies === resolvedPrevDoneCopies &&
      typeof obj.isDone === 'boolean' &&
      obj.isDone !== prev!.isDone;

    doneCopies = isLegacyCheckboxToggle ? (obj.isDone ? copies : 0) : resolvedDoneCopies;
  } else {
    doneCopies = obj.isDone === true ? copies : 0;
  }

  const isDone = doneCopies === copies && copies > 0;
  let doneAt: string | undefined;
  let doneBy: string | undefined;

  if (isDone) {
    if (prev && prev.isDone) {
      doneAt = prev.doneAt || nowIso;
      doneBy = prev.doneBy || actorName;
    } else {
      doneAt = nowIso;
      doneBy = actorName;
    }
  }

  return {
    ok: true,
    doneCopies,
    isDone,
    ...(doneAt ? { doneAt } : {}),
    ...(doneBy ? { doneBy } : {}),
  };
}

export function validateProjectDeliverables(
  raw: unknown,
  options?: {
    existingDeliverables?: readonly ProjectDeliverable[] | null;
    actorName?: string;
    nowIso?: string;
    validTrancheIds?: ReadonlySet<string> | readonly string[] | null;
  }
):
  | { ok: true; deliverables: ProjectDeliverable[] }
  | { ok: false; error: string; field: 'deliverables' } {
  if (raw === null || raw === undefined) {
    return { ok: true, deliverables: [] };
  }
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      error: 'Pole deliverables (elementy do odbioru) musi być tablicą.',
      field: 'deliverables',
    };
  }
  if (raw.length > DELIVERABLE_LIMITS.maxItems) {
    return {
      ok: false,
      error: `Projekt może zawierać maksymalnie ${DELIVERABLE_LIMITS.maxItems} elementów do odbioru.`,
      field: 'deliverables',
    };
  }

  const prevNormalized = normalizeDeliverablesList(options?.existingDeliverables);
  const prevById = new Map<string, ProjectDeliverable>();
  const prevSubById = new Map<string, ProjectDeliverableSubitem>();
  for (const prev of prevNormalized) {
    if (prev.id) prevById.set(prev.id, prev);
    for (const sub of prev.subitems || []) {
      if (sub.id) prevSubById.set(sub.id, sub);
    }
  }

  const nowIso = options?.nowIso || new Date().toISOString();
  const actorName = (options?.actorName || '').trim() || 'Użytkownik';
  const validTrancheSet =
    options?.validTrancheIds instanceof Set
      ? options.validTrancheIds
      : Array.isArray(options?.validTrancheIds)
        ? new Set(
            options.validTrancheIds
              .filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
              .map((id) => id.trim())
          )
        : null;
  const seenIds = new Set<string>();
  const normalized: ProjectDeliverable[] = [];
  let totalEntries = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item) || hasOwnForbiddenKey(item)) {
      return {
        ok: false,
        error: `Nieprawidłowy format elementu do odbioru na pozycji ${i + 1} (deliverables).`,
        field: 'deliverables',
      };
    }

    const obj = item as Record<string, unknown>;
    const unknownKey = findUnknownObjectKey(obj, ALLOWED_PROJECT_DELIVERABLE_KEYS);
    if (unknownKey) {
      return {
        ok: false,
        error: `Nieznane pole "${unknownKey}" w elemencie do odbioru na pozycji ${i + 1} (deliverables).`,
        field: 'deliverables',
      };
    }

    if (typeof obj.name !== 'string' || !obj.name.trim()) {
      return {
        ok: false,
        error: `Nazwa elementu do odbioru na pozycji ${i + 1} nie może być pusta.`,
        field: 'deliverables',
      };
    }
    const name = obj.name.trim();
    if (name.length > DELIVERABLE_LIMITS.nameMax) {
      return {
        ok: false,
        error: `Nazwa elementu do odbioru nie może przekraczać ${DELIVERABLE_LIMITS.nameMax} znaków.`,
        field: 'deliverables',
      };
    }

    let unit: string = DELIVERABLE_LIMITS.defaultUnit;
    if (obj.unit !== undefined && obj.unit !== null && obj.unit !== '') {
      if (typeof obj.unit !== 'string') {
        return {
          ok: false,
          error: 'Jednostka elementu do odbioru musi być tekstem.',
          field: 'deliverables',
        };
      }
      const trimmedUnit = obj.unit.trim();
      if (trimmedUnit.length > DELIVERABLE_LIMITS.unitMax) {
        return {
          ok: false,
          error: `Jednostka elementu do odbioru nie może przekraczać ${DELIVERABLE_LIMITS.unitMax} znaków.`,
          field: 'deliverables',
        };
      }
      if (trimmedUnit) unit = trimmedUnit;
    }

    let notes: string | undefined;
    if (obj.notes !== undefined && obj.notes !== null && obj.notes !== '') {
      if (typeof obj.notes !== 'string') {
        return {
          ok: false,
          error: 'Notatka elementu do odbioru musi być tekstem.',
          field: 'deliverables',
        };
      }
      const trimmedNotes = obj.notes.trim();
      if (trimmedNotes.length > DELIVERABLE_LIMITS.notesMax) {
        return {
          ok: false,
          error: `Notatka elementu do odbioru nie może przekraczać ${DELIVERABLE_LIMITS.notesMax} znaków.`,
          field: 'deliverables',
        };
      }
      if (trimmedNotes) notes = trimmedNotes;
    }

    let id: string;
    if (obj.id !== undefined && obj.id !== null && obj.id !== '') {
      if (typeof obj.id !== 'string') {
        return {
          ok: false,
          error: 'Pole id elementu do odbioru musi być tekstem.',
          field: 'deliverables',
        };
      }
      const trimmedId = obj.id.trim().slice(0, DELIVERABLE_LIMITS.idMax);
      if (!trimmedId) {
        id = allocateUniqueId(seenIds, 'del');
      } else {
        if (seenIds.has(trimmedId)) {
          return {
            ok: false,
            error: `Zduplikowany identyfikator elementu do odbioru "${trimmedId}" (deliverables).`,
            field: 'deliverables',
          };
        }
        seenIds.add(trimmedId);
        id = trimmedId;
      }
    } else {
      id = allocateUniqueId(seenIds, 'del');
    }

    if (obj.subitems !== undefined && obj.subitems !== null && !Array.isArray(obj.subitems)) {
      return {
        ok: false,
        error: `Pole subitems elementu "${name}" musi być tablicą (deliverables).`,
        field: 'deliverables',
      };
    }

    const rawSubitems = Array.isArray(obj.subitems) ? obj.subitems : [];
    if (rawSubitems.length > DELIVERABLE_LIMITS.maxSubitemsPerItem) {
      return {
        ok: false,
        error: `Element "${name}" może zawierać maksymalnie ${DELIVERABLE_LIMITS.maxSubitemsPerItem} podkategorii.`,
        field: 'deliverables',
      };
    }

    totalEntries += 1 + rawSubitems.length;
    if (totalEntries > DELIVERABLE_LIMITS.maxTotalEntries) {
      return {
        ok: false,
        error: `Łączna liczba pozycji elementów do odbioru i podkategorii nie może przekraczać ${DELIVERABLE_LIMITS.maxTotalEntries}.`,
        field: 'deliverables',
      };
    }

    let trancheId: string | undefined;
    if (obj.trancheId !== undefined && obj.trancheId !== null && obj.trancheId !== '') {
      if (typeof obj.trancheId !== 'string' || !obj.trancheId.trim()) {
        return {
          ok: false,
          error: `Identyfikator transzy elementu "${name}" musi być niepustym tekstem.`,
          field: 'deliverables',
        };
      }
      const trimmedTrancheId = obj.trancheId.trim();
      if (trimmedTrancheId.length > DELIVERABLE_LIMITS.idMax) {
        return {
          ok: false,
          error: `Identyfikator transzy elementu "${name}" nie może przekraczać ${DELIVERABLE_LIMITS.idMax} znaków.`,
          field: 'deliverables',
        };
      }
      if (validTrancheSet && !validTrancheSet.has(trimmedTrancheId)) {
        return {
          ok: false,
          error: `Element "${name}" odwołuje się do nieistniejącej transzy płatności tego projektu.`,
          field: 'deliverables',
        };
      }
      trancheId = trimmedTrancheId;
    }

    let explicitBaseCopies: number | undefined;
    if (obj.baseCopies !== undefined && obj.baseCopies !== null && obj.baseCopies !== '') {
      if (
        typeof obj.baseCopies !== 'number' ||
        !Number.isInteger(obj.baseCopies) ||
        obj.baseCopies < DELIVERABLE_LIMITS.copiesMin ||
        obj.baseCopies > DELIVERABLE_LIMITS.copiesMax
      ) {
        return {
          ok: false,
          error: `Sugerowana liczba egzemplarzy (baseCopies) elementu "${name}" musi być liczbą całkowitą z zakresu ${DELIVERABLE_LIMITS.copiesMin}–${DELIVERABLE_LIMITS.copiesMax}.`,
          field: 'deliverables',
        };
      }
      explicitBaseCopies = obj.baseCopies;
    }

    const prevItem = prevById.get(id);

    if (rawSubitems.length > 0) {
      const normalizedSubitems: ProjectDeliverableSubitem[] = [];

      for (let sIdx = 0; sIdx < rawSubitems.length; sIdx += 1) {
        const subRaw = rawSubitems[sIdx];
        if (!subRaw || typeof subRaw !== 'object' || Array.isArray(subRaw) || hasOwnForbiddenKey(subRaw)) {
          return {
            ok: false,
            error: `Nieprawidłowy format podkategorii nr ${sIdx + 1} w elemencie "${name}" (subitems).`,
            field: 'deliverables',
          };
        }
        const subObj = subRaw as Record<string, unknown>;
        const unknownSubKey = findUnknownObjectKey(subObj, ALLOWED_PROJECT_SUBITEM_KEYS);
        if (unknownSubKey) {
          return {
            ok: false,
            error: `Nieznane pole "${unknownSubKey}" w podkategorii elementu "${name}" (subitems).`,
            field: 'deliverables',
          };
        }

        if (typeof subObj.name !== 'string' || !subObj.name.trim()) {
          return {
            ok: false,
            error: `Nazwa podkategorii nr ${sIdx + 1} w elemencie "${name}" nie może być pusta.`,
            field: 'deliverables',
          };
        }
        const subName = subObj.name.trim();
        if (subName.length > DELIVERABLE_LIMITS.nameMax) {
          return {
            ok: false,
            error: `Nazwa podkategorii nie może przekraczać ${DELIVERABLE_LIMITS.nameMax} znaków.`,
            field: 'deliverables',
          };
        }

        let subCopies: number = DELIVERABLE_LIMITS.defaultCopies;
        if (subObj.copies !== undefined && subObj.copies !== null && subObj.copies !== '') {
          if (
            typeof subObj.copies !== 'number' ||
            !Number.isInteger(subObj.copies) ||
            subObj.copies < DELIVERABLE_LIMITS.copiesMin ||
            subObj.copies > DELIVERABLE_LIMITS.copiesMax
          ) {
            return {
              ok: false,
              error: `Liczba egzemplarzy podkategorii "${subName}" musi być liczbą całkowitą z zakresu ${DELIVERABLE_LIMITS.copiesMin}–${DELIVERABLE_LIMITS.copiesMax}.`,
              field: 'deliverables',
            };
          }
          subCopies = subObj.copies;
        }

        let subUnit: string = DELIVERABLE_LIMITS.defaultUnit;
        if (subObj.unit !== undefined && subObj.unit !== null && subObj.unit !== '') {
          if (typeof subObj.unit !== 'string') {
            return {
              ok: false,
              error: `Jednostka podkategorii "${subName}" musi być tekstem.`,
              field: 'deliverables',
            };
          }
          const trimmedSubUnit = subObj.unit.trim();
          if (trimmedSubUnit.length > DELIVERABLE_LIMITS.unitMax) {
            return {
              ok: false,
              error: `Jednostka podkategorii nie może przekraczać ${DELIVERABLE_LIMITS.unitMax} znaków.`,
              field: 'deliverables',
            };
          }
          if (trimmedSubUnit) subUnit = trimmedSubUnit;
        }

        let subNotes: string | undefined;
        if (subObj.notes !== undefined && subObj.notes !== null && subObj.notes !== '') {
          if (typeof subObj.notes !== 'string') {
            return {
              ok: false,
              error: `Notatka podkategorii "${subName}" musi być tekstem.`,
              field: 'deliverables',
            };
          }
          const trimmedSubNotes = subObj.notes.trim();
          if (trimmedSubNotes.length > DELIVERABLE_LIMITS.notesMax) {
            return {
              ok: false,
              error: `Notatka podkategorii nie może przekraczać ${DELIVERABLE_LIMITS.notesMax} znaków.`,
              field: 'deliverables',
            };
          }
          if (trimmedSubNotes) subNotes = trimmedSubNotes;
        }

        let subId: string;
        if (subObj.id !== undefined && subObj.id !== null && subObj.id !== '') {
          if (typeof subObj.id !== 'string') {
            return {
              ok: false,
              error: `Pole id podkategorii "${subName}" musi być tekstem.`,
              field: 'deliverables',
            };
          }
          const trimmedSubId = subObj.id.trim().slice(0, DELIVERABLE_LIMITS.idMax);
          if (!trimmedSubId) {
            subId = allocateUniqueId(seenIds, 'dsub');
          } else {
            if (seenIds.has(trimmedSubId)) {
              return {
                ok: false,
                error: `Zduplikowany identyfikator pozycji do odbioru "${trimmedSubId}" (deliverables).`,
                field: 'deliverables',
              };
            }
            seenIds.add(trimmedSubId);
            subId = trimmedSubId;
          }
        } else {
          subId = allocateUniqueId(seenIds, 'dsub');
        }

        const prevSub =
          prevItem?.subitems?.find((s) => s.id === subId) || prevSubById.get(subId);
        const progressRes = validateCommonLeafProgress({
          obj: subObj,
          name: subName,
          copies: subCopies,
          prev: prevSub,
          actorName,
          nowIso,
          itemNoun: 'podkategorii',
        });
        if (!progressRes.ok) {
          return progressRes;
        }

        normalizedSubitems.push({
          id: subId,
          name: subName,
          copies: subCopies,
          unit: subUnit,
          doneCopies: progressRes.doneCopies,
          isDone: progressRes.isDone,
          ...(progressRes.doneAt ? { doneAt: progressRes.doneAt } : {}),
          ...(progressRes.doneBy ? { doneBy: progressRes.doneBy } : {}),
          ...(subNotes ? { notes: subNotes } : {}),
        });
      }

      // Wartości copies/doneCopies/isDone elementu z podkategoriami są pochodne — ignorujemy wartości klienta
      const derivedCopies = normalizedSubitems.reduce((sum, s) => sum + s.copies, 0);
      const derivedDoneCopies = normalizedSubitems.reduce((sum, s) => sum + (s.doneCopies ?? 0), 0);
      const derivedIsDone = normalizedSubitems.every((s) => s.isDone);

      let parentDoneAt: string | undefined;
      let parentDoneBy: string | undefined;
      if (derivedIsDone) {
        if (prevItem && prevItem.isDone) {
          parentDoneAt = prevItem.doneAt || nowIso;
          parentDoneBy = prevItem.doneBy || actorName;
        } else {
          parentDoneAt = nowIso;
          parentDoneBy = actorName;
        }
      }

      let resolvedBaseCopies: number | undefined = explicitBaseCopies;
      if (
        resolvedBaseCopies === undefined &&
        obj.baseCopies === undefined &&
        prevItem &&
        (!prevItem.subitems || prevItem.subitems.length === 0) &&
        typeof prevItem.copies === 'number' &&
        prevItem.copies >= DELIVERABLE_LIMITS.copiesMin
      ) {
        resolvedBaseCopies = clampDeliverableCopies(prevItem.copies);
      }

      normalized.push({
        id,
        name,
        copies: derivedCopies,
        ...(resolvedBaseCopies !== undefined ? { baseCopies: resolvedBaseCopies } : {}),
        unit,
        doneCopies: derivedDoneCopies,
        isDone: derivedIsDone,
        ...(parentDoneAt ? { doneAt: parentDoneAt } : {}),
        ...(parentDoneBy ? { doneBy: parentDoneBy } : {}),
        ...(notes ? { notes } : {}),
        ...(trancheId ? { trancheId } : {}),
        subitems: normalizedSubitems,
      });
      continue;
    }

    let copies: number = DELIVERABLE_LIMITS.defaultCopies;
    if (obj.copies !== undefined && obj.copies !== null && obj.copies !== '') {
      if (
        typeof obj.copies !== 'number' ||
        !Number.isInteger(obj.copies) ||
        obj.copies < DELIVERABLE_LIMITS.copiesMin ||
        obj.copies > DELIVERABLE_LIMITS.copiesMax
      ) {
        return {
          ok: false,
          error: `Liczba egzemplarzy musi być liczbą całkowitą z zakresu ${DELIVERABLE_LIMITS.copiesMin}–${DELIVERABLE_LIMITS.copiesMax}.`,
          field: 'deliverables',
        };
      }
      copies = obj.copies;
    }

    const progressRes = validateCommonLeafProgress({
      obj,
      name,
      copies,
      prev: prevItem && (!prevItem.subitems || prevItem.subitems.length === 0) ? prevItem : undefined,
      actorName,
      nowIso,
      itemNoun: 'elementu',
    });
    if (!progressRes.ok) {
      return progressRes;
    }

    normalized.push({
      id,
      name,
      copies,
      unit,
      doneCopies: progressRes.doneCopies,
      isDone: progressRes.isDone,
      ...(progressRes.doneAt ? { doneAt: progressRes.doneAt } : {}),
      ...(progressRes.doneBy ? { doneBy: progressRes.doneBy } : {}),
      ...(notes ? { notes } : {}),
      ...(trancheId ? { trancheId } : {}),
    });
  }

  return { ok: true, deliverables: normalized };
}

export function validateTemplateDeliverables(
  raw: unknown
):
  | { ok: true; deliverables: TemplateDeliverableBlueprint[] }
  | { ok: false; error: string; field: 'deliverables' } {
  if (raw === null || raw === undefined) {
    return { ok: true, deliverables: [] };
  }
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      error: 'Lista domyślnych elementów do odbioru szablonu musi być tablicą.',
      field: 'deliverables',
    };
  }
  if (raw.length > DELIVERABLE_LIMITS.maxItems) {
    return {
      ok: false,
      error: `Szablon może zawierać maksymalnie ${DELIVERABLE_LIMITS.maxItems} elementów do odbioru.`,
      field: 'deliverables',
    };
  }

  const seenIds = new Set<string>();
  const normalized: TemplateDeliverableBlueprint[] = [];
  let totalEntries = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item) || hasOwnForbiddenKey(item)) {
      return {
        ok: false,
        error: `Nieprawidłowy format elementu do odbioru nr ${i + 1} w szablonie.`,
        field: 'deliverables',
      };
    }
    const obj = item as Record<string, unknown>;
    const unknownKey = findUnknownObjectKey(obj, ALLOWED_TEMPLATE_DELIVERABLE_KEYS);
    if (unknownKey) {
      return {
        ok: false,
        error: `Nieznane pole "${unknownKey}" w elemencie do odbioru nr ${i + 1} szablonu (deliverables).`,
        field: 'deliverables',
      };
    }

    if (typeof obj.name !== 'string' || !obj.name.trim()) {
      return {
        ok: false,
        error: `Nazwa elementu do odbioru nr ${i + 1} w szablonie jest wymagana.`,
        field: 'deliverables',
      };
    }
    const name = obj.name.trim();
    if (name.length > DELIVERABLE_LIMITS.nameMax) {
      return {
        ok: false,
        error: `Nazwa elementu do odbioru w szablonie nie może przekraczać ${DELIVERABLE_LIMITS.nameMax} znaków.`,
        field: 'deliverables',
      };
    }

    let unit: string = DELIVERABLE_LIMITS.defaultUnit;
    if (obj.unit !== undefined && obj.unit !== null && obj.unit !== '') {
      if (typeof obj.unit !== 'string') {
        return {
          ok: false,
          error: 'Jednostka elementu do odbioru w szablonie musi być tekstem.',
          field: 'deliverables',
        };
      }
      const trimmedUnit = obj.unit.trim();
      if (trimmedUnit.length > DELIVERABLE_LIMITS.unitMax) {
        return {
          ok: false,
          error: `Jednostka elementu do odbioru w szablonie nie może przekraczać ${DELIVERABLE_LIMITS.unitMax} znaków.`,
          field: 'deliverables',
        };
      }
      if (trimmedUnit) unit = trimmedUnit;
    }

    let notes: string | undefined;
    if (obj.notes !== undefined && obj.notes !== null && obj.notes !== '') {
      if (typeof obj.notes !== 'string') {
        return {
          ok: false,
          error: 'Notatka elementu do odbioru w szablonie musi być tekstem.',
          field: 'deliverables',
        };
      }
      const trimmedNotes = obj.notes.trim();
      if (trimmedNotes.length > DELIVERABLE_LIMITS.notesMax) {
        return {
          ok: false,
          error: `Notatka elementu do odbioru w szablonie nie może przekraczać ${DELIVERABLE_LIMITS.notesMax} znaków.`,
          field: 'deliverables',
        };
      }
      if (trimmedNotes) notes = trimmedNotes;
    }

    let id: string;
    if (obj.id !== undefined && obj.id !== null && obj.id !== '') {
      if (typeof obj.id !== 'string') {
        return {
          ok: false,
          error: 'Identyfikator elementu do odbioru w szablonie musi być tekstem.',
          field: 'deliverables',
        };
      }
      const trimmedId = obj.id.trim().slice(0, DELIVERABLE_LIMITS.idMax);
      id = trimmedId || `tdel-${i + 1}`;
    } else {
      id = `tdel-${i + 1}`;
    }
    if (seenIds.has(id)) {
      return {
        ok: false,
        error: `Zduplikowany identyfikator elementu do odbioru w szablonie: "${id}".`,
        field: 'deliverables',
      };
    }
    seenIds.add(id);

    if (obj.subitems !== undefined && obj.subitems !== null && !Array.isArray(obj.subitems)) {
      return {
        ok: false,
        error: `Podkategorie elementu "${name}" w szablonie muszą być tablicą (deliverables).`,
        field: 'deliverables',
      };
    }

    const rawSubitems = Array.isArray(obj.subitems) ? obj.subitems : [];
    if (rawSubitems.length > DELIVERABLE_LIMITS.maxSubitemsPerItem) {
      return {
        ok: false,
        error: `Element "${name}" w szablonie może zawierać maksymalnie ${DELIVERABLE_LIMITS.maxSubitemsPerItem} podkategorii.`,
        field: 'deliverables',
      };
    }

    totalEntries += 1 + rawSubitems.length;
    if (totalEntries > DELIVERABLE_LIMITS.maxTotalEntries) {
      return {
        ok: false,
        error: `Łączna liczba pozycji elementów do odbioru i podkategorii w szablonie nie może przekraczać ${DELIVERABLE_LIMITS.maxTotalEntries}.`,
        field: 'deliverables',
      };
    }

    if (rawSubitems.length > 0) {
      const normalizedSubitems: TemplateDeliverableSubitemBlueprint[] = [];
      for (let sIdx = 0; sIdx < rawSubitems.length; sIdx += 1) {
        const subRaw = rawSubitems[sIdx];
        if (!subRaw || typeof subRaw !== 'object' || Array.isArray(subRaw) || hasOwnForbiddenKey(subRaw)) {
          return {
            ok: false,
            error: `Nieprawidłowy format podkategorii nr ${sIdx + 1} w elemencie "${name}" szablonu.`,
            field: 'deliverables',
          };
        }
        const subObj = subRaw as Record<string, unknown>;
        const unknownSubKey = findUnknownObjectKey(subObj, ALLOWED_TEMPLATE_SUBITEM_KEYS);
        if (unknownSubKey) {
          return {
            ok: false,
            error: `Nieznane pole "${unknownSubKey}" w podkategorii elementu "${name}" szablonu.`,
            field: 'deliverables',
          };
        }

        if (typeof subObj.name !== 'string' || !subObj.name.trim()) {
          return {
            ok: false,
            error: `Nazwa podkategorii nr ${sIdx + 1} w elemencie "${name}" szablonu jest wymagana.`,
            field: 'deliverables',
          };
        }
        const subName = subObj.name.trim();
        if (subName.length > DELIVERABLE_LIMITS.nameMax) {
          return {
            ok: false,
            error: `Nazwa podkategorii w szablonie nie może przekraczać ${DELIVERABLE_LIMITS.nameMax} znaków.`,
            field: 'deliverables',
          };
        }

        let subCopies: number = DELIVERABLE_LIMITS.defaultCopies;
        if (subObj.copies !== undefined && subObj.copies !== null && subObj.copies !== '') {
          if (
            typeof subObj.copies !== 'number' ||
            !Number.isInteger(subObj.copies) ||
            subObj.copies < DELIVERABLE_LIMITS.copiesMin ||
            subObj.copies > DELIVERABLE_LIMITS.copiesMax
          ) {
            return {
              ok: false,
              error: `Liczba egzemplarzy podkategorii w szablonie musi być liczbą całkowitą z zakresu ${DELIVERABLE_LIMITS.copiesMin}–${DELIVERABLE_LIMITS.copiesMax}.`,
              field: 'deliverables',
            };
          }
          subCopies = subObj.copies;
        }

        let subUnit: string = DELIVERABLE_LIMITS.defaultUnit;
        if (subObj.unit !== undefined && subObj.unit !== null && subObj.unit !== '') {
          if (typeof subObj.unit !== 'string') {
            return {
              ok: false,
              error: 'Jednostka podkategorii w szablonie musi być tekstem.',
              field: 'deliverables',
            };
          }
          const trimmedSubUnit = subObj.unit.trim();
          if (trimmedSubUnit.length > DELIVERABLE_LIMITS.unitMax) {
            return {
              ok: false,
              error: `Jednostka podkategorii w szablonie nie może przekraczać ${DELIVERABLE_LIMITS.unitMax} znaków.`,
              field: 'deliverables',
            };
          }
          if (trimmedSubUnit) subUnit = trimmedSubUnit;
        }

        let subNotes: string | undefined;
        if (subObj.notes !== undefined && subObj.notes !== null && subObj.notes !== '') {
          if (typeof subObj.notes !== 'string') {
            return {
              ok: false,
              error: 'Notatka podkategorii w szablonie musi być tekstem.',
              field: 'deliverables',
            };
          }
          const trimmedSubNotes = subObj.notes.trim();
          if (trimmedSubNotes.length > DELIVERABLE_LIMITS.notesMax) {
            return {
              ok: false,
              error: `Notatka podkategorii w szablonie nie może przekraczać ${DELIVERABLE_LIMITS.notesMax} znaków.`,
              field: 'deliverables',
            };
          }
          if (trimmedSubNotes) subNotes = trimmedSubNotes;
        }

        let subId: string;
        if (subObj.id !== undefined && subObj.id !== null && subObj.id !== '') {
          if (typeof subObj.id !== 'string') {
            return {
              ok: false,
              error: 'Identyfikator podkategorii w szablonie musi być tekstem.',
              field: 'deliverables',
            };
          }
          const trimmedSubId = subObj.id.trim().slice(0, DELIVERABLE_LIMITS.idMax);
          subId = trimmedSubId || `${id}-sub-${sIdx + 1}`;
        } else {
          subId = `${id}-sub-${sIdx + 1}`;
        }
        if (seenIds.has(subId)) {
          return {
            ok: false,
            error: `Zduplikowany identyfikator elementu do odbioru w szablonie: "${subId}".`,
            field: 'deliverables',
          };
        }
        seenIds.add(subId);

        normalizedSubitems.push({
          id: subId,
          name: subName,
          copies: subCopies,
          unit: subUnit,
          ...(subNotes ? { notes: subNotes } : {}),
        });
      }

      const derivedCopies = normalizedSubitems.reduce((sum, s) => sum + s.copies, 0);
      normalized.push({
        id,
        name,
        copies: derivedCopies,
        unit,
        ...(notes ? { notes } : {}),
        subitems: normalizedSubitems,
      });
      continue;
    }

    let copies: number = DELIVERABLE_LIMITS.defaultCopies;
    if (obj.copies !== undefined && obj.copies !== null && obj.copies !== '') {
      if (
        typeof obj.copies !== 'number' ||
        !Number.isInteger(obj.copies) ||
        obj.copies < DELIVERABLE_LIMITS.copiesMin ||
        obj.copies > DELIVERABLE_LIMITS.copiesMax
      ) {
        return {
          ok: false,
          error: `Liczba egzemplarzy w szablonie musi być liczbą całkowitą z zakresu ${DELIVERABLE_LIMITS.copiesMin}–${DELIVERABLE_LIMITS.copiesMax}.`,
          field: 'deliverables',
        };
      }
      copies = obj.copies;
    }

    normalized.push({
      id,
      name,
      copies,
      unit,
      ...(notes ? { notes } : {}),
    });
  }

  return { ok: true, deliverables: normalized };
}

export function copyTemplateDeliverablesToProject(
  blueprints?: readonly TemplateDeliverableBlueprint[] | null
): ProjectDeliverable[] {
  if (!Array.isArray(blueprints) || blueprints.length === 0) return [];
  const seenIds = new Set<string>();
  const copied: ProjectDeliverable[] = [];
  let totalEntries = 0;

  for (const bp of blueprints.slice(0, DELIVERABLE_LIMITS.maxItems)) {
    if (!bp) continue;
    const rawSubitems: readonly TemplateDeliverableSubitemBlueprint[] = Array.isArray(bp.subitems)
      ? bp.subitems.slice(0, DELIVERABLE_LIMITS.maxSubitemsPerItem)
      : [];
    const remainingSlots = DELIVERABLE_LIMITS.maxTotalEntries - totalEntries;
    if (remainingSlots <= 0) break;

    if (rawSubitems.length > 0 && remainingSlots > 1) {
      const allowedSubCount = Math.min(rawSubitems.length, remainingSlots - 1);
      const copiedSubitems: ProjectDeliverableSubitem[] = rawSubitems
        .slice(0, allowedSubCount)
        .map((sub) => ({
          id: allocateUniqueId(seenIds, 'dsub'),
          name: sub.name,
          copies:
            typeof sub.copies === 'number' && Number.isInteger(sub.copies)
              ? Math.min(DELIVERABLE_LIMITS.copiesMax, Math.max(DELIVERABLE_LIMITS.copiesMin, sub.copies))
              : DELIVERABLE_LIMITS.defaultCopies,
          unit: (typeof sub.unit === 'string' && sub.unit.trim()) || DELIVERABLE_LIMITS.defaultUnit,
          doneCopies: 0,
          isDone: false,
          ...(sub.notes ? { notes: sub.notes } : {}),
        }));
      totalEntries += 1 + copiedSubitems.length;

      const derivedCopies = copiedSubitems.reduce((sum, s) => sum + s.copies, 0);
      copied.push({
        id: allocateUniqueId(seenIds, 'del'),
        name: bp.name,
        copies: derivedCopies,
        unit: (typeof bp.unit === 'string' && bp.unit.trim()) || DELIVERABLE_LIMITS.defaultUnit,
        doneCopies: 0,
        isDone: false,
        ...(bp.notes ? { notes: bp.notes } : {}),
        subitems: copiedSubitems,
      });
      continue;
    }

    totalEntries += 1;
    copied.push({
      id: allocateUniqueId(seenIds, 'del'),
      name: bp.name,
      copies:
        typeof bp.copies === 'number' && Number.isInteger(bp.copies)
          ? Math.min(DELIVERABLE_LIMITS.copiesMax, Math.max(DELIVERABLE_LIMITS.copiesMin, bp.copies))
          : DELIVERABLE_LIMITS.defaultCopies,
      unit: (typeof bp.unit === 'string' && bp.unit.trim()) || DELIVERABLE_LIMITS.defaultUnit,
      doneCopies: 0,
      isDone: false,
      ...(bp.notes ? { notes: bp.notes } : {}),
    });
  }

  return copied;
}

export type QuickDeliverableUpdateResult =
  | {
      ok: true;
      deliverables: ProjectDeliverable[];
      targetName: string;
      prevCopies: number;
      prevDoneCopies: number;
      nextCopies: number;
      nextDoneCopies: number;
    }
  | {
      ok: false;
      status: number;
      error: string;
      field?: string;
    };

export function applyQuickDeliverableProgress(params: {
  existingDeliverables?: readonly ProjectDeliverable[] | null;
  deliverableId: string;
  subitemId?: string;
  doneCopies: number;
  actorName: string;
  nowIso: string;
}): QuickDeliverableUpdateResult {
  const { existingDeliverables, deliverableId, subitemId, doneCopies, actorName, nowIso } = params;
  const normalized = normalizeDeliverablesList(existingDeliverables);
  const idx = normalized.findIndex((d) => d.id === deliverableId);
  if (idx === -1) {
    return {
      ok: false,
      status: 404,
      error: `Element do odbioru o ID "${deliverableId}" nie został znaleziony w projekcie.`,
    };
  }

  const targetItem = normalized[idx];
  const hasSubitems = Boolean(targetItem.subitems && targetItem.subitems.length > 0);

  if (subitemId !== undefined) {
    if (!hasSubitems) {
      return {
        ok: false,
        status: 404,
        error: `Podkategoria o ID "${subitemId}" nie została znaleziona w elemencie "${targetItem.name}".`,
        field: 'subitemId',
      };
    }
    const subIdx = targetItem.subitems!.findIndex((s) => s.id === subitemId);
    if (subIdx === -1) {
      return {
        ok: false,
        status: 404,
        error: `Podkategoria o ID "${subitemId}" nie została znaleziona w elemencie "${targetItem.name}".`,
        field: 'subitemId',
      };
    }

    const targetSub = targetItem.subitems![subIdx];
    if (doneCopies > targetSub.copies) {
      return {
        ok: false,
        status: 400,
        error: `Pole doneCopies (${doneCopies}) nie może przekraczać liczby egzemplarzy (${targetSub.copies}).`,
        field: 'doneCopies',
      };
    }

    const nextSubIsDone = doneCopies === targetSub.copies && targetSub.copies > 0;
    const nextSub: ProjectDeliverableSubitem = {
      id: targetSub.id,
      name: targetSub.name,
      copies: targetSub.copies,
      unit: targetSub.unit,
      doneCopies,
      isDone: nextSubIsDone,
      ...(nextSubIsDone
        ? {
            doneAt: targetSub.isDone ? targetSub.doneAt || nowIso : nowIso,
            doneBy: targetSub.isDone ? targetSub.doneBy || actorName : actorName,
          }
        : {}),
      ...(targetSub.notes ? { notes: targetSub.notes } : {}),
    };

    const nextSubitems = targetItem.subitems!.map((s, i) => (i === subIdx ? nextSub : s));
    const derivedCopies = nextSubitems.reduce((sum, s) => sum + s.copies, 0);
    const derivedDoneCopies = nextSubitems.reduce((sum, s) => sum + (s.doneCopies ?? 0), 0);
    const derivedIsDone = nextSubitems.every((s) => s.isDone);

    const nextItem: ProjectDeliverable = {
      id: targetItem.id,
      name: targetItem.name,
      copies: derivedCopies,
      ...(targetItem.baseCopies !== undefined ? { baseCopies: targetItem.baseCopies } : {}),
      unit: targetItem.unit,
      doneCopies: derivedDoneCopies,
      isDone: derivedIsDone,
      ...(derivedIsDone
        ? {
            doneAt: targetItem.isDone ? targetItem.doneAt || nowIso : nowIso,
            doneBy: targetItem.isDone ? targetItem.doneBy || actorName : actorName,
          }
        : {}),
      ...(targetItem.notes ? { notes: targetItem.notes } : {}),
      ...(targetItem.trancheId ? { trancheId: targetItem.trancheId } : {}),
      subitems: nextSubitems,
    };

    const nextDeliverables = normalized.map((d, i) => (i === idx ? nextItem : d));
    return {
      ok: true,
      deliverables: nextDeliverables,
      targetName: `${targetItem.name} / ${targetSub.name}`,
      prevCopies: targetSub.copies,
      prevDoneCopies: targetSub.doneCopies ?? 0,
      nextCopies: targetSub.copies,
      nextDoneCopies: doneCopies,
    };
  }

  if (hasSubitems) {
    return {
      ok: false,
      status: 400,
      error: `Element "${targetItem.name}" posiada podkategorie — podaj subitemId, aby zaktualizować wykonanie.`,
      field: 'subitemId',
    };
  }

  if (doneCopies > targetItem.copies) {
    return {
      ok: false,
      status: 400,
      error: `Pole doneCopies (${doneCopies}) nie może przekraczać liczby egzemplarzy (${targetItem.copies}).`,
      field: 'doneCopies',
    };
  }

  const nextIsDone = doneCopies === targetItem.copies && targetItem.copies > 0;
  const nextItem: ProjectDeliverable = {
    id: targetItem.id,
    name: targetItem.name,
    copies: targetItem.copies,
    unit: targetItem.unit,
    doneCopies,
    isDone: nextIsDone,
    ...(nextIsDone
      ? {
          doneAt: targetItem.isDone ? targetItem.doneAt || nowIso : nowIso,
          doneBy: targetItem.isDone ? targetItem.doneBy || actorName : actorName,
        }
      : {}),
    ...(targetItem.notes ? { notes: targetItem.notes } : {}),
    ...(targetItem.trancheId ? { trancheId: targetItem.trancheId } : {}),
  };

  const nextDeliverables = normalized.map((d, i) => (i === idx ? nextItem : d));
  return {
    ok: true,
    deliverables: nextDeliverables,
    targetName: targetItem.name,
    prevCopies: targetItem.copies,
    prevDoneCopies: targetItem.doneCopies ?? 0,
    nextCopies: targetItem.copies,
    nextDoneCopies: doneCopies,
  };
}
