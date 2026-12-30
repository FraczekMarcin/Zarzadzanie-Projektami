import express from 'express';
import crypto from 'crypto';
import {
  FIELD_LIMITS,
  FINANCIAL_AND_CLIENT_FIELDS,
  filterProjectForUser,
  canWrite,
  canEditFinance,
  hasFinanceOrClientFields,
  hasForbiddenKeys,
  pickAllowedProjectFields,
} from '../../utils/access.js';
import {
  can,
  canUserUseCompanyPermission,
  sanitizePermissionArray,
} from '../../utils/permissions.js';
import { validateProjectFinanceFields } from '../../utils/financeValidation.js';
import {
  getNextProjectCode,
  isProjectCodeAvailable,
  isValidProjectCodeFormat,
} from '../../utils/projectCode.js';
import { recomputeProjectProgress } from '../../utils/progress.js';
import {
  activateWaitingProject,
  calculateDueDateFromDuration,
  calculateDurationDays,
  getTodayIsoInTimezone,
} from '../../utils/deadlines.js';
import {
  SHORT_NAME_MAX,
  applyQuickDeliverableProgress,
  clearOrphanedDeliverableTrancheLinks,
  copyTemplateDeliverablesToProject,
  getDefaultProjectPriorityId,
  getDefaultProjectStatusId,
  getDeliverablesSummary,
  normalizeDeliverablesList,
  normalizeProjectPriorities,
  normalizeProjectStatuses,
  normalizeProjectTypes,
  validateNewProjectRequiredFields,
  validateProjectDeliverables,
} from '../../utils/projectMeta.js';
import type { Client, Contractor, Project, ProjectDeliverable, ProjectTemplate, Task } from '../../types/index.js';
import { applyClientCopyToProject } from '../../utils/clients.js';
import { applyCostOrderTransitions, canViewContractor } from '../../utils/contractors.js';
import { getTodayIso } from '../../utils/today.js';
import {
  CONTRACT_FIELD_LIMITS,
  MAX_CONTRACT_DURATION_DAYS,
  calculateInclusiveDurationDays,
  computeEffectiveContractTerms,
  doesAnnexPatchTouchFinance,
  isValidContractDate,
  normalizeProjectContractTerms,
  preserveAnnexFinanceValues,
  validateContractAnnexesList,
} from '../../utils/contractAnnexes.js';
import { roundMoney } from '../../utils/money.js';
import {
  addDaysUtc,
  instantiateTemplateForProject,
  isValidIsoDateString,
  resolveTemplateById,
} from '../../utils/templateInstantiation.js';
import { getClientIp } from '../security.js';
import { DISK_FULL_ERROR_MESSAGE, isDiskFullError, StateStore } from '../state.js';
import { SessionStore } from '../sessions.js';
import { SettingsService } from '../settings.js';
import { moveProjectToTrash } from '../trash.js';
import { synchronizeProjectPayments } from '../paymentSync.js';
import { logger } from '../logger.js';

const FINANCE_AUDIT_SCALAR_FIELDS = [
  'budget',
  'projectValue',
  'projectValueGross',
  'projectVatRate',
  'originalValueNet',
  'isBaseContractPaid',
  'valueFromMilestones',
] as const;

const FINANCE_AUDIT_ARRAY_FIELDS = ['quotations', 'costs', 'paymentTranches', 'milestones'] as const;

interface FinanceAuditItemDiff {
  list: 'quotations' | 'costs' | 'paymentTranches' | 'milestones';
  action: 'added' | 'removed' | 'updated';
  id: string;
  title: string;
  before: { net: number | null; gross: number | null } | null;
  after: { net: number | null; gross: number | null } | null;
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) {
    return a === b;
  }
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqualJson(item, b[idx]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keys = new Set([...Object.keys(objA), ...Object.keys(objB)]);
    for (const key of keys) {
      if (!deepEqualJson(objA[key], objB[key])) return false;
    }
    return true;
  }
  return false;
}

function collectDeliverableProgressDetails(
  prevList: readonly ProjectDeliverable[],
  nextList: readonly ProjectDeliverable[]
): string[] {
  const details: string[] = [];
  const prevById = new Map<string, ProjectDeliverable>();
  const prevSubById = new Map<string, { parentName: string; doneCopies: number; copies: number }>();

  for (const p of prevList) {
    if (!p) continue;
    prevById.set(p.id, p);
    if (Array.isArray(p.subitems)) {
      for (const s of p.subitems) {
        if (!s) continue;
        prevSubById.set(s.id, {
          parentName: p.name,
          doneCopies: s.doneCopies ?? (s.isDone ? s.copies : 0),
          copies: s.copies,
        });
      }
    }
  }

  for (const next of nextList) {
    if (Array.isArray(next.subitems) && next.subitems.length > 0) {
      for (const sub of next.subitems) {
        const prevSub = prevSubById.get(sub.id);
        const nextDone = sub.doneCopies ?? (sub.isDone ? sub.copies : 0);
        if (!prevSub || prevSub.doneCopies !== nextDone || prevSub.copies !== sub.copies) {
          details.push(`${next.name} / ${sub.name}: wykonano ${nextDone} z ${sub.copies}`);
        }
      }
    } else {
      const prev = prevById.get(next.id);
      const prevDone = prev ? (prev.doneCopies ?? (prev.isDone ? prev.copies : 0)) : undefined;
      const nextDone = next.doneCopies ?? (next.isDone ? next.copies : 0);
      if (!prev || prevDone !== nextDone || prev.copies !== next.copies) {
        details.push(`${next.name}: wykonano ${nextDone} z ${next.copies}`);
      }
    }
  }

  return details.slice(0, 10);
}

function extractItemAmounts(
  listName: 'quotations' | 'costs' | 'paymentTranches' | 'milestones',
  item: any
): { net: number | null; gross: number | null } {
  if (!item || typeof item !== 'object') {
    return { net: null, gross: null };
  }
  if (listName === 'quotations') {
    return {
      net: typeof item.totalNet === 'number' ? item.totalNet : null,
      gross: typeof item.totalGross === 'number' ? item.totalGross : null,
    };
  }
  return {
    net: typeof item.amountNet === 'number' ? item.amountNet : null,
    gross: typeof item.amountGross === 'number' ? item.amountGross : null,
  };
}

export function buildFinanceAuditDetails(
  beforeProject: Record<string, any>,
  afterProject: Record<string, any>
): Record<string, any> | null {
  const changedFields: string[] = [];
  const scalars: Record<string, { before: unknown; after: unknown }> = {};
  const items: FinanceAuditItemDiff[] = [];

  for (const field of FINANCE_AUDIT_SCALAR_FIELDS) {
    const beforeVal = beforeProject[field];
    const afterVal = afterProject[field];
    if (!deepEqualJson(beforeVal, afterVal)) {
      changedFields.push(field);
      scalars[field] = {
        before: beforeVal ?? null,
        after: afterVal ?? null,
      };
    }
  }

  for (const listName of FINANCE_AUDIT_ARRAY_FIELDS) {
    const beforeArr: any[] = Array.isArray(beforeProject[listName]) ? beforeProject[listName] : [];
    const afterArr: any[] = Array.isArray(afterProject[listName]) ? afterProject[listName] : [];
    if (deepEqualJson(beforeArr, afterArr)) {
      continue;
    }
    changedFields.push(listName);

    const beforeById = new Map<string, any>();
    for (const item of beforeArr) {
      if (item && typeof item.id === 'string') {
        beforeById.set(item.id, item);
      }
    }
    const afterById = new Map<string, any>();
    for (const item of afterArr) {
      if (item && typeof item.id === 'string') {
        afterById.set(item.id, item);
      }
    }

    for (const afterItem of afterArr) {
      if (!afterItem || typeof afterItem.id !== 'string') continue;
      const itemLabel =
        typeof afterItem.title === 'string'
          ? afterItem.title
          : typeof afterItem.name === 'string'
            ? afterItem.name
            : '';
      const prevItem = beforeById.get(afterItem.id);
      if (!prevItem) {
        items.push({
          list: listName,
          action: 'added',
          id: afterItem.id,
          title: itemLabel,
          before: null,
          after: extractItemAmounts(listName, afterItem),
        });
      } else if (!deepEqualJson(prevItem, afterItem)) {
        items.push({
          list: listName,
          action: 'updated',
          id: afterItem.id,
          title: itemLabel,
          before: extractItemAmounts(listName, prevItem),
          after: extractItemAmounts(listName, afterItem),
        });
      }
    }

    for (const beforeItem of beforeArr) {
      if (!beforeItem || typeof beforeItem.id !== 'string') continue;
      if (!afterById.has(beforeItem.id)) {
        items.push({
          list: listName,
          action: 'removed',
          id: beforeItem.id,
          title:
            typeof beforeItem.title === 'string'
              ? beforeItem.title
              : typeof beforeItem.name === 'string'
                ? beforeItem.name
                : '',
          before: extractItemAmounts(listName, beforeItem),
          after: null,
        });
      }
    }
  }

  if (changedFields.length === 0) {
    return null;
  }

  return {
    projectId: afterProject.id,
    projectKey: afterProject.key,
    changedFields,
    ...(Object.keys(scalars).length > 0 ? { scalars } : {}),
    ...(items.length > 0 ? { items } : {}),
  };
}

function collectValidTrancheIdSet(tranches: unknown): Set<string> {
  const set = new Set<string>();
  if (!Array.isArray(tranches)) return set;
  for (const t of tranches) {
    if (t && typeof t === 'object' && typeof (t as any).id === 'string' && (t as any).id.trim()) {
      set.add((t as any).id.trim());
    }
  }
  return set;
}

function applyTrancheSkipTransitions(params: {
  prevTranches?: unknown;
  nextTranches: unknown[];
  actorId: string;
  nowIso: string;
}): {
  tranches: any[];
  newlySkipped: any[];
  unskipped: any[];
} {
  const prevById = new Map<string, any>();
  if (Array.isArray(params.prevTranches)) {
    for (const prev of params.prevTranches) {
      if (prev && typeof prev === 'object' && typeof (prev as any).id === 'string') {
        prevById.set((prev as any).id, prev);
      }
    }
  }
  const newlySkipped: any[] = [];
  const unskipped: any[] = [];
  const tranches = params.nextTranches.map((rawTranche) => {
    if (!rawTranche || typeof rawTranche !== 'object') return rawTranche;
    const next: Record<string, any> = { ...(rawTranche as Record<string, any>) };
    const prev = typeof next.id === 'string' ? prevById.get(next.id) : undefined;
    if (next.isSkipped === true) {
      const trimmedReason = typeof next.skipReason === 'string' ? next.skipReason.trim() : '';
      if (trimmedReason) {
        next.skipReason = trimmedReason;
      } else {
        delete next.skipReason;
      }
      if (prev && prev.isSkipped === true) {
        next.skippedAt = prev.skippedAt || params.nowIso;
        next.skippedBy = prev.skippedBy || params.actorId;
      } else {
        next.skippedAt = params.nowIso;
        next.skippedBy = params.actorId;
        newlySkipped.push(next);
      }
    } else {
      if (prev && prev.isSkipped === true) {
        unskipped.push(next);
      }
      delete next.isSkipped;
      delete next.skippedAt;
      delete next.skippedBy;
      delete next.skipReason;
    }
    return next;
  });
  return { tranches, newlySkipped, unskipped };
}

function collectSkippedTrancheWarnings(
  newlySkipped: readonly any[],
  deliverables: unknown
): string[] {
  if (!Array.isArray(newlySkipped) || newlySkipped.length === 0) return [];
  const warnings: string[] = [];
  const delList = Array.isArray(deliverables) ? deliverables : [];
  for (const t of newlySkipped) {
    if (!t || typeof t !== 'object') continue;
    if (typeof t.scheduledTaskId === 'string' && t.scheduledTaskId.trim()) {
      const msg = 'Pominięto transzę z powiązanym zadaniem w harmonogramie';
      if (!warnings.includes(msg)) warnings.push(msg);
    }
    const linkedCount = delList.filter((d: any) => d && d.trancheId === t.id).length;
    if (linkedCount > 0) {
      warnings.push(
        `Pominięto transzę "${t.title}" powiązaną z elementami do odbioru (${linkedCount}).`
      );
    }
  }
  return warnings;
}

export function registerProjectRoutes(
  app: express.Express,
  deps: { stateStore: StateStore; sessionStore: SessionStore; settingsService: SettingsService }
): void {
  const { stateStore, sessionStore, settingsService } = deps;
  const { requireAuth } = sessionStore;

  // POST /api/projects
  app.post('/api/projects', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const caller = (req as any).user;
      const hasPotentialCreate =
        can(caller, 'projects.create', undefined, permConfig) ||
        canUserUseCompanyPermission(caller, 'projects.create', permConfig);
      if (!hasPotentialCreate) {
        return res.status(403).json({ error: 'Brak uprawnień do tworzenia projektów.' });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }
      const body = req.body || {};

      if (!body.name || !String(body.name).trim()) {
        return res.status(400).json({ error: 'Wymagana nazwa projektu.' });
      }

      const isFormCreation = body.creationSource === 'form';
      if (isFormCreation) {
        const requiredErrors = validateNewProjectRequiredFields({
          clientId: body.clientId,
          dueDate: body.dueDate,
        });
        if (requiredErrors.clientId) {
          return res.status(400).json({
            error: requiredErrors.clientId,
            field: 'clientId',
          });
        }
        if (requiredErrors.dueDate) {
          return res.status(400).json({
            error: requiredErrors.dueDate,
            field: 'dueDate',
          });
        }
      }

      const rawCompanyId =
        typeof body.companyId === 'string' ? body.companyId.trim() : '';

      let allowed: Record<string, any>;
      try {
        allowed = pickAllowedProjectFields(body, caller, {
          project: rawCompanyId ? { companyId: rawCompanyId } : undefined,
          permissionConfig: permConfig,
        });
      } catch (err: any) {
        return res.status(400).json({ error: err.message });
      }

      const sanitizedName = String(allowed.name ?? '').trim();
      if (!sanitizedName) {
        return res.status(400).json({ error: 'Wymagana nazwa projektu.' });
      }

      let resolvedShortName: string | undefined;
      if (body.shortName !== undefined && body.shortName !== null) {
        if (typeof body.shortName !== 'string') {
          return res.status(400).json({ error: 'Nazwa skrócona projektu musi być tekstem.', field: 'shortName' });
        }
        const trimmedShort = body.shortName.trim();
        if (trimmedShort.length > SHORT_NAME_MAX) {
          return res.status(400).json({
            error: `Nazwa skrócona projektu nie może przekraczać ${SHORT_NAME_MAX} znaków.`,
            field: 'shortName',
          });
        }
        if (trimmedShort) {
          resolvedShortName = trimmedShort;
        }
      }

      const companies = Array.isArray(appState.companies) ? appState.companies : [];
      const activeCompanies = companies.filter((c: any) => c && c.isActive);

      let selectedCompany: any = undefined;
      if (rawCompanyId) {
        selectedCompany = companies.find((c: any) => c && c.id === rawCompanyId);
        if (!selectedCompany || !selectedCompany.isActive) {
          return res.status(400).json({ error: 'Wybrana firma nie istnieje lub jest nieaktywna.' });
        }
      } else if (activeCompanies.length > 0) {
        return res.status(400).json({ error: 'Wybór aktywnej firmy jest wymagany.' });
      }

      if (!can(caller, 'projects.create', selectedCompany ? { companyId: selectedCompany.id } : undefined, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do tworzenia projektów dla tej firmy.' });
      }
      const callerCompanyIds = Array.isArray(caller.companyIds)
        ? caller.companyIds.filter((cid: unknown): cid is string => typeof cid === 'string' && cid.trim().length > 0)
        : [];
      if (
        selectedCompany &&
        caller.role !== 'admin' &&
        !can(caller, 'projects.edit', undefined, permConfig) &&
        callerCompanyIds.length > 0 &&
        !callerCompanyIds.includes(selectedCompany.id)
      ) {
        return res.status(403).json({ error: 'Brak uprawnień do tworzenia projektów dla tej firmy.' });
      }

      const configuredStatuses = normalizeProjectStatuses(appState.variables?.projectStatuses);
      const configuredPriorities = normalizeProjectPriorities(appState.variables?.projectPriorities);
      const configuredTypes = normalizeProjectTypes(appState.variables?.projectTypes);

      let resolvedStatus = getDefaultProjectStatusId(configuredStatuses);
      if (body.status !== undefined && body.status !== null && body.status !== '') {
        const rawStatus = typeof body.status === 'string' ? body.status.trim() : '';
        if (!rawStatus || !configuredStatuses.some((s) => s.id === rawStatus)) {
          return res.status(400).json({
            error: 'Wybrany stan projektu nie istnieje w konfiguracji.',
            field: 'status',
          });
        }
        resolvedStatus = rawStatus;
      }

      let resolvedPriority = getDefaultProjectPriorityId(configuredPriorities);
      if (body.priority !== undefined && body.priority !== null && body.priority !== '') {
        const rawPriority = typeof body.priority === 'string' ? body.priority.trim() : '';
        if (!rawPriority || !configuredPriorities.some((p) => p.id === rawPriority)) {
          return res.status(400).json({
            error: 'Wybrany priorytet projektu nie istnieje w konfiguracji.',
            field: 'priority',
          });
        }
        resolvedPriority = rawPriority;
      }

      let resolvedTypeId: string | undefined;
      if (body.typeId !== undefined && body.typeId !== null && body.typeId !== '') {
        if (typeof body.typeId !== 'string' || !body.typeId.trim()) {
          return res.status(400).json({
            error: 'Nieprawidłowy identyfikator rodzaju projektu.',
            field: 'typeId',
          });
        }
        const rawTypeId = body.typeId.trim();
        if (!configuredTypes.some((t) => t.id === rawTypeId)) {
          return res.status(400).json({
            error: 'Wybrany rodzaj projektu nie istnieje w konfiguracji.',
            field: 'typeId',
          });
        }
        resolvedTypeId = rawTypeId;
      }

      let resolvedSubtypeId: string | undefined;
      if (body.subtypeId !== undefined && body.subtypeId !== null && body.subtypeId !== '') {
        if (typeof body.subtypeId !== 'string' || !body.subtypeId.trim()) {
          return res.status(400).json({
            error: 'Nieprawidłowy identyfikator podrodzaju projektu.',
            field: 'subtypeId',
          });
        }
        const rawSubtypeId = body.subtypeId.trim();
        if (!resolvedTypeId) {
          return res.status(400).json({
            error: 'Podrodzaj projektu wymaga wybrania rodzaju projektu.',
            field: 'subtypeId',
          });
        }
        const parentType = configuredTypes.find((t) => t.id === resolvedTypeId);
        if (!parentType || !(parentType.subtypes || []).some((s) => s.id === rawSubtypeId)) {
          return res.status(400).json({
            error: 'Wybrany podrodzaj nie należy do wskazanego rodzaju projektu.',
            field: 'subtypeId',
          });
        }
        resolvedSubtypeId = rawSubtypeId;
      }

      const contractorsList: Contractor[] = Array.isArray(appState.contractors)
        ? appState.contractors
        : [];
      const financeValidation = validateProjectFinanceFields(allowed, undefined, {
        company: selectedCompany,
        projectTypes: configuredTypes,
        contractors: contractorsList,
      });
      if (!financeValidation.ok) {
        return res.status(400).json({
          error: financeValidation.error,
          itemType: financeValidation.itemType,
          itemId: financeValidation.itemId,
          field: financeValidation.field,
        });
      }

      if (caller.role !== 'admin' && contractorsList.length > 0) {
        const existingContractorIdSet = new Set(
          contractorsList.map((ctr) => ctr?.id).filter((id): id is string => typeof id === 'string')
        );
        const referencedIds = new Set<string>();
        for (const c of Array.isArray(allowed.costs) ? allowed.costs : []) {
          if (c && typeof c.contractorId === 'string' && c.contractorId.trim()) {
            referencedIds.add(c.contractorId.trim());
          }
        }
        for (const q of Array.isArray(allowed.quotations) ? allowed.quotations : []) {
          if (q && typeof q.contractorId === 'string' && q.contractorId.trim()) {
            referencedIds.add(q.contractorId.trim());
          }
        }
        for (const cid of referencedIds) {
          if (existingContractorIdSet.has(cid) && !canViewContractor(caller, appState, cid, permConfig)) {
            return res.status(403).json({
              error: 'Brak uprawnień do przypisania wybranego kontrahenta.',
              field: 'contractorId',
            });
          }
        }
      }

      const canManageGlobalProject = can(caller, 'projects.edit', undefined, permConfig);
      if (canManageGlobalProject && typeof allowed.ownerId === 'string') {
        const trimmedOwner = allowed.ownerId.trim();
        allowed.ownerId = trimmedOwner || undefined;
      } else {
        delete allowed.ownerId;
      }

      let members: string[];
      if (canManageGlobalProject && Array.isArray(allowed.memberIds)) {
        members = Array.from(new Set(allowed.memberIds));
      } else {
        members = [caller.id];
      }
      if (!members.includes(caller.id)) {
        members.push(caller.id);
      }
      if (allowed.ownerId && !members.includes(allowed.ownerId)) {
        members.push(allowed.ownerId);
      }

      let key: string;
      const customKeyRaw =
        canManageGlobalProject && typeof allowed.key === 'string' ? allowed.key.trim() : '';

      if (customKeyRaw) {
        const normalizedKey = customKeyRaw.toUpperCase().slice(0, FIELD_LIMITS.key);
        if (!isValidProjectCodeFormat(normalizedKey)) {
          return res.status(400).json({ error: 'Nieprawidłowy format numeru projektu.' });
        }
        if (!isProjectCodeAvailable(normalizedKey, appState.projects || [])) {
          return res.status(409).json({ error: `Numer projektu "${normalizedKey}" jest już zajęty.` });
        }
        key = normalizedKey;
      } else if (selectedCompany) {
        const scope =
          appState.projectNumbering?.scope === 'company' ? 'company' : 'year';
        try {
          key = getNextProjectCode(
            appState.projects || [],
            appState.trash || [],
            companies,
            selectedCompany.id,
            new Date().getFullYear(),
            scope
          );
        } catch (err: any) {
          return res.status(400).json({ error: err?.message || 'Nie udało się wygenerować numeru projektu.' });
        }
      } else {
        try {
          key = getNextProjectCode(
            appState.projects || [],
            appState.trash || [],
            companies,
            undefined,
            new Date().getFullYear(),
            'year'
          );
        } catch (err: any) {
          return res.status(400).json({ error: err?.message || 'Nie udało się wygenerować numeru projektu.' });
        }
      }

      const hasTemplateParam =
        body.templateId !== undefined && body.templateId !== null && body.templateId !== '';
      let resolvedTemplate: ProjectTemplate | undefined;
      if (hasTemplateParam) {
        if (typeof body.templateId !== 'string' || !body.templateId.trim()) {
          return res.status(400).json({ error: 'Nieprawidłowy identyfikator szablonu (templateId).' });
        }
        resolvedTemplate = resolveTemplateById(appState, body.templateId.trim());
        if (!resolvedTemplate) {
          return res.status(404).json({
            error: `Szablon o ID "${body.templateId.trim()}" nie został znaleziony.`,
          });
        }
      }

      if (body.startDate !== undefined && body.startDate !== null && body.startDate !== '') {
        if (!isValidIsoDateString(body.startDate)) {
          return res.status(400).json({
            error: 'Nieprawidłowy format daty rozpoczęcia (startDate w formacie RRRR-MM-DD).',
          });
        }
      }

      // Pola umowy: contractNumber, contractDate, originalDueDate, originalValueNet, contractAnnexes
      let resolvedContractNumber: string | undefined;
      if (body.contractNumber !== undefined && body.contractNumber !== null && body.contractNumber !== '') {
        if (typeof body.contractNumber !== 'string') {
          return res.status(400).json({ error: 'Numer umowy musi być tekstem.', field: 'contractNumber' });
        }
        const trimmedContractNo = body.contractNumber.trim();
        if (trimmedContractNo.length > CONTRACT_FIELD_LIMITS.contractNumber) {
          return res.status(400).json({
            error: `Numer umowy nie może przekraczać ${CONTRACT_FIELD_LIMITS.contractNumber} znaków.`,
            field: 'contractNumber',
          });
        }
        if (trimmedContractNo) resolvedContractNumber = trimmedContractNo;
      }

      let resolvedContractDate: string | undefined;
      if (body.contractDate !== undefined && body.contractDate !== null && body.contractDate !== '') {
        if (!isValidContractDate(body.contractDate)) {
          return res.status(400).json({
            error: 'Nieprawidłowy format daty umowy (contractDate w formacie RRRR-MM-DD).',
            field: 'contractDate',
          });
        }
        resolvedContractDate = String(body.contractDate).trim();
      }

      let resolvedContractDurationDays: number | undefined;
      if (
        body.contractDurationDays !== undefined &&
        body.contractDurationDays !== null &&
        String(body.contractDurationDays).trim() !== ''
      ) {
        const parsedDur =
          typeof body.contractDurationDays === 'number'
            ? body.contractDurationDays
            : Number(String(body.contractDurationDays).trim());
        if (
          !Number.isFinite(parsedDur) ||
          !Number.isInteger(parsedDur) ||
          parsedDur < 0 ||
          parsedDur > MAX_CONTRACT_DURATION_DAYS
        ) {
          return res.status(400).json({
            error: `Czas trwania umowy musi być liczbą całkowitą od 0 do ${MAX_CONTRACT_DURATION_DAYS} dni.`,
            field: 'contractDurationDays',
          });
        }
        resolvedContractDurationDays = parsedDur;
      }

      let resolvedContractEndDate: string | undefined;
      if (
        body.contractEndDate !== undefined &&
        body.contractEndDate !== null &&
        String(body.contractEndDate).trim() !== ''
      ) {
        if (!isValidContractDate(body.contractEndDate)) {
          return res.status(400).json({
            error: 'Nieprawidłowy format terminu zakończenia umowy (contractEndDate w formacie RRRR-MM-DD).',
            field: 'contractEndDate',
          });
        }
        resolvedContractEndDate = String(body.contractEndDate).trim();
        if (resolvedContractDate && resolvedContractEndDate < resolvedContractDate) {
          return res.status(400).json({
            error: 'Termin zakończenia umowy nie może być wcześniejszy niż data umowy.',
            field: 'contractEndDate',
          });
        }
      }

      if (resolvedContractDate) {
        if (resolvedContractDurationDays !== undefined && resolvedContractEndDate === undefined) {
          resolvedContractEndDate = calculateDueDateFromDuration(
            resolvedContractDate,
            resolvedContractDurationDays
          );
        } else if (resolvedContractEndDate !== undefined && resolvedContractDurationDays === undefined) {
          resolvedContractDurationDays = calculateDurationDays(
            resolvedContractDate,
            resolvedContractEndDate
          );
        } else if (
          resolvedContractDurationDays !== undefined &&
          resolvedContractEndDate !== undefined
        ) {
          const expectedEnd = calculateDueDateFromDuration(
            resolvedContractDate,
            resolvedContractDurationDays
          );
          if (expectedEnd !== resolvedContractEndDate) {
            return res.status(400).json({
              error: `Czas trwania umowy (${resolvedContractDurationDays} dni) nie odpowiada terminowi zakończenia (${resolvedContractEndDate}).`,
              field: 'contractDurationDays',
            });
          }
        }
      }

      const canEditNewProjectFinance = canEditFinance(
        caller,
        selectedCompany ? { companyId: selectedCompany.id } : null,
        permConfig
      );
      if (
        !canEditNewProjectFinance &&
        ((body.originalValueNet !== undefined && body.originalValueNet !== null) ||
          (Array.isArray(body.contractAnnexes) &&
            doesAnnexPatchTouchFinance(undefined, body.contractAnnexes)))
      ) {
        return res.status(403).json({
          error: 'Brak uprawnień do edycji kwot umowy i aneksów.',
          field: 'contractAnnexes',
        });
      }

      const now = new Date().toISOString();
      const effectiveStartDate =
        resolvedContractDate ||
        (typeof allowed.startDate === 'string' && isValidIsoDateString(allowed.startDate)
          ? allowed.startDate.trim()
          : now.slice(0, 10));

      const hasExplicitPostDueDate =
        typeof allowed.dueDate === 'string' && isValidIsoDateString(allowed.dueDate);

      let effectiveDueDate = hasExplicitPostDueDate
        ? allowed.dueDate.trim()
        : resolvedContractEndDate
        ? resolvedContractEndDate
        : resolvedTemplate
        ? addDaysUtc(effectiveStartDate, Math.max(0, resolvedTemplate.defaultDurationDays ?? 60))
        : now.slice(0, 10);

      if (resolvedContractDate) {
        if (!resolvedContractEndDate && isValidContractDate(effectiveDueDate)) {
          resolvedContractEndDate = effectiveDueDate;
          resolvedContractDurationDays = calculateDurationDays(
            resolvedContractDate,
            resolvedContractEndDate
          );
        }
        if (!hasExplicitPostDueDate && resolvedContractEndDate) {
          effectiveDueDate = resolvedContractEndDate;
        }
      }

      const postWasDueFollowingContract = Boolean(
        resolvedContractEndDate && effectiveDueDate === resolvedContractEndDate
      );

      let effectiveDurationDays =
        isValidContractDate(effectiveStartDate) && isValidContractDate(effectiveDueDate)
          ? calculateInclusiveDurationDays(effectiveStartDate, effectiveDueDate)
          : typeof allowed.durationDays === 'number' && Number.isFinite(allowed.durationDays) && allowed.durationDays >= 0
          ? Math.round(allowed.durationDays)
          : resolvedTemplate
          ? Math.max(0, resolvedTemplate.defaultDurationDays ?? 60)
          : 30;

      let resolvedContractAnnexes: any[] | undefined;
      if (body.contractAnnexes !== undefined && body.contractAnnexes !== null) {
        const annexRes = validateContractAnnexesList(body.contractAnnexes, {
          contractDate: resolvedContractDate,
          valueFromMilestones: Boolean(allowed.valueFromMilestones),
          generateId: () => `anx-${crypto.randomUUID()}`,
          nowIso: now,
        });
        if (!annexRes.ok) {
          return res.status(400).json({ error: annexRes.error, field: annexRes.field });
        }
        if (annexRes.annexes.length > 0) {
          resolvedContractAnnexes = annexRes.annexes;
        }
      }

      if (
        !resolvedTypeId &&
        body.typeId === undefined &&
        resolvedTemplate?.typeId &&
        configuredTypes.some((t) => t.id === resolvedTemplate!.typeId)
      ) {
        resolvedTypeId = resolvedTemplate.typeId;
      }

      const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
      const postValidTrancheIds = collectValidTrancheIdSet(allowed.paymentTranches);
      let resolvedDeliverables = undefined;
      if (body.deliverables !== undefined) {
        const delValidation = validateProjectDeliverables(body.deliverables, {
          actorName,
          nowIso: now,
          validTrancheIds: postValidTrancheIds,
        });
        if (!delValidation.ok) {
          return res.status(400).json({
            error: delValidation.error,
            field: delValidation.field,
          });
        }
        if (delValidation.deliverables.length > 0) {
          resolvedDeliverables = delValidation.deliverables;
        }
      } else if (resolvedTemplate?.deliverables && resolvedTemplate.deliverables.length > 0) {
        resolvedDeliverables = copyTemplateDeliverablesToProject(resolvedTemplate.deliverables);
      }

      let postSkipWarnings: string[] = [];
      let postSkippedTranches: any[] = [];
      if (Array.isArray(allowed.paymentTranches)) {
        const skipRes = applyTrancheSkipTransitions({
          nextTranches: allowed.paymentTranches,
          actorId: caller.id,
          nowIso: now,
        });
        allowed.paymentTranches = skipRes.tranches;
        postSkippedTranches = skipRes.newlySkipped;
        postSkipWarnings = collectSkippedTrancheWarnings(
          skipRes.newlySkipped,
          resolvedDeliverables
        );
      }

      const newProject: Record<string, any> = {
        ...allowed,
        id: crypto.randomUUID(),
        key,
        ...(selectedCompany ? { companyId: selectedCompany.id } : {}),
        name: sanitizedName,
        memberIds: members,
        description: allowed.description || '',
        priority: resolvedPriority,
        status: resolvedStatus,
        startDate: effectiveStartDate,
        dueDate: effectiveDueDate,
        durationDays: effectiveDurationDays,
        progress: 0,
        color: allowed.color || '#3b82f6',
        revision: 1,
      };
      if (resolvedContractNumber) {
        newProject.contractNumber = resolvedContractNumber;
      } else {
        delete newProject.contractNumber;
      }
      if (resolvedContractDate) {
        newProject.contractDate = resolvedContractDate;
        if (resolvedContractEndDate) {
          newProject.contractEndDate = resolvedContractEndDate;
        }
        if (resolvedContractDurationDays !== undefined) {
          newProject.contractDurationDays = resolvedContractDurationDays;
        }
      } else {
        delete newProject.contractDate;
        delete newProject.contractEndDate;
        delete newProject.contractDurationDays;
      }
      if (resolvedContractAnnexes && resolvedContractAnnexes.length > 0) {
        newProject.contractAnnexes = resolvedContractAnnexes;
        const baseOriginalDue =
          typeof allowed.originalDueDate === 'string' && isValidContractDate(allowed.originalDueDate)
            ? allowed.originalDueDate.trim()
            : resolvedContractEndDate || effectiveDueDate;
        newProject.originalDueDate = baseOriginalDue;
        newProject.originalDurationDays =
          typeof allowed.originalDurationDays === 'number' &&
          Number.isFinite(allowed.originalDurationDays) &&
          allowed.originalDurationDays >= 0
            ? Math.round(allowed.originalDurationDays)
            : resolvedContractDate && isValidContractDate(baseOriginalDue)
            ? calculateDurationDays(resolvedContractDate, baseOriginalDue)
            : effectiveDurationDays;
        if (typeof allowed.originalValueNet === 'number' && Number.isFinite(allowed.originalValueNet) && allowed.originalValueNet >= 0) {
          newProject.originalValueNet = roundMoney(allowed.originalValueNet);
        } else if (typeof newProject.projectValue === 'number' && Number.isFinite(newProject.projectValue)) {
          newProject.originalValueNet = roundMoney(newProject.projectValue);
        }
        const computedTerms = computeEffectiveContractTerms(newProject as Project, {
          isVatExempt: selectedCompany?.vatPayer === false,
        });
        newProject.startDate = computedTerms.effectiveStartDate;
        newProject.contractEndDate = computedTerms.effectiveDueDate;
        newProject.contractDurationDays = computedTerms.effectiveDurationDays;
        if (postWasDueFollowingContract) {
          newProject.dueDate = computedTerms.effectiveDueDate;
          newProject.durationDays = computedTerms.effectiveDurationDays;
        }
        if (computedTerms.effectiveValueNet !== undefined) {
          newProject.projectValue = computedTerms.effectiveValueNet;
        }
        if (computedTerms.effectiveValueGross !== undefined) {
          newProject.projectValueGross = computedTerms.effectiveValueGross;
        }
        if (computedTerms.trancheMismatch) {
          postSkipWarnings.push(computedTerms.trancheMismatch.message);
        }
      } else {
        delete newProject.contractAnnexes;
        delete newProject.originalDueDate;
        delete newProject.originalDurationDays;
        delete newProject.originalValueNet;
      }
      if (resolvedShortName) {
        newProject.shortName = resolvedShortName;
      } else {
        delete newProject.shortName;
      }
      if (resolvedTypeId) {
        newProject.typeId = resolvedTypeId;
      } else {
        delete newProject.typeId;
      }
      if (resolvedSubtypeId) {
        newProject.subtypeId = resolvedSubtypeId;
      } else {
        delete newProject.subtypeId;
      }
      if (resolvedDeliverables && resolvedDeliverables.length > 0) {
        newProject.deliverables = resolvedDeliverables;
      } else {
        delete newProject.deliverables;
      }
      const clientsList: Client[] = Array.isArray(appState.clients) ? appState.clients : [];
      if (isFormCreation) {
        const rawFormClientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
        const matchedClient = clientsList.find((c) => c && c.id === rawFormClientId);
        if (!matchedClient) {
          return res.status(400).json({ error: 'Wybrany zamawiający nie istnieje w bazie.', field: 'clientId' });
        }
        newProject.clientId = matchedClient.id;
        applyClientCopyToProject(newProject, matchedClient);
      } else if (allowed.clientId !== undefined) {
        if (allowed.clientId === null || allowed.clientId === '') {
          delete newProject.clientId;
          delete newProject.clientName;
          delete newProject.clientNip;
          delete newProject.clientAddress;
          delete newProject.clientContactPerson;
          delete newProject.clientEmail;
          delete newProject.clientPhone;
        } else if (typeof allowed.clientId !== 'string' || !allowed.clientId.trim()) {
          return res.status(400).json({ error: 'Nieprawidłowy identyfikator zamawiającego.', field: 'clientId' });
        } else {
          const matchedClient = clientsList.find((c) => c && c.id === allowed.clientId.trim());
          if (!matchedClient) {
            return res.status(400).json({ error: 'Wybrany zamawiający nie istnieje w bazie.', field: 'clientId' });
          }
          newProject.clientId = matchedClient.id;
          applyClientCopyToProject(newProject, matchedClient);
        }
      }

      if (!selectedCompany) {
        delete newProject.companyId;
      }
      if (!newProject.ownerId) {
        delete newProject.ownerId;
      }
      if (newProject.projectValue === null || newProject.projectValue === undefined) {
        delete newProject.projectValue;
        delete newProject.projectValueGross;
      }
      if (newProject.projectValueGross === null || newProject.projectValueGross === undefined) {
        delete newProject.projectValueGross;
      }
      if (newProject.budget === null || newProject.budget === undefined || newProject.budget === '') {
        delete newProject.budget;
      }

      if (contractorsList.length > 0 || Array.isArray(newProject.costs)) {
        const contractorsById = new Map<string, Contractor>();
        for (const ctr of contractorsList) {
          if (ctr && ctr.id) contractorsById.set(ctr.id, ctr);
        }
        const todayIso = getTodayIso();
        if (Array.isArray(newProject.costs)) {
          newProject.costs = newProject.costs.map((c: any) =>
            c && typeof c === 'object'
              ? applyCostOrderTransitions(undefined, c, contractorsById, todayIso)
              : c
          );
        }
        if (Array.isArray(newProject.quotations)) {
          for (const q of newProject.quotations) {
            if (q && typeof q === 'object' && typeof q.contractorId === 'string') {
              const matched = contractorsById.get(q.contractorId.trim());
              if (matched) {
                q.contractorId = matched.id;
                q.companyName = matched.name;
              }
            }
          }
        }
      }

      let instantiatedTasks: Task[] = [];
      if (resolvedTemplate) {
        const instRes = instantiateTemplateForProject({
          template: resolvedTemplate,
          project: {
            id: newProject.id,
            key: newProject.key,
            startDate: newProject.startDate,
            ownerId: newProject.ownerId,
          },
          caller,
          templateTaskKeys: body.templateTaskKeys,
          existingProjectTasksCount: 0,
          nowIso: now,
        });
        if (!instRes.ok) {
          return res.status(instRes.status).json({ error: instRes.error });
        }
        instantiatedTasks = instRes.tasks;
      }

      const prevProjectsLen = appState.projects.length;
      const prevTasks = Array.isArray(appState.tasks) ? [...appState.tasks] : [];
      const prevLogs = Array.isArray(appState.activityLogs) ? [...appState.activityLogs] : [];
      const prevRev = appState.revision || 0;

      let newRev: number;
      try {
        appState.projects.push(newProject);
        if (instantiatedTasks.length > 0) {
          if (!Array.isArray(appState.tasks)) {
            appState.tasks = [];
          }
          appState.tasks = [...instantiatedTasks, ...appState.tasks];
        }

        recomputeProjectProgress(appState, newProject.id, {
          weighting: settingsService.getEffectiveProgressWeighting(),
          taskStatuses: appState.variables?.taskStatuses,
        });

        const timezone = settingsService.getEffectiveReminderSettings().timezone;
        const todayIsoForActivation = getTodayIsoInTimezone(timezone);
        synchronizeProjectPayments(appState, newProject as Project, {
          source: 'project_create',
          todayIso: todayIsoForActivation,
          nowIso: now,
        });
        const postAutoAct = activateWaitingProject(newProject, todayIsoForActivation, {
          nowIso: now,
        });
        if (postAutoAct.activated) {
          if (!Array.isArray(appState.activityLogs)) {
            appState.activityLogs = [];
          }
          const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
          appState.activityLogs.unshift({
            id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
            projectId: newProject.id,
            userId: caller.id,
            action: `${actorName} uruchomił projekt [${newProject.key}] po przekroczeniu 1% postępu (Oczekujący → Aktywny, termin ${postAutoAct.startDate}–${postAutoAct.dueDate})`,
            timestamp: now,
          });
          if (appState.activityLogs.length > 500) {
            appState.activityLogs = appState.activityLogs.slice(0, 500);
          }
        }

        if (resolvedTemplate) {
          if (!Array.isArray(appState.activityLogs)) {
            appState.activityLogs = [];
          }
          const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
          const deadlineCount = instantiatedTasks.filter((t) => t.isOfficialDeadline).length;
          appState.activityLogs.unshift({
            id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
            projectId: newProject.id,
            userId: caller.id,
            action: `${actorName} utworzył projekt [${newProject.key}] z szablonu "${resolvedTemplate.name}" (${instantiatedTasks.length} zadań)`,
            timestamp: now,
            details: `Wygenerowano ${instantiatedTasks.length} zadań (terminy urzędowe: ${deadlineCount}).`,
          });
          if (appState.activityLogs.length > 500) {
            appState.activityLogs = appState.activityLogs.slice(0, 500);
          }
        }

        if (postSkippedTranches.length > 0) {
          if (!Array.isArray(appState.activityLogs)) {
            appState.activityLogs = [];
          }
          for (const st of postSkippedTranches) {
            appState.activityLogs.unshift({
              id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
              projectId: newProject.id,
              userId: caller.id,
              action: `${actorName} pominął transzę płatności "${st.title}" w projekcie [${newProject.key}] (${Number(st.amountNet || 0).toFixed(2)} zł netto)`,
              timestamp: now,
              ...(st.skipReason ? { details: `Powód: ${st.skipReason}` } : {}),
            });
          }
          if (appState.activityLogs.length > 500) {
            appState.activityLogs = appState.activityLogs.slice(0, 500);
          }
        }

        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        appState.projects.length = prevProjectsLen;
        appState.tasks = prevTasks;
        appState.activityLogs = prevLogs;
        appState.revision = prevRev;
        throw saveErr;
      }

      const hasInitialFinance =
        (typeof newProject.projectValue === 'number' && newProject.projectValue > 0) ||
        (typeof newProject.projectValueGross === 'number' && newProject.projectValueGross > 0) ||
        Boolean(newProject.budget) ||
        Boolean(newProject.valueFromMilestones) ||
        (Array.isArray(newProject.quotations) && newProject.quotations.length > 0) ||
        (Array.isArray(newProject.costs) && newProject.costs.length > 0) ||
        (Array.isArray(newProject.paymentTranches) && newProject.paymentTranches.length > 0) ||
        (Array.isArray(newProject.milestones) && newProject.milestones.length > 0);
      if (hasInitialFinance) {
        const auditDetails = buildFinanceAuditDetails({}, newProject);
        if (auditDetails) {
          await stateStore.securityLogger
            .record('finance_changed', {
              userId: caller.id,
              ip: getClientIp(req),
              userAgent: (req.headers['user-agent'] || '').slice(0, 100),
              details: auditDetails,
            })
            .catch(() => {});
        }
      }

      res.status(201).json({
        success: true,
        project: filterProjectForUser(newProject, caller, permConfig),
        ...(resolvedTemplate ? { tasks: instantiatedTasks } : {}),
        ...(postSkipWarnings.length > 0 ? { warnings: postSkipWarnings } : {}),
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd tworzenia projektu:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // PATCH /api/projects/:id
  app.patch('/api/projects/:id', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const caller = (req as any).user;
      if (!canWrite(caller, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do modyfikacji projektów.' });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }
      const { id } = req.params;
      const patch = req.body || {};

      const project = (appState.projects || []).find((p: any) => p.id === id);
      if (!project) {
        return res.status(404).json({ error: `Projekt o ID "${id}" nie został znaleziony.` });
      }

      const patchKeys = Object.keys(patch).filter((k) => k !== 'expectedRevision');
      const hasArchiveFields =
        patch.isArchived !== undefined ||
        patch.archivedAt !== undefined ||
        patch.archivedBy !== undefined;
      const isArchiveOnlyPatch =
        hasArchiveFields &&
        patchKeys.length > 0 &&
        patchKeys.every((k) => k === 'isArchived' || k === 'archivedAt' || k === 'archivedBy');
      const isFinanceOnlyPatch =
        hasFinanceOrClientFields(patch) &&
        patchKeys.length > 0 &&
        patchKeys.every(
          (k) => FINANCIAL_AND_CLIENT_FIELDS.includes(k) || k.toLowerCase().startsWith('client')
        );

      const canEditThisProject = can(caller, 'projects.edit', project, permConfig);
      const canArchiveThisProject = can(caller, 'projects.archive', project, permConfig);
      const canEditThisFinance = canEditFinance(caller, project, permConfig);

      if (!isArchiveOnlyPatch && !isFinanceOnlyPatch && !canEditThisProject) {
        return res.status(403).json({ error: 'Brak uprawnień do edycji tego projektu.' });
      }

      if (hasArchiveFields && !canArchiveThisProject) {
        return res.status(403).json({ error: 'Brak uprawnień do archiwizacji tego projektu.' });
      }

      const canManageGlobalProject = can(caller, 'projects.edit', undefined, permConfig);
      if (!canManageGlobalProject && (patch.memberIds !== undefined || patch.key !== undefined)) {
        return res.status(403).json({
          error: 'Zmiana memberIds oraz key projektu jest dozwolona wyłącznie dla użytkowników z globalnym prawem edycji projektów.',
        });
      }

      const hasCompanyIdPatch = Object.prototype.hasOwnProperty.call(patch, 'companyId');
      const canChangeCompany = caller.role === 'admin' || canEditThisFinance;

      if (hasCompanyIdPatch && !canChangeCompany) {
        return res.status(403).json({
          error: 'Zmiana firmy projektu jest dozwolona wyłącznie dla administratora lub użytkownika z prawem edycji finansów.',
        });
      }

      const hasOwnerIdPatch =
        Object.prototype.hasOwnProperty.call(patch, 'ownerId') && patch.ownerId !== undefined;
      const denials = new Set(sanitizePermissionArray(caller?.permissionDenials));
      const isEditDenied = caller.role !== 'admin' && denials.has('projects.edit');
      const canChangeOwner =
        caller.role === 'admin' ||
        (!isEditDenied &&
          (project.ownerId
            ? project.ownerId === caller.id && caller.role !== 'viewer'
            : canManageGlobalProject));

      if (hasOwnerIdPatch && !canChangeOwner) {
        return res.status(403).json({
          error: 'Zmiana właściciela projektu jest dozwolona wyłącznie dla administratora lub obecnego właściciela projektu.',
        });
      }

      if (hasFinanceOrClientFields(patch) && !canEditThisFinance) {
        return res.status(403).json({
          error: 'Brak uprawnień do edycji finansów i danych klienta tego projektu.',
        });
      }

      if (
        Object.prototype.hasOwnProperty.call(patch, 'contractAnnexes') &&
        !canEditThisFinance &&
        doesAnnexPatchTouchFinance(project.contractAnnexes, patch.contractAnnexes)
      ) {
        return res.status(403).json({
          error: 'Brak uprawnień do modyfikacji kwot w aneksach do umowy.',
          field: 'contractAnnexes',
        });
      }

      const rawIfMatch = req.headers['if-match'] || (patch.expectedRevision !== undefined ? String(patch.expectedRevision) : null);
      if (rawIfMatch) {
        const cleanMatch = String(rawIfMatch).replace(/["W\/]/g, '').trim();
        const currentRev = String(project.revision !== undefined ? project.revision : 1);
        if (cleanMatch !== '*' && cleanMatch !== currentRev) {
          return res.status(409).json({
            error: 'Konflikt wersji projektu (został zmodyfikowany przez innego użytkownika).',
            currentProject: filterProjectForUser(project, caller, permConfig),
            revision: appState.revision,
          });
        }
      }

      let allowedUpdates: Record<string, any>;
      try {
        allowedUpdates = pickAllowedProjectFields(patch, caller, {
          project,
          permissionConfig: permConfig,
        });
      } catch (err: any) {
        return res.status(400).json({ error: err.message });
      }

      const companies = Array.isArray(appState.companies) ? appState.companies : [];
      let targetCompany: any = project.companyId
        ? companies.find((c: any) => c && c.id === project.companyId)
        : undefined;

      if (hasCompanyIdPatch) {
        const rawCid = patch.companyId;
        const currentCid =
          typeof project.companyId === 'string' && project.companyId.trim()
            ? project.companyId.trim()
            : '';
        if (rawCid === null || rawCid === '') {
          if (
            currentCid &&
            caller.role !== 'admin' &&
            !can(caller, 'finance.edit', undefined, permConfig)
          ) {
            return res.status(403).json({
              error: 'Brak uprawnień do usunięcia przypisania firmy z tego projektu.',
            });
          }
          allowedUpdates.companyId = undefined;
          targetCompany = undefined;
        } else if (typeof rawCid === 'string') {
          const trimmedCid = rawCid.trim();
          const foundCompany = companies.find((c: any) => c && c.id === trimmedCid);
          if (!foundCompany) {
            return res.status(400).json({ error: 'Wybrana firma nie istnieje.' });
          }
          if (
            trimmedCid !== currentCid &&
            caller.role !== 'admin' &&
            !can(caller, 'finance.edit', { companyId: trimmedCid }, permConfig)
          ) {
            return res.status(403).json({
              error: 'Brak uprawnień do przeniesienia projektu do wskazanej firmy.',
            });
          }
          allowedUpdates.companyId = trimmedCid;
          targetCompany = foundCompany;
        } else {
          return res.status(400).json({ error: 'Nieprawidłowy identyfikator firmy.' });
        }
      }

      const configuredStatuses = normalizeProjectStatuses(appState.variables?.projectStatuses);
      const configuredPriorities = normalizeProjectPriorities(appState.variables?.projectPriorities);
      const configuredTypes = normalizeProjectTypes(appState.variables?.projectTypes);

      if (Object.prototype.hasOwnProperty.call(patch, 'status')) {
        const rawStatus = typeof patch.status === 'string' ? patch.status.trim() : '';
        if (!rawStatus || !configuredStatuses.some((s) => s.id === rawStatus)) {
          return res.status(400).json({
            error: 'Wybrany stan projektu nie istnieje w konfiguracji.',
            field: 'status',
          });
        }
        allowedUpdates.status = rawStatus;
      }

      if (Object.prototype.hasOwnProperty.call(patch, 'priority')) {
        const rawPriority = typeof patch.priority === 'string' ? patch.priority.trim() : '';
        if (!rawPriority || !configuredPriorities.some((p) => p.id === rawPriority)) {
          return res.status(400).json({
            error: 'Wybrany priorytet projektu nie istnieje w konfiguracji.',
            field: 'priority',
          });
        }
        allowedUpdates.priority = rawPriority;
      }

      const hasTypePatch = Object.prototype.hasOwnProperty.call(patch, 'typeId');
      const hasSubtypePatch = Object.prototype.hasOwnProperty.call(patch, 'subtypeId');
      let effectiveTypeId: string | undefined =
        typeof project.typeId === 'string' && project.typeId.trim() ? project.typeId.trim() : undefined;

      if (hasTypePatch) {
        const rawTypeId = patch.typeId;
        if (rawTypeId === null || rawTypeId === '' || rawTypeId === undefined) {
          allowedUpdates.typeId = undefined;
          effectiveTypeId = undefined;
        } else if (typeof rawTypeId === 'string' && rawTypeId.trim()) {
          const trimmedTypeId = rawTypeId.trim();
          if (!configuredTypes.some((t) => t.id === trimmedTypeId)) {
            return res.status(400).json({
              error: 'Wybrany rodzaj projektu nie istnieje w konfiguracji.',
              field: 'typeId',
            });
          }
          allowedUpdates.typeId = trimmedTypeId;
          effectiveTypeId = trimmedTypeId;
        } else {
          return res.status(400).json({
            error: 'Nieprawidłowy identyfikator rodzaju projektu.',
            field: 'typeId',
          });
        }
      }

      if (hasSubtypePatch) {
        const rawSubtypeId = patch.subtypeId;
        if (rawSubtypeId === null || rawSubtypeId === '' || rawSubtypeId === undefined) {
          allowedUpdates.subtypeId = undefined;
        } else if (typeof rawSubtypeId === 'string' && rawSubtypeId.trim()) {
          const trimmedSubId = rawSubtypeId.trim();
          if (!effectiveTypeId) {
            return res.status(400).json({
              error: 'Podrodzaj projektu wymaga wybrania rodzaju projektu.',
              field: 'subtypeId',
            });
          }
          const parentType = configuredTypes.find((t) => t.id === effectiveTypeId);
          if (!parentType || !(parentType.subtypes || []).some((s) => s.id === trimmedSubId)) {
            return res.status(400).json({
              error: 'Wybrany podrodzaj nie należy do wskazanego rodzaju projektu.',
              field: 'subtypeId',
            });
          }
          allowedUpdates.subtypeId = trimmedSubId;
        } else {
          return res.status(400).json({
            error: 'Nieprawidłowy identyfikator podrodzaju projektu.',
            field: 'subtypeId',
          });
        }
      } else if (hasTypePatch && project.subtypeId) {
        if (!effectiveTypeId) {
          allowedUpdates.subtypeId = undefined;
        } else {
          const parentType = configuredTypes.find((t) => t.id === effectiveTypeId);
          if (!parentType || !(parentType.subtypes || []).some((s) => s.id === project.subtypeId)) {
            allowedUpdates.subtypeId = undefined;
          }
        }
      }

      const contractorsList: Contractor[] = Array.isArray(appState.contractors)
        ? appState.contractors
        : [];
      const financeValidation = validateProjectFinanceFields(allowedUpdates, project, {
        company: targetCompany,
        projectTypes: configuredTypes,
        contractors: contractorsList,
      });
      if (!financeValidation.ok) {
        return res.status(400).json({
          error: financeValidation.error,
          itemType: financeValidation.itemType,
          itemId: financeValidation.itemId,
          field: financeValidation.field,
        });
      }

      if (caller.role !== 'admin' && contractorsList.length > 0) {
        const existingContractorIdSet = new Set(
          contractorsList.map((ctr) => ctr?.id).filter((id): id is string => typeof id === 'string')
        );
        const alreadyLinkedIds = new Set<string>();
        for (const c of Array.isArray(project.costs) ? project.costs : []) {
          if (c && typeof c.contractorId === 'string' && c.contractorId.trim()) {
            alreadyLinkedIds.add(c.contractorId.trim());
          }
        }
        for (const q of Array.isArray(project.quotations) ? project.quotations : []) {
          if (q && typeof q.contractorId === 'string' && q.contractorId.trim()) {
            alreadyLinkedIds.add(q.contractorId.trim());
          }
        }
        const incomingIds = new Set<string>();
        if (Object.prototype.hasOwnProperty.call(allowedUpdates, 'costs') && Array.isArray(allowedUpdates.costs)) {
          for (const c of allowedUpdates.costs) {
            if (c && typeof c.contractorId === 'string' && c.contractorId.trim()) {
              incomingIds.add(c.contractorId.trim());
            }
          }
        }
        if (
          Object.prototype.hasOwnProperty.call(allowedUpdates, 'quotations') &&
          Array.isArray(allowedUpdates.quotations)
        ) {
          for (const q of allowedUpdates.quotations) {
            if (q && typeof q.contractorId === 'string' && q.contractorId.trim()) {
              incomingIds.add(q.contractorId.trim());
            }
          }
        }
        for (const cid of incomingIds) {
          if (
            !alreadyLinkedIds.has(cid) &&
            existingContractorIdSet.has(cid) &&
            !canViewContractor(caller, appState, cid, permConfig)
          ) {
            return res.status(403).json({
              error: 'Brak uprawnień do przypisania wybranego kontrahenta.',
              field: 'contractorId',
            });
          }
        }
      }

      const effectiveTrancheIds = Object.prototype.hasOwnProperty.call(allowedUpdates, 'paymentTranches')
        ? collectValidTrancheIdSet(allowedUpdates.paymentTranches)
        : collectValidTrancheIdSet(project.paymentTranches);

      let deliverablesChangedSummary: {
        prevDone: number;
        prevTotal: number;
        nextDone: number;
        nextTotal: number;
        prevCopiesDone: number;
        prevCopiesTotal: number;
        nextCopiesDone: number;
        nextCopiesTotal: number;
        itemDetails: string[];
      } | null = null;
      if (Object.prototype.hasOwnProperty.call(patch, 'deliverables')) {
        const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
        const delValidation = validateProjectDeliverables(patch.deliverables, {
          existingDeliverables: Array.isArray(project.deliverables) ? project.deliverables : [],
          actorName,
          nowIso: new Date().toISOString(),
          validTrancheIds: effectiveTrancheIds,
        });
        if (!delValidation.ok) {
          return res.status(400).json({
            error: delValidation.error,
            field: delValidation.field,
          });
        }
        const prevNormalized = normalizeDeliverablesList(
          Array.isArray(project.deliverables) ? project.deliverables : []
        );
        if (!deepEqualJson(prevNormalized, delValidation.deliverables)) {
          const prevSum = getDeliverablesSummary(prevNormalized);
          const nextSum = getDeliverablesSummary(delValidation.deliverables);
          deliverablesChangedSummary = {
            prevDone: prevSum.done,
            prevTotal: prevSum.total,
            nextDone: nextSum.done,
            nextTotal: nextSum.total,
            prevCopiesDone: prevSum.copiesDone,
            prevCopiesTotal: prevSum.copiesTotal,
            nextCopiesDone: nextSum.copiesDone,
            nextCopiesTotal: nextSum.copiesTotal,
            itemDetails: collectDeliverableProgressDetails(prevNormalized, delValidation.deliverables),
          };
        }
        allowedUpdates.deliverables =
          delValidation.deliverables.length > 0 ? delValidation.deliverables : undefined;
      } else if (
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'paymentTranches') &&
        Array.isArray(project.deliverables) &&
        project.deliverables.length > 0
      ) {
        const hasAnyTrancheLink = project.deliverables.some(
          (d: any) => d && typeof d.trancheId === 'string' && d.trancheId.trim()
        );
        if (hasAnyTrancheLink) {
          const cleanedDeliverables = clearOrphanedDeliverableTrancheLinks(
            project.deliverables,
            effectiveTrancheIds
          );
          if (!deepEqualJson(project.deliverables, cleanedDeliverables)) {
            allowedUpdates.deliverables =
              cleanedDeliverables.length > 0 ? cleanedDeliverables : undefined;
          }
        }
      }

      if (hasOwnerIdPatch) {
        const rawOwner = patch.ownerId;
        if (rawOwner === null || rawOwner === '') {
          allowedUpdates.ownerId = undefined;
        } else if (typeof rawOwner === 'string') {
          const trimmedOwner = rawOwner.trim();
          allowedUpdates.ownerId = trimmedOwner || undefined;
        } else {
          return res.status(400).json({ error: 'Nieprawidłowy identyfikator właściciela projektu.' });
        }
      }

      if (Object.prototype.hasOwnProperty.call(patch, 'shortName')) {
        const rawShort = patch.shortName;
        if (rawShort === null || rawShort === '' || rawShort === undefined) {
          allowedUpdates.shortName = undefined;
        } else if (typeof rawShort === 'string') {
          const trimmedShort = rawShort.trim();
          if (trimmedShort.length > SHORT_NAME_MAX) {
            return res.status(400).json({
              error: `Nazwa skrócona projektu nie może przekraczać ${SHORT_NAME_MAX} znaków.`,
              field: 'shortName',
            });
          }
          allowedUpdates.shortName = trimmedShort || undefined;
        } else {
          return res.status(400).json({
            error: 'Nazwa skrócona projektu musi być tekstem.',
            field: 'shortName',
          });
        }
      }

      if (allowedUpdates.name !== undefined) {
        const sanitizedName = String(allowedUpdates.name).trim();
        if (!sanitizedName) {
          return res.status(400).json({ error: 'Wymagana nazwa projektu.' });
        }
        allowedUpdates.name = sanitizedName;
      }

      if (allowedUpdates.key !== undefined) {
        const nextKey = String(allowedUpdates.key).toUpperCase().trim().slice(0, FIELD_LIMITS.key);
        if (!isValidProjectCodeFormat(nextKey)) {
          return res.status(400).json({ error: 'Nieprawidłowy format numeru projektu.' });
        }
        if (!isProjectCodeAvailable(nextKey, appState.projects || [], project.id)) {
          return res.status(409).json({ error: `Numer projektu "${nextKey}" jest już zajęty.` });
        }
        allowedUpdates.key = nextKey;
      }

      const beforeFinanceSnapshot = {
        id: project.id,
        key: project.key,
        budget: project.budget,
        projectValue: project.projectValue,
        projectValueGross: project.projectValueGross,
        projectVatRate: project.projectVatRate,
        originalValueNet: project.originalValueNet,
        isBaseContractPaid: project.isBaseContractPaid,
        valueFromMilestones: project.valueFromMilestones,
        contractAnnexes: Array.isArray(project.contractAnnexes)
          ? structuredClone(project.contractAnnexes)
          : project.contractAnnexes,
        quotations: Array.isArray(project.quotations)
          ? structuredClone(project.quotations)
          : project.quotations,
        costs: Array.isArray(project.costs)
          ? structuredClone(project.costs)
          : project.costs,
        paymentTranches: Array.isArray(project.paymentTranches)
          ? structuredClone(project.paymentTranches)
          : project.paymentTranches,
        milestones: Array.isArray(project.milestones)
          ? structuredClone(project.milestones)
          : project.milestones,
      };

      const prevContractSnapshot = {
        contractNumber: project.contractNumber,
        contractDate: project.contractDate,
        contractDurationDays: project.contractDurationDays,
        contractEndDate: project.contractEndDate,
        originalDueDate: project.originalDueDate,
        originalDurationDays: project.originalDurationDays,
        originalValueNet: project.originalValueNet,
        contractAnnexes: Array.isArray(project.contractAnnexes)
          ? structuredClone(project.contractAnnexes)
          : project.contractAnnexes,
        startDate: project.startDate,
        dueDate: project.dueDate,
        durationDays: project.durationDays,
        projectValue: project.projectValue,
        projectValueGross: project.projectValueGross,
      };

      // Idempotentnie uzupełnij contractEndDate/contractDurationDays dla starych projektów przed oceną PATCH
      normalizeProjectContractTerms(project);
      const prevEffectiveContractEnd =
        typeof project.contractEndDate === 'string' && isValidContractDate(project.contractEndDate)
          ? project.contractEndDate.trim()
          : typeof project.contractDate === 'string' && isValidContractDate(project.contractDate)
          ? project.dueDate
          : undefined;
      const wasDueFollowingContract = Boolean(
        prevEffectiveContractEnd && project.dueDate === prevEffectiveContractEnd
      );

      // Walidacja pól umowy i aneksów przed mutacją projektu
      const hasContractNumberPatch = Object.prototype.hasOwnProperty.call(patch, 'contractNumber');
      const hasContractDatePatch = Object.prototype.hasOwnProperty.call(patch, 'contractDate');
      const hasContractDurationDaysPatch = Object.prototype.hasOwnProperty.call(
        patch,
        'contractDurationDays'
      );
      const hasContractEndDatePatch = Object.prototype.hasOwnProperty.call(patch, 'contractEndDate');
      const hasOriginalDueDatePatch = Object.prototype.hasOwnProperty.call(patch, 'originalDueDate');
      const hasOriginalDurationDaysPatch = Object.prototype.hasOwnProperty.call(
        patch,
        'originalDurationDays'
      );
      const hasOriginalValueNetPatch = Object.prototype.hasOwnProperty.call(patch, 'originalValueNet');
      const hasContractAnnexesPatch = Object.prototype.hasOwnProperty.call(patch, 'contractAnnexes');

      if (hasContractNumberPatch) {
        if (patch.contractNumber === null || patch.contractNumber === '') {
          allowedUpdates.contractNumber = undefined;
        } else if (typeof patch.contractNumber !== 'string') {
          return res.status(400).json({ error: 'Numer umowy musi być tekstem.', field: 'contractNumber' });
        } else {
          const trimmedNo = patch.contractNumber.trim();
          if (trimmedNo.length > CONTRACT_FIELD_LIMITS.contractNumber) {
            return res.status(400).json({
              error: `Numer umowy nie może przekraczać ${CONTRACT_FIELD_LIMITS.contractNumber} znaków.`,
              field: 'contractNumber',
            });
          }
          allowedUpdates.contractNumber = trimmedNo || undefined;
        }
      }

      let resolvedNextContractDate: string | undefined =
        typeof project.contractDate === 'string' && isValidContractDate(project.contractDate)
          ? project.contractDate.trim()
          : undefined;
      if (hasContractDatePatch) {
        if (patch.contractDate === null || patch.contractDate === '') {
          allowedUpdates.contractDate = undefined;
          resolvedNextContractDate = undefined;
        } else if (!isValidContractDate(patch.contractDate)) {
          return res.status(400).json({
            error: 'Nieprawidłowy format daty umowy (contractDate w formacie RRRR-MM-DD).',
            field: 'contractDate',
          });
        } else {
          resolvedNextContractDate = String(patch.contractDate).trim();
          allowedUpdates.contractDate = resolvedNextContractDate;
        }
      }

      if (hasContractDurationDaysPatch) {
        if (patch.contractDurationDays === null || patch.contractDurationDays === '') {
          allowedUpdates.contractDurationDays = undefined;
        } else {
          const parsedDur =
            typeof patch.contractDurationDays === 'number'
              ? patch.contractDurationDays
              : Number(String(patch.contractDurationDays).trim());
          if (
            !Number.isFinite(parsedDur) ||
            !Number.isInteger(parsedDur) ||
            parsedDur < 0 ||
            parsedDur > MAX_CONTRACT_DURATION_DAYS
          ) {
            return res.status(400).json({
              error: `Czas trwania umowy musi być liczbą całkowitą od 0 do ${MAX_CONTRACT_DURATION_DAYS} dni.`,
              field: 'contractDurationDays',
            });
          }
          allowedUpdates.contractDurationDays = parsedDur;
        }
      }

      if (hasContractEndDatePatch) {
        if (patch.contractEndDate === null || patch.contractEndDate === '') {
          allowedUpdates.contractEndDate = undefined;
        } else if (!isValidContractDate(patch.contractEndDate)) {
          return res.status(400).json({
            error: 'Nieprawidłowy format terminu zakończenia umowy (RRRR-MM-DD).',
            field: 'contractEndDate',
          });
        } else {
          const trimmedEnd = String(patch.contractEndDate).trim();
          if (resolvedNextContractDate && trimmedEnd < resolvedNextContractDate) {
            return res.status(400).json({
              error: 'Termin zakończenia umowy nie może być wcześniejszy niż data umowy.',
              field: 'contractEndDate',
            });
          }
          allowedUpdates.contractEndDate = trimmedEnd;
        }
      }

      if (
        resolvedNextContractDate &&
        typeof allowedUpdates.contractDurationDays === 'number' &&
        typeof allowedUpdates.contractEndDate === 'string'
      ) {
        const expectedEnd = calculateDueDateFromDuration(
          resolvedNextContractDate,
          allowedUpdates.contractDurationDays
        );
        if (expectedEnd !== allowedUpdates.contractEndDate) {
          return res.status(400).json({
            error: `Czas trwania umowy (${allowedUpdates.contractDurationDays} dni) nie odpowiada terminowi zakończenia (${allowedUpdates.contractEndDate}).`,
            field: 'contractDurationDays',
          });
        }
      }

      if (hasOriginalDueDatePatch) {
        if (patch.originalDueDate === null || patch.originalDueDate === '') {
          allowedUpdates.originalDueDate = undefined;
        } else if (!isValidContractDate(patch.originalDueDate)) {
          return res.status(400).json({
            error: 'Nieprawidłowy format pierwotnego terminu zakończenia (RRRR-MM-DD).',
            field: 'originalDueDate',
          });
        } else {
          allowedUpdates.originalDueDate = String(patch.originalDueDate).trim();
        }
      }

      if (hasOriginalDurationDaysPatch) {
        if (patch.originalDurationDays === null || patch.originalDurationDays === '') {
          allowedUpdates.originalDurationDays = undefined;
        } else {
          const parsedOrigDur =
            typeof patch.originalDurationDays === 'number'
              ? patch.originalDurationDays
              : Number(String(patch.originalDurationDays).trim());
          if (
            !Number.isFinite(parsedOrigDur) ||
            !Number.isInteger(parsedOrigDur) ||
            parsedOrigDur < 0 ||
            parsedOrigDur > MAX_CONTRACT_DURATION_DAYS
          ) {
            return res.status(400).json({
              error: `Pierwotny czas trwania umowy musi być liczbą całkowitą od 0 do ${MAX_CONTRACT_DURATION_DAYS} dni.`,
              field: 'originalDurationDays',
            });
          }
          allowedUpdates.originalDurationDays = parsedOrigDur;
        }
      }

      if (hasOriginalValueNetPatch) {
        if (patch.originalValueNet === null || patch.originalValueNet === '') {
          allowedUpdates.originalValueNet = undefined;
        } else if (
          typeof patch.originalValueNet !== 'number' ||
          !Number.isFinite(patch.originalValueNet) ||
          patch.originalValueNet < 0
        ) {
          return res.status(400).json({
            error: 'Pierwotna kwota netto umowy musi być liczbą nieujemną.',
            field: 'originalValueNet',
          });
        } else {
          const rounded = roundMoney(patch.originalValueNet);
          if (Math.abs(patch.originalValueNet - rounded) > 1e-7) {
            return res.status(400).json({
              error: 'Pierwotna kwota netto umowy może mieć maksymalnie 2 miejsca po przecinku.',
              field: 'originalValueNet',
            });
          }
          allowedUpdates.originalValueNet = rounded;
        }
      }

      const existingAnnexes = Array.isArray(project.contractAnnexes) ? project.contractAnnexes : [];
      const existingAnnexesById = new Map<string, any>();
      for (const a of existingAnnexes) {
        if (a && typeof a.id === 'string') existingAnnexesById.set(a.id, a);
      }

      let resolvedNextAnnexes: any[] = existingAnnexes;
      const effectiveValueFromMilestones =
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'valueFromMilestones')
          ? Boolean(allowedUpdates.valueFromMilestones)
          : Boolean(project.valueFromMilestones);

      if (hasContractAnnexesPatch) {
        const rawAnnexList =
          patch.contractAnnexes === null ? [] : patch.contractAnnexes;
        const safeAnnexList = !canEditThisFinance
          ? preserveAnnexFinanceValues(existingAnnexes, rawAnnexList)
          : rawAnnexList;
        const annexRes = validateContractAnnexesList(safeAnnexList, {
          contractDate: resolvedNextContractDate,
          valueFromMilestones: effectiveValueFromMilestones,
          generateId: () => `anx-${crypto.randomUUID()}`,
          nowIso: new Date().toISOString(),
          existingById: existingAnnexesById,
        });
        if (!annexRes.ok) {
          return res.status(400).json({ error: annexRes.error, field: annexRes.field });
        }
        resolvedNextAnnexes = annexRes.annexes;
        allowedUpdates.contractAnnexes = annexRes.annexes;
      } else if (hasContractDatePatch && existingAnnexes.length > 0) {
        if (!resolvedNextContractDate) {
          return res.status(400).json({
            error: 'Nie można usunąć daty umowy, gdy projekt posiada aneksy.',
            field: 'contractDate',
          });
        }
        const recheck = validateContractAnnexesList(existingAnnexes, {
          contractDate: resolvedNextContractDate,
          valueFromMilestones: effectiveValueFromMilestones,
          existingById: existingAnnexesById,
        });
        if (!recheck.ok) {
          return res.status(400).json({ error: recheck.error, field: recheck.field });
        }
      }

      if (
        existingAnnexes.length > 0 &&
        resolvedNextAnnexes.length > 0 &&
        !hasContractAnnexesPatch
      ) {
        if (
          hasContractEndDatePatch &&
          !hasOriginalDueDatePatch &&
          !hasOriginalDurationDaysPatch &&
          typeof patch.contractEndDate === 'string' &&
          patch.contractEndDate.trim() !== prevEffectiveContractEnd
        ) {
          return res.status(400).json({
            error: 'Projekt posiada aneksy do umowy — termin zakończenia umowy wynika z umowy i aneksów. Popraw pierwotny termin lub edytuj aneks.',
            field: 'contractEndDate',
          });
        }
        if (
          hasContractDurationDaysPatch &&
          !hasOriginalDueDatePatch &&
          !hasOriginalDurationDaysPatch &&
          typeof allowedUpdates.contractDurationDays === 'number' &&
          allowedUpdates.contractDurationDays !== project.contractDurationDays
        ) {
          return res.status(400).json({
            error: 'Projekt posiada aneksy do umowy — czas trwania umowy wynika z umowy i aneksów. Popraw pierwotny termin lub edytuj aneks.',
            field: 'contractDurationDays',
          });
        }
        if (
          Object.prototype.hasOwnProperty.call(patch, 'projectValue') &&
          !hasOriginalValueNetPatch &&
          ((patch.projectValue === null && project.projectValue !== undefined) ||
            (typeof patch.projectValue === 'number' &&
              (project.projectValue === undefined ||
                Math.abs(patch.projectValue - project.projectValue) > 0.001)))
        ) {
          return res.status(400).json({
            error: 'Projekt posiada aneksy do umowy — kwota umowy wynika z umowy i aneksów. Popraw pierwotną kwotę lub edytuj aneks.',
            field: 'projectValue',
          });
        }
      }

      let resolvedPatchClient: Client | null | undefined;
      if (Object.prototype.hasOwnProperty.call(allowedUpdates, 'clientId')) {
        const rawClientId = allowedUpdates.clientId;
        if (rawClientId === null || rawClientId === '' || rawClientId === undefined) {
          allowedUpdates.clientId = undefined;
          resolvedPatchClient = null;
        } else if (typeof rawClientId !== 'string' || !rawClientId.trim()) {
          return res.status(400).json({ error: 'Nieprawidłowy identyfikator zamawiającego.', field: 'clientId' });
        } else {
          const clientsList: Client[] = Array.isArray(appState.clients) ? appState.clients : [];
          const foundClient = clientsList.find((c) => c && c.id === rawClientId.trim());
          if (!foundClient) {
            return res.status(400).json({ error: 'Wybrany zamawiający nie istnieje w bazie.', field: 'clientId' });
          }
          allowedUpdates.clientId = foundClient.id;
          resolvedPatchClient = foundClient;
        }
      }

      const prevStatus = project.status;
      const hasExplicitStartDate =
        Object.prototype.hasOwnProperty.call(patch, 'startDate') &&
        patch.startDate !== undefined &&
        patch.startDate !== null &&
        String(patch.startDate).trim() !== '';
      const hasExplicitDueDate =
        Object.prototype.hasOwnProperty.call(patch, 'dueDate') &&
        patch.dueDate !== undefined &&
        patch.dueDate !== null &&
        String(patch.dueDate).trim() !== '';

      delete allowedUpdates.progress;

      for (const [key, value] of Object.entries(allowedUpdates)) {
        if (
          (key === 'companyId' ||
            key === 'ownerId' ||
            key === 'shortName' ||
            key === 'typeId' ||
            key === 'subtypeId' ||
            key === 'deliverables' ||
            key === 'clientId' ||
            key === 'contractNumber' ||
            key === 'contractDate' ||
            key === 'contractDurationDays' ||
            key === 'contractEndDate' ||
            key === 'originalDueDate' ||
            key === 'originalDurationDays' ||
            key === 'originalValueNet') &&
          value === undefined
        ) {
          delete project[key];
        } else if (
          (key === 'milestones' || key === 'valueFromMilestones') &&
          (value === null || value === undefined)
        ) {
          delete project[key];
        } else if (
          (key === 'projectValue' || key === 'projectValueGross' || key === 'budget') &&
          (value === null || value === undefined || value === '')
        ) {
          delete project[key];
          if (key === 'projectValue') {
            delete project.projectValueGross;
          }
        } else {
          project[key] = value;
        }
      }

      // Przeliczenie obowiązujących warunków umowy i aneksów wspólną funkcją
      const prevEffectiveValue = beforeFinanceSnapshot.projectValue;
      let contractTrancheWarning: string | null = null;
      const shouldRecomputeContract =
        hasContractDatePatch ||
        hasContractDurationDaysPatch ||
        hasContractEndDatePatch ||
        hasOriginalDueDatePatch ||
        hasOriginalDurationDaysPatch ||
        hasOriginalValueNetPatch ||
        hasContractAnnexesPatch ||
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'projectVatRate') ||
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'valueFromMilestones') ||
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'companyId') ||
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'dueDate') ||
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'startDate');

      if (shouldRecomputeContract) {
        const finalAnnexes = Array.isArray(project.contractAnnexes) ? project.contractAnnexes : [];
        if (finalAnnexes.length > 0) {
          // Zachowaj wartości pierwotne przy dodaniu pierwszego aneksu
          if (
            existingAnnexes.length === 0 &&
            !hasOriginalDueDatePatch &&
            !project.originalDueDate
          ) {
            const baseOrigDue = prevEffectiveContractEnd || prevContractSnapshot.dueDate;
            if (baseOrigDue && isValidContractDate(baseOrigDue)) {
              project.originalDueDate = baseOrigDue;
            }
          }
          if (
            existingAnnexes.length === 0 &&
            !hasOriginalDurationDaysPatch &&
            project.originalDurationDays === undefined &&
            project.contractDate &&
            isValidContractDate(project.contractDate) &&
            project.originalDueDate &&
            isValidContractDate(project.originalDueDate)
          ) {
            project.originalDurationDays = calculateDurationDays(
              project.contractDate,
              project.originalDueDate
            );
          } else if (
            hasOriginalDueDatePatch &&
            !hasOriginalDurationDaysPatch &&
            project.contractDate &&
            isValidContractDate(project.contractDate) &&
            project.originalDueDate &&
            isValidContractDate(project.originalDueDate)
          ) {
            project.originalDurationDays = calculateDurationDays(
              project.contractDate,
              project.originalDueDate
            );
          } else if (
            hasOriginalDurationDaysPatch &&
            !hasOriginalDueDatePatch &&
            project.contractDate &&
            isValidContractDate(project.contractDate) &&
            typeof project.originalDurationDays === 'number'
          ) {
            project.originalDueDate = calculateDueDateFromDuration(
              project.contractDate,
              project.originalDurationDays
            );
          }
          if (
            existingAnnexes.length === 0 &&
            !hasOriginalValueNetPatch &&
            project.originalValueNet === undefined &&
            typeof prevContractSnapshot.projectValue === 'number'
          ) {
            project.originalValueNet = roundMoney(prevContractSnapshot.projectValue);
          }
          const terms = computeEffectiveContractTerms(project as Project, {
            isVatExempt: targetCompany?.vatPayer === false,
          });
          project.startDate = terms.effectiveStartDate;
          project.contractEndDate = terms.effectiveDueDate;
          project.contractDurationDays = terms.effectiveDurationDays;
          project.originalDueDate = terms.originalDueDate;
          project.originalDurationDays = terms.originalDurationDays;
          if (!hasExplicitDueDate && wasDueFollowingContract) {
            project.dueDate = terms.effectiveDueDate;
          }
          if (isValidContractDate(project.startDate) && isValidContractDate(project.dueDate)) {
            project.durationDays = calculateInclusiveDurationDays(
              project.startDate,
              project.dueDate
            );
          }
          if (!project.valueFromMilestones && terms.effectiveValueNet !== undefined) {
            project.projectValue = terms.effectiveValueNet;
            project.projectValueGross = terms.effectiveValueGross;
          }
          if (terms.trancheMismatch) {
            contractTrancheWarning = terms.trancheMismatch.message;
          }
        } else if (existingAnnexes.length > 0 && hasContractAnnexesPatch) {
          // Wszystkie aneksy usunięte — przywróć pierwotne warunki umowy
          const restoreSource = {
            ...project,
            originalDueDate:
              project.originalDueDate ?? prevContractSnapshot.originalDueDate ?? prevEffectiveContractEnd ?? project.dueDate,
            originalDurationDays:
              project.originalDurationDays ?? prevContractSnapshot.originalDurationDays,
            originalValueNet:
              project.originalValueNet ?? prevContractSnapshot.originalValueNet ?? project.projectValue,
            contractAnnexes: [],
          };
          const terms = computeEffectiveContractTerms(restoreSource as Project, {
            isVatExempt: targetCompany?.vatPayer === false,
          });
          project.startDate = terms.effectiveStartDate;
          if (project.contractDate && isValidContractDate(project.contractDate)) {
            project.contractEndDate = terms.effectiveDueDate;
            project.contractDurationDays = terms.effectiveDurationDays;
          }
          if (!hasExplicitDueDate && wasDueFollowingContract) {
            project.dueDate = terms.effectiveDueDate;
          }
          if (isValidContractDate(project.startDate) && isValidContractDate(project.dueDate)) {
            project.durationDays = calculateInclusiveDurationDays(
              project.startDate,
              project.dueDate
            );
          }
          if (!project.valueFromMilestones && terms.effectiveValueNet !== undefined) {
            project.projectValue = terms.effectiveValueNet;
            project.projectValueGross = terms.effectiveValueGross;
          }
          delete project.contractAnnexes;
          delete project.originalDueDate;
          delete project.originalDurationDays;
          delete project.originalValueNet;
          if (terms.trancheMismatch) {
            contractTrancheWarning = terms.trancheMismatch.message;
          }
        } else {
          // Projekt bez aneksów
          delete project.contractAnnexes;
          if (project.contractDate && isValidContractDate(project.contractDate)) {
            const cDate = project.contractDate.trim();
            project.startDate = cDate;
            if (hasContractDurationDaysPatch && !hasContractEndDatePatch && typeof project.contractDurationDays === 'number') {
              project.contractEndDate = calculateDueDateFromDuration(cDate, project.contractDurationDays);
            } else if (hasContractEndDatePatch && !hasContractDurationDaysPatch && isValidContractDate(project.contractEndDate)) {
              project.contractDurationDays = calculateDurationDays(cDate, project.contractEndDate.trim());
            } else if (hasContractDatePatch && !hasContractEndDatePatch && !hasContractDurationDaysPatch) {
              if (isValidContractDate(project.contractEndDate) && project.contractEndDate >= cDate) {
                project.contractDurationDays = calculateDurationDays(cDate, project.contractEndDate.trim());
              } else if (typeof project.contractDurationDays === 'number' && project.contractDurationDays >= 0) {
                project.contractEndDate = calculateDueDateFromDuration(cDate, project.contractDurationDays);
              } else if (isValidContractDate(project.dueDate)) {
                project.contractEndDate = project.dueDate;
                project.contractDurationDays = calculateDurationDays(cDate, project.dueDate);
              }
            } else if (!isValidContractDate(project.contractEndDate) && isValidContractDate(project.dueDate)) {
              project.contractEndDate = project.dueDate;
              project.contractDurationDays = calculateDurationDays(cDate, project.dueDate);
            } else if (
              isValidContractDate(project.contractEndDate) &&
              typeof project.contractDurationDays !== 'number'
            ) {
              project.contractDurationDays = calculateDurationDays(cDate, project.contractEndDate.trim());
            }

            if (
              !hasExplicitDueDate &&
              isValidContractDate(project.contractEndDate) &&
              (wasDueFollowingContract || !isValidContractDate(project.dueDate))
            ) {
              project.dueDate = project.contractEndDate;
            }
            if (isValidContractDate(project.dueDate)) {
              project.durationDays = calculateInclusiveDurationDays(
                project.startDate,
                project.dueDate
              );
            }
          } else if (hasContractDatePatch) {
            delete project.contractEndDate;
            delete project.contractDurationDays;
            if (isValidContractDate(project.startDate) && isValidContractDate(project.dueDate)) {
              project.durationDays = calculateInclusiveDurationDays(
                project.startDate,
                project.dueDate
              );
            }
          } else if (isValidContractDate(project.startDate) && isValidContractDate(project.dueDate)) {
            project.durationDays = calculateInclusiveDurationDays(
              project.startDate,
              project.dueDate
            );
          }
        }
      }

      if (resolvedPatchClient === null) {
        delete project.clientId;
        delete project.clientName;
        delete project.clientNip;
        delete project.clientAddress;
        delete project.clientContactPerson;
        delete project.clientEmail;
        delete project.clientPhone;
      } else if (resolvedPatchClient) {
        applyClientCopyToProject(project, resolvedPatchClient);
      }

      if (
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'costs') ||
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'quotations')
      ) {
        const contractorsById = new Map<string, Contractor>();
        for (const ctr of contractorsList) {
          if (ctr && ctr.id) contractorsById.set(ctr.id, ctr);
        }
        if (
          Object.prototype.hasOwnProperty.call(allowedUpdates, 'costs') &&
          Array.isArray(project.costs)
        ) {
          const prevCostsById = new Map<string, any>();
          for (const prevCost of Array.isArray(beforeFinanceSnapshot.costs)
            ? beforeFinanceSnapshot.costs
            : []) {
            if (prevCost && typeof prevCost.id === 'string') {
              prevCostsById.set(prevCost.id, prevCost);
            }
          }
          const todayIso = getTodayIso();
          project.costs = project.costs.map((c: any) =>
            c && typeof c === 'object'
              ? applyCostOrderTransitions(
                  typeof c.id === 'string' ? prevCostsById.get(c.id) : undefined,
                  c,
                  contractorsById,
                  todayIso
                )
              : c
          );
        }
        if (
          Object.prototype.hasOwnProperty.call(allowedUpdates, 'quotations') &&
          Array.isArray(project.quotations)
        ) {
          for (const q of project.quotations) {
            if (q && typeof q === 'object' && typeof q.contractorId === 'string') {
              const matched = contractorsById.get(q.contractorId.trim());
              if (matched) {
                q.contractorId = matched.id;
                q.companyName = matched.name;
              }
            }
          }
        }
      }

      if (typeof project.ownerId === 'string' && project.ownerId) {
        if (!Array.isArray(project.memberIds)) {
          project.memberIds = [project.ownerId];
        } else if (!project.memberIds.includes(project.ownerId)) {
          project.memberIds.push(project.ownerId);
        }
      }

      if (deliverablesChangedSummary) {
        if (!Array.isArray(appState.activityLogs)) {
          appState.activityLogs = [];
        }
        const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
        const itemSummary =
          deliverablesChangedSummary.itemDetails.length > 0
            ? `${deliverablesChangedSummary.itemDetails.join('; ')}. `
            : '';
        appState.activityLogs.unshift({
          id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
          projectId: project.id,
          userId: caller.id,
          action: `${actorName} zaktualizował elementy do odbioru w projekcie [${project.key}] (Wykonano ${deliverablesChangedSummary.nextDone} z ${deliverablesChangedSummary.nextTotal}, egz. ${deliverablesChangedSummary.nextCopiesDone}/${deliverablesChangedSummary.nextCopiesTotal})`,
          timestamp: new Date().toISOString(),
          details: `${itemSummary}Poprzednio: ${deliverablesChangedSummary.prevDone} z ${deliverablesChangedSummary.prevTotal} (${deliverablesChangedSummary.prevCopiesDone}/${deliverablesChangedSummary.prevCopiesTotal} egz.).`,
        });
        if (appState.activityLogs.length > 500) {
          appState.activityLogs = appState.activityLogs.slice(0, 500);
        }
      }

      const patchNowIso = new Date().toISOString();
      const timezone = settingsService.getEffectiveReminderSettings().timezone;
      const todayIsoForActivation = getTodayIsoInTimezone(timezone);
      const prevTasksBeforeSync = Array.isArray(appState.tasks) ? structuredClone(appState.tasks) : appState.tasks;
      const prevProjectRevBeforeSync = project.revision;
      const prevAppRevBeforeSync = appState.revision || 0;
      const prevCostsBeforeSync = Array.isArray(project.costs) ? structuredClone(project.costs) : project.costs;
      const prevQuotesBeforeSync = Array.isArray(project.quotations) ? structuredClone(project.quotations) : project.quotations;
      const prevTranchesBeforeSync = Array.isArray(project.paymentTranches) ? structuredClone(project.paymentTranches) : project.paymentTranches;

      let patchWarnings: string[] = [];
      if (
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'paymentTranches') &&
        Array.isArray(project.paymentTranches)
      ) {
        const skipRes = applyTrancheSkipTransitions({
          prevTranches: beforeFinanceSnapshot.paymentTranches,
          nextTranches: project.paymentTranches,
          actorId: caller.id,
          nowIso: patchNowIso,
        });
        project.paymentTranches = skipRes.tranches;
        patchWarnings = collectSkippedTrancheWarnings(
          skipRes.newlySkipped,
          project.deliverables
        );
        if (skipRes.newlySkipped.length > 0 || skipRes.unskipped.length > 0) {
          if (!Array.isArray(appState.activityLogs)) {
            appState.activityLogs = [];
          }
          const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
          for (const st of skipRes.newlySkipped) {
            appState.activityLogs.unshift({
              id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
              projectId: project.id,
              userId: caller.id,
              action: `${actorName} pominął transzę płatności "${st.title}" w projekcie [${project.key}] (${Number(st.amountNet || 0).toFixed(2)} zł netto)`,
              timestamp: patchNowIso,
              ...(st.skipReason ? { details: `Powód: ${st.skipReason}` } : {}),
            });
          }
          for (const ut of skipRes.unskipped) {
            appState.activityLogs.unshift({
              id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
              projectId: project.id,
              userId: caller.id,
              action: `${actorName} cofnął pominięcie transzy płatności "${ut.title}" w projekcie [${project.key}]`,
              timestamp: patchNowIso,
            });
          }
          if (appState.activityLogs.length > 500) {
            appState.activityLogs = appState.activityLogs.slice(0, 500);
          }
        }
      }
      if (
        contractTrancheWarning &&
        prevEffectiveValue !== project.projectValue &&
        !patchWarnings.includes(contractTrancheWarning)
      ) {
        patchWarnings.push(contractTrancheWarning);
      }

      let syncAffectedTaskIds = new Set<string>();
      const financeArraysChanged =
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'costs') ||
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'quotations') ||
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'paymentTranches');
      if (financeArraysChanged) {
        const syncRes = synchronizeProjectPayments(appState, project, {
          source: 'project_patch',
          prevProject: beforeFinanceSnapshot,
          todayIso: todayIsoForActivation,
          nowIso: patchNowIso,
        });
        syncAffectedTaskIds = syncRes.changedTaskIds;
      }

      recomputeProjectProgress(appState, project.id, {
        weighting: settingsService.getEffectiveProgressWeighting(),
        taskStatuses: appState.variables?.taskStatuses,
      });

      if (prevStatus === 'waiting' && project.status === 'active') {
        const manualAct = activateWaitingProject(project, todayIsoForActivation, {
          nowIso: patchNowIso,
          forceManual: true,
          preserveExplicitDates: hasExplicitStartDate || hasExplicitDueDate,
        });
        if (manualAct.activated) {
          if (!Array.isArray(appState.activityLogs)) {
            appState.activityLogs = [];
          }
          const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
          appState.activityLogs.unshift({
            id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
            projectId: project.id,
            userId: caller.id,
            action: `${actorName} rozpoczął projekt [${project.key || project.id}] (Oczekujący → Aktywny, termin ${manualAct.startDate}–${manualAct.dueDate})`,
            timestamp: patchNowIso,
          });
          if (appState.activityLogs.length > 500) {
            appState.activityLogs = appState.activityLogs.slice(0, 500);
          }
        }
      } else if (project.status === 'waiting') {
        const autoAct = activateWaitingProject(project, todayIsoForActivation, {
          nowIso: patchNowIso,
        });
        if (autoAct.activated) {
          if (!Array.isArray(appState.activityLogs)) {
            appState.activityLogs = [];
          }
          const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
          appState.activityLogs.unshift({
            id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
            projectId: project.id,
            userId: caller.id,
            action: `${actorName} uruchomił projekt [${project.key || project.id}] po przekroczeniu 1% postępu (Oczekujący → Aktywny, termin ${autoAct.startDate}–${autoAct.dueDate})`,
            timestamp: patchNowIso,
          });
          if (appState.activityLogs.length > 500) {
            appState.activityLogs = appState.activityLogs.slice(0, 500);
          }
        }
      }

      let newRev: number;
      try {
        project.revision = (project.revision || 1) + 1;
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        project.costs = prevCostsBeforeSync;
        project.quotations = prevQuotesBeforeSync;
        project.paymentTranches = prevTranchesBeforeSync;
        project.contractNumber = prevContractSnapshot.contractNumber;
        project.contractDate = prevContractSnapshot.contractDate;
        project.contractDurationDays = prevContractSnapshot.contractDurationDays;
        project.contractEndDate = prevContractSnapshot.contractEndDate;
        project.originalDueDate = prevContractSnapshot.originalDueDate;
        project.originalDurationDays = prevContractSnapshot.originalDurationDays;
        project.originalValueNet = prevContractSnapshot.originalValueNet;
        project.contractAnnexes = prevContractSnapshot.contractAnnexes;
        project.startDate = prevContractSnapshot.startDate;
        project.dueDate = prevContractSnapshot.dueDate;
        project.durationDays = prevContractSnapshot.durationDays;
        project.projectValue = prevContractSnapshot.projectValue;
        project.projectValueGross = prevContractSnapshot.projectValueGross;
        project.revision = prevProjectRevBeforeSync;
        appState.tasks = prevTasksBeforeSync;
        appState.revision = prevAppRevBeforeSync;
        throw saveErr;
      }

      const affectedTasks =
        syncAffectedTaskIds.size > 0
          ? (appState.tasks || []).filter((t: any) => t && syncAffectedTaskIds.has(t.id))
          : [];

      const financeAuditDetails = buildFinanceAuditDetails(beforeFinanceSnapshot, project);
      if (financeAuditDetails) {
        await stateStore.securityLogger
          .record('finance_changed', {
            userId: caller.id,
            ip: getClientIp(req),
            userAgent: (req.headers['user-agent'] || '').slice(0, 100),
            details: financeAuditDetails,
          })
          .catch(() => {});
      }

      res.json({
        success: true,
        project: filterProjectForUser(project, caller, permConfig),
        ...(affectedTasks.length > 0 ? { affectedTasks } : {}),
        ...(patchWarnings.length > 0 ? { warnings: patchWarnings } : {}),
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd aktualizacji projektu:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // PATCH /api/projects/:id/deliverables/:deliverableId — szybka aktualizacja postępu wykonania elementu lub podkategorii
  app.patch('/api/projects/:id/deliverables/:deliverableId', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const caller = (req as any).user;
      if (!canWrite(caller, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do modyfikacji elementów do odbioru.' });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({ error: 'Treść żądania musi być obiektem JSON.' });
      }

      const allowedKeys = new Set(['doneCopies', 'subitemId', 'expectedRevision']);
      for (const key of Object.keys(req.body)) {
        if (!allowedKeys.has(key)) {
          return res.status(400).json({
            error: `Nieznane pole "${key}" w żądaniu aktualizacji elementu do odbioru.`,
            field: key,
          });
        }
      }

      const { id, deliverableId } = req.params;
      const project = (appState.projects || []).find((p: any) => p.id === id);
      if (!project) {
        return res.status(404).json({ error: `Projekt o ID "${id}" nie został znaleziony.` });
      }

      if (!can(caller, 'projects.edit', project, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do edycji tego projektu.' });
      }

      const body = req.body as Record<string, unknown>;
      const rawIfMatch =
        req.headers['if-match'] ||
        (body.expectedRevision !== undefined ? String(body.expectedRevision) : null);
      if (rawIfMatch) {
        const cleanMatch = String(rawIfMatch).replace(/["W\/]/g, '').trim();
        const currentRev = String(project.revision !== undefined ? project.revision : 1);
        if (cleanMatch !== '*' && cleanMatch !== currentRev) {
          return res.status(409).json({
            error: 'Konflikt wersji projektu (został zmodyfikowany przez innego użytkownika).',
            currentProject: filterProjectForUser(project, caller, permConfig),
            revision: appState.revision,
          });
        }
      }

      if (
        typeof body.doneCopies !== 'number' ||
        !Number.isInteger(body.doneCopies) ||
        body.doneCopies < 0
      ) {
        return res.status(400).json({
          error: 'Pole doneCopies musi być nieujemną liczbą całkowitą.',
          field: 'doneCopies',
        });
      }

      let subitemId: string | undefined;
      if (body.subitemId !== undefined && body.subitemId !== null) {
        if (typeof body.subitemId !== 'string' || !body.subitemId.trim()) {
          return res.status(400).json({
            error: 'Pole subitemId musi być niepustym tekstem.',
            field: 'subitemId',
          });
        }
        subitemId = body.subitemId.trim();
      }

      const nowIso = new Date().toISOString();
      const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
      const quickResult = applyQuickDeliverableProgress({
        existingDeliverables: Array.isArray(project.deliverables) ? project.deliverables : [],
        deliverableId,
        ...(subitemId !== undefined ? { subitemId } : {}),
        doneCopies: body.doneCopies,
        actorName,
        nowIso,
      });

      if (!quickResult.ok) {
        return res.status(quickResult.status).json({
          error: quickResult.error,
          ...(quickResult.field ? { field: quickResult.field } : {}),
        });
      }

      project.deliverables = quickResult.deliverables;

      if (!Array.isArray(appState.activityLogs)) {
        appState.activityLogs = [];
      }
      if (
        quickResult.prevDoneCopies !== quickResult.nextDoneCopies ||
        quickResult.prevCopies !== quickResult.nextCopies
      ) {
        appState.activityLogs.unshift({
          id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
          projectId: project.id,
          userId: caller.id,
          action: `${actorName} zaktualizował element do odbioru "${quickResult.targetName}" w projekcie [${project.key}] (wykonano ${quickResult.nextDoneCopies} z ${quickResult.nextCopies})`,
          timestamp: nowIso,
          details: `Poprzednio: ${quickResult.prevDoneCopies} z ${quickResult.prevCopies}.`,
        });
        if (appState.activityLogs.length > 500) {
          appState.activityLogs = appState.activityLogs.slice(0, 500);
        }
      }

      project.revision = (project.revision || 1) + 1;
      const newRev = stateStore.bumpStateRevision();
      await stateStore.saveStateAtomicAsync();

      res.json({
        success: true,
        project: filterProjectForUser(project, caller, permConfig),
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd aktualizacji elementu do odbioru projektu:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // DELETE /api/projects/:id
  app.delete('/api/projects/:id', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const caller = (req as any).user;
      const hasPotentialDelete =
        can(caller, 'projects.delete', undefined, permConfig) ||
        canUserUseCompanyPermission(caller, 'projects.delete', permConfig);
      if (!hasPotentialDelete) {
        return res.status(403).json({
          error: 'Brak uprawnień do usuwania projektów.',
        });
      }
      const { id } = req.params;

      const projectIndex = (appState.projects || []).findIndex((p: any) => p.id === id);
      if (projectIndex === -1) {
        return res.status(404).json({ error: `Projekt o ID "${id}" nie istnieje.` });
      }

      const project = appState.projects[projectIndex];
      if (!can(caller, 'projects.delete', project, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do usunięcia tego projektu.',
        });
      }
      const retentionDays = settingsService.getEffectiveTrashRetentionDays();
      const { trashEntry } = moveProjectToTrash(appState, project, caller, retentionDays, Date.now());

      const newRev = stateStore.bumpStateRevision();
      await stateStore.saveStateAtomicAsync();

      res.json({ success: true, revision: newRev, trashId: trashEntry.id });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd usuwania projektu:', err);
      res.status(500).json({ error: err.message });
    }
  });
}
