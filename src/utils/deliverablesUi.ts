import type {
  ProjectDeliverable,
  ProjectDeliverableSubitem,
  TemplateDeliverableBlueprint,
  TemplateDeliverableSubitemBlueprint,
} from '../types/index.js';
import {
  DELIVERABLE_LIMITS,
  normalizeDeliverable,
  normalizeDeliverablesList,
  suggestSubitemCopies,
} from './deliverables.js';

export type DeliverableCompletionStatus = 'none' | 'partial' | 'done';

export interface DeliverableDraftValidationSuccess {
  ok: true;
  name: string;
  copies: number;
  unit: string;
  notes?: string;
}

export interface DeliverableDraftValidationError {
  ok: false;
  field: 'name' | 'copies' | 'unit' | 'notes' | 'limit';
  error: string;
}

export type DeliverableDraftValidationResult =
  | DeliverableDraftValidationSuccess
  | DeliverableDraftValidationError;

export function createClientDeliverableId(prefix: 'del' | 'dsub' | 'tdel' = 'del'): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function formatDeliverableProgressText(
  doneCopies: number,
  copies: number,
  unit: string
): string {
  const safeCopies = Math.max(0, Math.round(copies || 0));
  const safeDone = Math.min(safeCopies, Math.max(0, Math.round(doneCopies || 0)));
  const cleanUnit = (unit || '').trim() || DELIVERABLE_LIMITS.defaultUnit;
  return `Wykonano ${safeDone} z ${safeCopies} ${cleanUnit}`;
}

export function getDeliverableCompletionStatus(
  doneCopies: number,
  copies: number
): DeliverableCompletionStatus {
  if (copies <= 0 || doneCopies <= 0) return 'none';
  if (doneCopies >= copies) return 'done';
  return 'partial';
}

export function computeDeliverablePercent(doneCopies: number, copies: number): number {
  if (copies <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((doneCopies / copies) * 100)));
}

export function countTotalDeliverableEntries(
  deliverables?: readonly ProjectDeliverable[] | null
): number {
  if (!Array.isArray(deliverables)) return 0;
  return deliverables.reduce(
    (sum, item) => sum + 1 + (Array.isArray(item?.subitems) ? item.subitems.length : 0),
    0
  );
}

export function countTotalTemplateDeliverableEntries(
  deliverables?: readonly TemplateDeliverableBlueprint[] | null
): number {
  if (!Array.isArray(deliverables)) return 0;
  return deliverables.reduce(
    (sum, item) => sum + 1 + (Array.isArray(item?.subitems) ? item.subitems.length : 0),
    0
  );
}

function validateCommonDraftFields(params: {
  name: string;
  copies: unknown;
  unit: string;
  notes?: string;
  emptyNameError: string;
  nameTooLongError: string;
}): DeliverableDraftValidationResult {
  const trimmedName = (params.name || '').trim();
  if (!trimmedName) {
    return { ok: false, field: 'name', error: params.emptyNameError };
  }
  if (trimmedName.length > DELIVERABLE_LIMITS.nameMax) {
    return { ok: false, field: 'name', error: params.nameTooLongError };
  }

  const copiesNum = typeof params.copies === 'number' ? params.copies : Number(params.copies);
  if (
    !Number.isInteger(copiesNum) ||
    copiesNum < DELIVERABLE_LIMITS.copiesMin ||
    copiesNum > DELIVERABLE_LIMITS.copiesMax
  ) {
    return {
      ok: false,
      field: 'copies',
      error: `Liczba egzemplarzy musi być liczbą całkowitą z zakresu ${DELIVERABLE_LIMITS.copiesMin}–${DELIVERABLE_LIMITS.copiesMax}.`,
    };
  }

  const trimmedUnit = (params.unit || '').trim() || DELIVERABLE_LIMITS.defaultUnit;
  if (trimmedUnit.length > DELIVERABLE_LIMITS.unitMax) {
    return {
      ok: false,
      field: 'unit',
      error: `Jednostka nie może przekraczać ${DELIVERABLE_LIMITS.unitMax} znaków.`,
    };
  }

  const trimmedNotes = (params.notes || '').trim();
  if (trimmedNotes.length > DELIVERABLE_LIMITS.notesMax) {
    return {
      ok: false,
      field: 'notes',
      error: `Notatka nie może przekraczać ${DELIVERABLE_LIMITS.notesMax} znaków.`,
    };
  }

  return {
    ok: true,
    name: trimmedName,
    copies: copiesNum,
    unit: trimmedUnit,
    ...(trimmedNotes ? { notes: trimmedNotes } : {}),
  };
}

export function validateNewDeliverableDraft(input: {
  name: string;
  copies: unknown;
  unit: string;
  notes?: string;
  currentItemsCount: number;
  currentTotalEntries: number;
}): DeliverableDraftValidationResult {
  if (input.currentItemsCount >= DELIVERABLE_LIMITS.maxItems) {
    return {
      ok: false,
      field: 'limit',
      error: `Maksymalnie ${DELIVERABLE_LIMITS.maxItems} elementów do odbioru.`,
    };
  }
  if (input.currentTotalEntries + 1 > DELIVERABLE_LIMITS.maxTotalEntries) {
    return {
      ok: false,
      field: 'limit',
      error: `Łączna liczba pozycji elementów i podkategorii nie może przekraczać ${DELIVERABLE_LIMITS.maxTotalEntries}.`,
    };
  }
  return validateCommonDraftFields({
    name: input.name,
    copies: input.copies,
    unit: input.unit,
    notes: input.notes,
    emptyNameError: 'Podaj nazwę elementu do odbioru.',
    nameTooLongError: `Nazwa elementu nie może przekraczać ${DELIVERABLE_LIMITS.nameMax} znaków.`,
  });
}

export function validateNewSubitemDraft(input: {
  name: string;
  copies: unknown;
  unit: string;
  notes?: string;
  currentSubitemsCount: number;
  currentTotalEntries: number;
}): DeliverableDraftValidationResult {
  if (input.currentSubitemsCount >= DELIVERABLE_LIMITS.maxSubitemsPerItem) {
    return {
      ok: false,
      field: 'limit',
      error: `Element może zawierać maksymalnie ${DELIVERABLE_LIMITS.maxSubitemsPerItem} podkategorii.`,
    };
  }
  if (input.currentTotalEntries + 1 > DELIVERABLE_LIMITS.maxTotalEntries) {
    return {
      ok: false,
      field: 'limit',
      error: `Łączna liczba pozycji elementów i podkategorii nie może przekraczać ${DELIVERABLE_LIMITS.maxTotalEntries}.`,
    };
  }
  return validateCommonDraftFields({
    name: input.name,
    copies: input.copies,
    unit: input.unit,
    notes: input.notes,
    emptyNameError: 'Podaj nazwę podkategorii.',
    nameTooLongError: `Nazwa podkategorii nie może przekraczać ${DELIVERABLE_LIMITS.nameMax} znaków.`,
  });
}

export function validateDeliverableNumericDoneCopies(
  rawValue: string,
  maxCopies: number
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { ok: false, error: `Podaj liczbę całkowitą z zakresu 0–${maxCopies}.` };
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 0 || num > maxCopies) {
    return { ok: false, error: `Wartość musi być liczbą całkowitą z zakresu 0–${maxCopies}.` };
  }
  return { ok: true, value: num };
}

export function addDeliverableItem(
  list: readonly ProjectDeliverable[],
  draft: { name: string; copies: number; unit: string; notes?: string }
): ProjectDeliverable[] {
  const created: ProjectDeliverable = {
    id: createClientDeliverableId('del'),
    name: draft.name,
    copies: draft.copies,
    unit: draft.unit,
    doneCopies: 0,
    isDone: false,
    ...(draft.notes ? { notes: draft.notes } : {}),
  };
  return [...normalizeDeliverablesList(list), created];
}

export function removeDeliverableItem(
  list: readonly ProjectDeliverable[],
  itemId: string
): ProjectDeliverable[] {
  return normalizeDeliverablesList(list).filter((item) => item.id !== itemId);
}

export function moveDeliverableItem(
  list: readonly ProjectDeliverable[],
  index: number,
  delta: -1 | 1
): ProjectDeliverable[] {
  const normalized = normalizeDeliverablesList(list);
  const target = index + delta;
  if (target < 0 || target >= normalized.length) return normalized;
  const next = [...normalized];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved);
  return next;
}

export function updateDeliverableItemFields(
  list: readonly ProjectDeliverable[],
  itemId: string,
  patch: Partial<Pick<ProjectDeliverable, 'name' | 'copies' | 'unit' | 'notes' | 'baseCopies' | 'trancheId'>>
): ProjectDeliverable[] {
  return normalizeDeliverablesList(list).map((item) => {
    if (item.id !== itemId) return item;
    const hasSubitems = Boolean(item.subitems && item.subitems.length > 0);
    const nextName = patch.name !== undefined ? patch.name : item.name;
    const nextUnit = patch.unit !== undefined ? patch.unit : item.unit;
    const nextNotes = patch.notes !== undefined ? patch.notes : item.notes;
    const nextTrancheId =
      'trancheId' in patch
        ? typeof patch.trancheId === 'string' && patch.trancheId.trim()
          ? patch.trancheId.trim()
          : undefined
        : item.trancheId;
    if (hasSubitems) {
      const nextBaseCopies =
        'baseCopies' in patch
          ? typeof patch.baseCopies === 'number' &&
            Number.isInteger(patch.baseCopies) &&
            patch.baseCopies >= DELIVERABLE_LIMITS.copiesMin
            ? Math.min(DELIVERABLE_LIMITS.copiesMax, patch.baseCopies)
            : undefined
          : item.baseCopies;
      return normalizeDeliverable({
        ...item,
        name: nextName,
        unit: nextUnit,
        baseCopies: nextBaseCopies,
        ...(nextNotes ? { notes: nextNotes } : { notes: undefined }),
        ...(nextTrancheId ? { trancheId: nextTrancheId } : { trancheId: undefined }),
      });
    }
    const nextCopies =
      patch.copies !== undefined
        ? Math.min(
            DELIVERABLE_LIMITS.copiesMax,
            Math.max(DELIVERABLE_LIMITS.copiesMin, Math.round(patch.copies))
          )
        : item.copies;
    const clampedDone = Math.min(nextCopies, Math.max(0, item.doneCopies ?? (item.isDone ? item.copies : 0)));
    const nextIsDone = clampedDone === nextCopies && nextCopies > 0;
    return {
      ...item,
      name: nextName,
      copies: nextCopies,
      unit: nextUnit,
      doneCopies: clampedDone,
      isDone: nextIsDone,
      ...(nextIsDone ? { doneAt: item.doneAt, doneBy: item.doneBy } : { doneAt: undefined, doneBy: undefined }),
      ...(nextNotes ? { notes: nextNotes } : { notes: undefined }),
      ...(nextTrancheId ? { trancheId: nextTrancheId } : { trancheId: undefined }),
    };
  });
}

export function buildNextSubitemDraft(item: ProjectDeliverable): {
  name: string;
  copies: number;
  unit: string;
} {
  const existingSubs = Array.isArray(item.subitems) ? item.subitems : [];
  const nextIndex = existingSubs.length + 1;
  const suggestedCopies = suggestSubitemCopies(
    existingSubs.length === 0 ? { ...item, baseCopies: item.baseCopies ?? item.copies } : item
  );
  return {
    name: `Podkategoria ${nextIndex}`,
    copies: suggestedCopies,
    unit: (item.unit || '').trim() || DELIVERABLE_LIMITS.defaultUnit,
  };
}

export function addDeliverableSubitem(
  list: readonly ProjectDeliverable[],
  parentId: string,
  draft: { name: string; copies: number; unit: string; notes?: string }
): ProjectDeliverable[] {
  return normalizeDeliverablesList(list).map((item) => {
    if (item.id !== parentId) return item;
    const existingSubs = Array.isArray(item.subitems) ? item.subitems : [];
    const capturedBaseCopies =
      existingSubs.length === 0 ? item.baseCopies ?? item.copies : item.baseCopies;
    const newSub: ProjectDeliverableSubitem = {
      id: createClientDeliverableId('dsub'),
      name: draft.name,
      copies: draft.copies,
      unit: draft.unit,
      doneCopies: 0,
      isDone: false,
      ...(draft.notes ? { notes: draft.notes } : {}),
    };
    return normalizeDeliverable({
      ...item,
      ...(capturedBaseCopies !== undefined ? { baseCopies: capturedBaseCopies } : {}),
      subitems: [...existingSubs, newSub],
    });
  });
}

export function removeDeliverableSubitem(
  list: readonly ProjectDeliverable[],
  parentId: string,
  subitemId: string
): ProjectDeliverable[] {
  return normalizeDeliverablesList(list).map((item) => {
    if (item.id !== parentId) return item;
    const remaining = (item.subitems || []).filter((s) => s.id !== subitemId);
    if (remaining.length === 0) {
      return normalizeDeliverable({
        id: item.id,
        name: item.name,
        copies: Math.max(DELIVERABLE_LIMITS.copiesMin, item.copies || DELIVERABLE_LIMITS.defaultCopies),
        unit: item.unit,
        doneCopies: 0,
        isDone: false,
        ...(item.notes ? { notes: item.notes } : {}),
        ...(item.trancheId ? { trancheId: item.trancheId } : {}),
      });
    }
    return normalizeDeliverable({
      ...item,
      subitems: remaining,
    });
  });
}

export function moveDeliverableSubitem(
  list: readonly ProjectDeliverable[],
  parentId: string,
  subIndex: number,
  delta: -1 | 1
): ProjectDeliverable[] {
  return normalizeDeliverablesList(list).map((item) => {
    if (item.id !== parentId || !item.subitems) return item;
    const target = subIndex + delta;
    if (target < 0 || target >= item.subitems.length) return item;
    const nextSubs = [...item.subitems];
    const [moved] = nextSubs.splice(subIndex, 1);
    nextSubs.splice(target, 0, moved);
    return normalizeDeliverable({
      ...item,
      subitems: nextSubs,
    });
  });
}

export function updateDeliverableSubitemFields(
  list: readonly ProjectDeliverable[],
  parentId: string,
  subitemId: string,
  patch: Partial<Pick<ProjectDeliverableSubitem, 'name' | 'copies' | 'unit' | 'notes'>>
): ProjectDeliverable[] {
  return normalizeDeliverablesList(list).map((item) => {
    if (item.id !== parentId || !item.subitems) return item;
    const nextSubs = item.subitems.map((sub) => {
      if (sub.id !== subitemId) return sub;
      const nextCopies =
        patch.copies !== undefined
          ? Math.min(
              DELIVERABLE_LIMITS.copiesMax,
              Math.max(DELIVERABLE_LIMITS.copiesMin, Math.round(patch.copies))
            )
          : sub.copies;
      const clampedDone = Math.min(nextCopies, Math.max(0, sub.doneCopies ?? (sub.isDone ? sub.copies : 0)));
      const nextIsDone = clampedDone === nextCopies && nextCopies > 0;
      return {
        ...sub,
        name: patch.name !== undefined ? patch.name : sub.name,
        copies: nextCopies,
        unit: patch.unit !== undefined ? patch.unit : sub.unit,
        doneCopies: clampedDone,
        isDone: nextIsDone,
        ...(nextIsDone ? { doneAt: sub.doneAt, doneBy: sub.doneBy } : { doneAt: undefined, doneBy: undefined }),
        ...(patch.notes !== undefined
          ? patch.notes
            ? { notes: patch.notes }
            : { notes: undefined }
          : sub.notes
            ? { notes: sub.notes }
            : {}),
      };
    });
    return normalizeDeliverable({
      ...item,
      subitems: nextSubs,
    });
  });
}

export function applyLocalDeliverableDoneCopies(
  list: readonly ProjectDeliverable[],
  deliverableId: string,
  doneCopies: number,
  actorName: string,
  subitemId?: string,
  nowIso: string = new Date().toISOString()
): ProjectDeliverable[] {
  return normalizeDeliverablesList(list).map((item) => {
    if (item.id !== deliverableId) return item;
    if (subitemId !== undefined && item.subitems && item.subitems.length > 0) {
      const nextSubs = item.subitems.map((sub) => {
        if (sub.id !== subitemId) return sub;
        const clamped = Math.min(sub.copies, Math.max(0, Math.round(doneCopies)));
        const nextDone = clamped === sub.copies && sub.copies > 0;
        return {
          ...sub,
          doneCopies: clamped,
          isDone: nextDone,
          ...(nextDone
            ? {
                doneAt: sub.isDone ? sub.doneAt || nowIso : nowIso,
                doneBy: sub.isDone ? sub.doneBy || actorName : actorName,
              }
            : { doneAt: undefined, doneBy: undefined }),
        };
      });
      const derivedDone = nextSubs.every((s) => s.isDone);
      return normalizeDeliverable({
        ...item,
        subitems: nextSubs,
        ...(derivedDone
          ? {
              doneAt: item.isDone ? item.doneAt || nowIso : nowIso,
              doneBy: item.isDone ? item.doneBy || actorName : actorName,
            }
          : { doneAt: undefined, doneBy: undefined }),
      });
    }

    if (item.subitems && item.subitems.length > 0) {
      return item;
    }

    const clamped = Math.min(item.copies, Math.max(0, Math.round(doneCopies)));
    const nextDone = clamped === item.copies && item.copies > 0;
    return normalizeDeliverable({
      ...item,
      doneCopies: clamped,
      isDone: nextDone,
      ...(nextDone
        ? {
            doneAt: item.isDone ? item.doneAt || nowIso : nowIso,
            doneBy: item.isDone ? item.doneBy || actorName : actorName,
          }
        : { doneAt: undefined, doneBy: undefined }),
    });
  });
}

// --- Pomocniki szablonów projektów (TemplateDeliverableBlueprint) ---

function recomputeTemplateBlueprint(
  bp: TemplateDeliverableBlueprint
): TemplateDeliverableBlueprint {
  const rawSubs = Array.isArray(bp.subitems) ? bp.subitems : [];
  if (rawSubs.length === 0) {
    const clean: TemplateDeliverableBlueprint = {
      id: bp.id,
      name: bp.name,
      copies: Math.min(
        DELIVERABLE_LIMITS.copiesMax,
        Math.max(DELIVERABLE_LIMITS.copiesMin, Math.round(Number(bp.copies) || 1))
      ),
      unit: (bp.unit || '').trim() || DELIVERABLE_LIMITS.defaultUnit,
      ...(bp.notes && bp.notes.trim() ? { notes: bp.notes.trim() } : {}),
    };
    return clean;
  }
  const normalizedSubs: TemplateDeliverableSubitemBlueprint[] = rawSubs.map((s) => ({
    id: s.id,
    name: s.name,
    copies: Math.min(
      DELIVERABLE_LIMITS.copiesMax,
      Math.max(DELIVERABLE_LIMITS.copiesMin, Math.round(Number(s.copies) || 1))
    ),
    unit: (s.unit || '').trim() || DELIVERABLE_LIMITS.defaultUnit,
    ...(s.notes && s.notes.trim() ? { notes: s.notes.trim() } : {}),
  }));
  const derivedCopies = normalizedSubs.reduce((sum, s) => sum + s.copies, 0);
  return {
    id: bp.id,
    name: bp.name,
    copies: derivedCopies,
    unit: (bp.unit || '').trim() || DELIVERABLE_LIMITS.defaultUnit,
    ...(bp.notes && bp.notes.trim() ? { notes: bp.notes.trim() } : {}),
    subitems: normalizedSubs,
  };
}

export function addTemplateDeliverableSubitem(
  deliverables: readonly TemplateDeliverableBlueprint[],
  parentId: string,
  draft: { name: string; copies: number; unit: string; notes?: string }
): TemplateDeliverableBlueprint[] {
  return deliverables.map((bp) => {
    if (bp.id !== parentId) return bp;
    const existing = Array.isArray(bp.subitems) ? bp.subitems : [];
    const sub: TemplateDeliverableSubitemBlueprint = {
      id: createClientDeliverableId('dsub'),
      name: draft.name,
      copies: Math.min(
        DELIVERABLE_LIMITS.copiesMax,
        Math.max(DELIVERABLE_LIMITS.copiesMin, Math.round(draft.copies))
      ),
      unit: (draft.unit || '').trim() || DELIVERABLE_LIMITS.defaultUnit,
      ...(draft.notes && draft.notes.trim() ? { notes: draft.notes.trim() } : {}),
    };
    return recomputeTemplateBlueprint({
      ...bp,
      subitems: [...existing, sub],
    });
  });
}

export function updateTemplateDeliverableSubitem(
  deliverables: readonly TemplateDeliverableBlueprint[],
  parentId: string,
  subitemId: string,
  patch: Partial<Pick<TemplateDeliverableSubitemBlueprint, 'name' | 'copies' | 'unit' | 'notes'>>
): TemplateDeliverableBlueprint[] {
  return deliverables.map((bp) => {
    if (bp.id !== parentId || !Array.isArray(bp.subitems)) return bp;
    const nextSubs = bp.subitems.map((sub) =>
      sub.id === subitemId
        ? {
            ...sub,
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.copies !== undefined
              ? {
                  copies: Math.min(
                    DELIVERABLE_LIMITS.copiesMax,
                    Math.max(DELIVERABLE_LIMITS.copiesMin, Math.round(Number(patch.copies) || 1))
                  ),
                }
              : {}),
            ...(patch.unit !== undefined ? { unit: patch.unit } : {}),
            ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
          }
        : sub
    );
    return recomputeTemplateBlueprint({
      ...bp,
      subitems: nextSubs,
    });
  });
}

export function removeTemplateDeliverableSubitem(
  deliverables: readonly TemplateDeliverableBlueprint[],
  parentId: string,
  subitemId: string
): TemplateDeliverableBlueprint[] {
  return deliverables.map((bp) => {
    if (bp.id !== parentId || !Array.isArray(bp.subitems)) return bp;
    const nextSubs = bp.subitems.filter((sub) => sub.id !== subitemId);
    return recomputeTemplateBlueprint({
      ...bp,
      copies: nextSubs.length === 0 ? Math.max(1, bp.copies) : bp.copies,
      subitems: nextSubs,
    });
  });
}

export function moveTemplateDeliverableSubitem(
  deliverables: readonly TemplateDeliverableBlueprint[],
  parentId: string,
  subIndex: number,
  delta: -1 | 1
): TemplateDeliverableBlueprint[] {
  return deliverables.map((bp) => {
    if (bp.id !== parentId || !Array.isArray(bp.subitems)) return bp;
    const target = subIndex + delta;
    if (target < 0 || target >= bp.subitems.length) return bp;
    const nextSubs = [...bp.subitems];
    const [moved] = nextSubs.splice(subIndex, 1);
    nextSubs.splice(target, 0, moved);
    return recomputeTemplateBlueprint({
      ...bp,
      subitems: nextSubs,
    });
  });
}

export function sanitizeTemplateDeliverablesForSave(
  deliverables: readonly TemplateDeliverableBlueprint[]
): TemplateDeliverableBlueprint[] {
  return deliverables
    .filter((d) => d && typeof d.name === 'string' && d.name.trim())
    .map((d) => {
      const cleanSubs = Array.isArray(d.subitems)
        ? d.subitems
            .filter((s) => s && typeof s.name === 'string' && s.name.trim())
            .map((s) => ({
              id: s.id,
              name: s.name.trim(),
              copies: Math.min(
                DELIVERABLE_LIMITS.copiesMax,
                Math.max(DELIVERABLE_LIMITS.copiesMin, Math.round(Number(s.copies) || 1))
              ),
              unit:
                (typeof s.unit === 'string' && s.unit.trim()) || DELIVERABLE_LIMITS.defaultUnit,
              ...(typeof s.notes === 'string' && s.notes.trim() ? { notes: s.notes.trim() } : {}),
            }))
        : [];
      if (cleanSubs.length > 0) {
        const derivedCopies = cleanSubs.reduce((sum, s) => sum + s.copies, 0);
        return {
          id: d.id,
          name: d.name.trim(),
          copies: derivedCopies,
          unit: (typeof d.unit === 'string' && d.unit.trim()) || DELIVERABLE_LIMITS.defaultUnit,
          ...(typeof d.notes === 'string' && d.notes.trim() ? { notes: d.notes.trim() } : {}),
          subitems: cleanSubs,
        };
      }
      return {
        id: d.id,
        name: d.name.trim(),
        copies: Math.min(
          DELIVERABLE_LIMITS.copiesMax,
          Math.max(DELIVERABLE_LIMITS.copiesMin, Math.round(Number(d.copies) || 1))
        ),
        unit: (typeof d.unit === 'string' && d.unit.trim()) || DELIVERABLE_LIMITS.defaultUnit,
        ...(typeof d.notes === 'string' && d.notes.trim() ? { notes: d.notes.trim() } : {}),
      };
    });
}
