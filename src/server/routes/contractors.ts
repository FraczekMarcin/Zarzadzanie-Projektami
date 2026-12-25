import crypto from 'crypto';
import express from 'express';
import type { Contractor } from '../../types/index.js';
import { canAccessProject, filterProjectForUser, hasForbiddenKeys } from '../../utils/access.js';
import {
  CONTRACTOR_LIMITS,
  buildContractorDetailWithOrders,
  buildContractorOrdersFeed,
  buildContractorScheduleItems,
  buildContractorSummaryList,
  canEditContractor,
  canEditContractorsModule,
  canViewContractor,
  canViewContractorsModule,
  findContractorUsage,
  isValidIsoCalendarDate,
  mergeContractorsInState,
  parseContractorsCsv,
  syncContractorCopiesInState,
  validateBlockingTaskIdsForOrder,
  validateContractorOrderPatch,
  validateContractorPayload,
} from '../../utils/contractors.js';
import { extractOrderEditableValues } from '../../utils/projectWriteQueue.js';
import { can } from '../../utils/permissions.js';
import {
  getContractorOrderLockErrorMessage,
  isContractorOrderLocked,
} from '../../utils/taskReschedule.js';
import type { ContractorReminderService } from '../contractorReminders.js';
import { logger } from '../logger.js';
import { getClientIp, SecurityContext } from '../security.js';
import { SessionStore } from '../sessions.js';
import { DISK_FULL_ERROR_MESSAGE, isDiskFullError, StateStore } from '../state.js';
import { synchronizeProjectPayments } from '../paymentSync.js';
import { buildFinanceAuditDetails } from './projects.js';

const MAX_CSV_IMPORT_LENGTH = 2 * 1024 * 1024;

function redactOrderForCaller(
  cost: Record<string, any>,
  projectId: string,
  projectRevision: number,
  canSeeFinance: boolean
): Record<string, any> {
  const responseOrder: Record<string, any> = {
    ...cost,
    projectId,
    costId: cost.id,
    projectRevision,
  };
  if (!canSeeFinance) {
    delete responseOrder.amountNet;
    delete responseOrder.amountGross;
    delete responseOrder.vatRate;
    delete responseOrder.invoiceNumber;
  }
  return responseOrder;
}

export function registerContractorRoutes(
  app: express.Express,
  deps: {
    stateStore: StateStore;
    sessionStore: SessionStore;
    security: SecurityContext;
    contractorReminderService?: ContractorReminderService;
  }
): void {
  const { stateStore, sessionStore, security, contractorReminderService } = deps;
  const { requireAuth } = sessionStore;
  const { securityLogger } = stateStore;
  const { directoryBulkOpLimiter } = security;

  const checkDirectoryBulkLimit = (callerId: string, res: express.Response): boolean => {
    const limitCheck = directoryBulkOpLimiter.hit(callerId);
    if (!limitCheck.allowed) {
      res.setHeader('Retry-After', limitCheck.retryAfterSeconds.toString());
      res.status(429).json({
        error: 'Przekroczono limit operacji importu i scalania zamawiających oraz kontrahentów (maks. 30 łącznie na godzinę). Spróbuj ponownie później.',
        retryAfter: limitCheck.retryAfterSeconds,
      });
      return false;
    }
    return true;
  };

  // GET /api/contractors
  app.get('/api/contractors', requireAuth, (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!canViewContractorsModule(caller, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do przeglądania kontrahentów.',
        });
      }

      const activeOnly = req.query.activeOnly === 'true' || req.query.activeOnly === '1';
      const categoryId =
        typeof req.query.categoryId === 'string' && req.query.categoryId.trim()
          ? req.query.categoryId.trim()
          : '';

      let list = buildContractorSummaryList(appState, caller, permConfig);
      if (activeOnly) {
        list = list.filter((c) => c.isActive !== false);
      }
      if (categoryId) {
        list = list.filter((c) => Array.isArray(c.categoryIds) && c.categoryIds.includes(categoryId));
      }

      return res.json({ contractors: list, total: list.length });
    } catch (err: any) {
      logger.error('[Contractors] Błąd pobierania listy kontrahentów:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się pobrać listy kontrahentów.' });
    }
  });

  // GET /api/contractors/orders (przed /:id)
  app.get('/api/contractors/orders', requireAuth, (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!canViewContractorsModule(caller, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do przeglądania zamówień kontrahentów.',
        });
      }

      const feed = buildContractorOrdersFeed(appState, caller, permConfig);
      return res.json(feed);
    } catch (err: any) {
      logger.error('[Contractors] Błąd pobierania listy zamówień kontrahentów:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się pobrać zamówień kontrahentów.' });
    }
  });

  // GET /api/contractors/schedule (przed /:id) — wyliczane terminy zamówień do harmonogramu (P169)
  app.get('/api/contractors/schedule', requireAuth, (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!canViewContractorsModule(caller, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do przeglądania terminów kontrahentów.',
        });
      }

      const rawProjectId = typeof req.query.projectId === 'string' ? req.query.projectId.trim() : '';
      if (rawProjectId) {
        const projectsList: any[] = Array.isArray(appState.projects) ? appState.projects : [];
        const targetProject = projectsList.find((p) => p && p.id === rawProjectId);
        if (!targetProject) {
          return res.status(404).json({
            error: `Projekt o ID "${rawProjectId}" nie został znaleziony.`,
          });
        }
        if (!canAccessProject(caller, targetProject, permConfig)) {
          return res.status(403).json({
            error: 'Brak uprawnień do przeglądania terminów kontrahentów w tym projekcie.',
          });
        }
      }

      const schedule = buildContractorScheduleItems(appState, caller, permConfig, {
        ...(rawProjectId ? { projectId: rawProjectId } : {}),
      });
      return res.json(schedule);
    } catch (err: any) {
      logger.error('[Contractors] Błąd pobierania terminów kontrahentów do harmonogramu:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się pobrać terminów kontrahentów do harmonogramu.' });
    }
  });

  // POST /api/contractors/import (przed /:id)
  app.post('/api/contractors/import', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!canEditContractorsModule(caller, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do importu kontrahentów.',
        });
      }
      if (!checkDirectoryBulkLimit(caller.id, res)) {
        return;
      }
      if (hasForbiddenKeys(req.body)) {
        return res
          .status(400)
          .json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const csvText = typeof req.body?.csvText === 'string' ? req.body.csvText : '';
      const dryRun = Boolean(req.body?.dryRun);
      if (!csvText.trim()) {
        return res.status(400).json({ error: 'Przekaż zawartość pliku CSV do zaimportowania.' });
      }
      if (csvText.length > MAX_CSV_IMPORT_LENGTH) {
        return res.status(400).json({ error: 'Plik CSV jest zbyt duży (maks. 2 MB).' });
      }

      const existingContractors: Contractor[] = Array.isArray(appState.contractors)
        ? appState.contractors
        : [];
      const parsed = parseContractorsCsv(
        csvText,
        existingContractors,
        appState.variables?.contractorCategories
      );

      if (dryRun) {
        return res.json({
          success: true,
          dryRun: true,
          delimiter: parsed.delimiter,
          totalRows: parsed.rows.length,
          validCount: parsed.validPayloads.length,
          errorCount: parsed.errors.length,
          rows: parsed.rows,
          errors: parsed.errors,
        });
      }

      if (existingContractors.length + parsed.validPayloads.length > CONTRACTOR_LIMITS.maxContractors) {
        return res.status(400).json({
          error: `Import przekracza maksymalny limit ${CONTRACTOR_LIMITS.maxContractors} kontrahentów w bazie.`,
        });
      }

      const nowIso = new Date().toISOString();
      const created: Contractor[] = parsed.validPayloads.map((payload) => ({
        id: `ctr-${crypto.randomUUID().slice(0, 12)}`,
        name: payload.name,
        categoryIds: payload.categoryIds,
        ...(payload.nip ? { nip: payload.nip } : {}),
        ...(payload.address ? { address: payload.address } : {}),
        ...(payload.contactPerson ? { contactPerson: payload.contactPerson } : {}),
        ...(payload.email ? { email: payload.email } : {}),
        ...(payload.phone ? { phone: payload.phone } : {}),
        ...(payload.notes ? { notes: payload.notes } : {}),
        isActive: true,
        reminders: { enabled: true, daysBefore: [3, 1, 0], includeOverdue: true },
        createdAt: nowIso,
        updatedAt: nowIso,
      }));

      let newRev = appState.revision || 0;
      if (created.length > 0) {
        const prevContractors = [...existingContractors];
        const prevRev = appState.revision || 0;
        try {
          existingContractors.push(...created);
          appState.contractors = existingContractors;
          newRev = stateStore.bumpStateRevision();
          await stateStore.saveStateAtomicAsync();
        } catch (saveErr) {
          appState.contractors = prevContractors;
          appState.revision = prevRev;
          throw saveErr;
        }

        await securityLogger
          .record('contractor_created', {
            userId: caller.id,
            ip: getClientIp(req),
            userAgent: (req.headers['user-agent'] || '').slice(0, 100),
            details: {
              source: 'csv_import',
              importedCount: created.length,
              errorCount: parsed.errors.length,
            },
          })
          .catch(() => {});
      }

      return res.status(created.length > 0 ? 201 : 200).json({
        success: true,
        dryRun: false,
        importedCount: created.length,
        errorCount: parsed.errors.length,
        errors: parsed.errors,
        contractors: created,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Contractors] Błąd importu CSV kontrahentów:', err?.message || err);
      return res.status(500).json({ error: err?.message || 'Nie udało się zaimportować kontrahentów.' });
    }
  });

  // POST /api/contractors/merge (przed /:id)
  app.post('/api/contractors/merge', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!canEditContractorsModule(caller, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do scalania kontrahentów.',
        });
      }
      if (!checkDirectoryBulkLimit(caller.id, res)) {
        return;
      }
      if (hasForbiddenKeys(req.body)) {
        return res
          .status(400)
          .json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const sourceId = typeof req.body?.sourceId === 'string' ? req.body.sourceId.trim() : '';
      const targetId = typeof req.body?.targetId === 'string' ? req.body.targetId.trim() : '';

      const existingContractors: Contractor[] = Array.isArray(appState.contractors)
        ? appState.contractors
        : [];
      const sourceExists = sourceId && existingContractors.some((c) => c && c.id === sourceId);
      const targetExists = targetId && existingContractors.some((c) => c && c.id === targetId);

      if (sourceExists && !canEditContractor(caller, appState, sourceId, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do edycji kontrahenta źródłowego.',
        });
      }
      if (targetExists && !canEditContractor(caller, appState, targetId, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do edycji kontrahenta docelowego.',
        });
      }

      const prevContractors = structuredClone(appState.contractors || []);
      const prevProjects = structuredClone(appState.projects || []);
      const prevTrash = structuredClone(appState.trash || []);
      const prevTenders = structuredClone(appState.tenders || []);
      const prevRev = appState.revision || 0;

      const mergeRes = mergeContractorsInState(appState, sourceId, targetId);
      if (!mergeRes.ok) {
        return res.status(mergeRes.status).json({ error: mergeRes.error });
      }

      let newRev: number;
      try {
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        appState.contractors = prevContractors;
        appState.projects = prevProjects;
        appState.trash = prevTrash;
        appState.tenders = prevTenders;
        appState.revision = prevRev;
        throw saveErr;
      }

      await securityLogger
        .record('contractor_merged', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: {
            sourceId: mergeRes.source.id,
            sourceName: mergeRes.source.name,
            targetId: mergeRes.target.id,
            targetName: mergeRes.target.name,
            costsMoved: mergeRes.costsMoved,
            quotationsMoved: mergeRes.quotationsMoved,
            trashMoved: mergeRes.trashMoved,
            tendersMoved: mergeRes.tendersMoved,
          },
        })
        .catch(() => {});

      return res.json({
        success: true,
        target: mergeRes.target,
        merged: {
          sourceId: mergeRes.source.id,
          sourceName: mergeRes.source.name,
          targetId: mergeRes.target.id,
          targetName: mergeRes.target.name,
          costsMoved: mergeRes.costsMoved,
          quotationsMoved: mergeRes.quotationsMoved,
          trashMoved: mergeRes.trashMoved,
          tendersMoved: mergeRes.tendersMoved,
        },
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Contractors] Błąd scalania kontrahentów:', err?.message || err);
      return res
        .status(500)
        .json({ error: err?.message || 'Nie udało się scalić kontrahentów.' });
    }
  });

  // PATCH /api/contractors/orders/:projectId/:costId (przed /:id)
  app.patch('/api/contractors/orders/:projectId/:costId', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (hasForbiddenKeys(req.body)) {
        return res
          .status(400)
          .json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const projects: any[] = Array.isArray(appState.projects) ? appState.projects : [];
      const project = projects.find((p) => p && p.id === req.params.projectId);
      if (!project) {
        return res
          .status(404)
          .json({ error: `Projekt o ID "${req.params.projectId}" nie został znaleziony.` });
      }

      const canEditProjectFinance = can(caller, 'finance.edit', project, permConfig);
      const canEditProjectContractors = can(
        caller,
        'contractors.edit',
        { type: 'contractor', companyId: project.companyId },
        permConfig
      );
      if (!canEditProjectFinance && !canEditProjectContractors) {
        return res.status(403).json({
          error: 'Brak uprawnień do edycji realizacji zamówienia w tym projekcie.',
        });
      }

      const costs: any[] = Array.isArray(project.costs) ? project.costs : [];
      const costIndex = costs.findIndex((c) => c && c.id === req.params.costId);
      if (costIndex === -1) {
        return res
          .status(404)
          .json({ error: `Pozycja kosztu (zamówienie) o ID "${req.params.costId}" nie została znaleziona.` });
      }

      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? { ...req.body }
        : req.body;
      const expectedRev =
        body && typeof body === 'object' && !Array.isArray(body) ? body.expectedRevision : undefined;
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        delete body.expectedRevision;
      }

      const existingCost = costs[costIndex];
      const rawIfMatch =
        req.headers['if-match'] || (expectedRev !== undefined ? String(expectedRev) : null);
      if (rawIfMatch) {
        const cleanMatch = String(rawIfMatch).replace(/["W\/]/g, '').trim();
        const currentRevNum = project.revision !== undefined ? project.revision : 1;
        const currentRev = String(currentRevNum);
        if (cleanMatch !== '*' && cleanMatch !== currentRev) {
          const canSeeFinanceOnConflict = can(caller, 'finance.view', project, permConfig);
          const requestedKeys =
            body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
          return res.status(409).json({
            error: 'Konflikt wersji projektu (został zmodyfikowany przez innego użytkownika).',
            projectRevision: currentRevNum,
            revision: appState.revision,
            currentValues: extractOrderEditableValues(existingCost, requestedKeys),
            currentOrder: redactOrderForCaller(
              existingCost,
              project.id,
              currentRevNum,
              canSeeFinanceOnConflict
            ),
          });
        }
      }

      const validation = validateContractorOrderPatch(body, {
        existingCost,
        contractors: Array.isArray(appState.contractors) ? appState.contractors : [],
        projectTasks: (appState.tasks || []).filter((t: any) => t && t.projectId === project.id),
      });
      if (!validation.ok) {
        return res.status(validation.status).json({
          error: validation.error,
          ...(validation.field ? { field: validation.field } : {}),
        });
      }

      const nextContractorId = validation.updatedCost.contractorId;
      if (
        nextContractorId &&
        nextContractorId !== existingCost.contractorId &&
        caller.role !== 'admin' &&
        !canViewContractor(caller, appState, nextContractorId, permConfig)
      ) {
        return res.status(403).json({
          error: 'Brak uprawnień do przypisania tego kontrahenta.',
          field: 'contractorId',
        });
      }

      const beforeFinanceSnapshot = {
        id: project.id,
        key: project.key,
        budget: project.budget,
        projectValue: project.projectValue,
        projectValueGross: project.projectValueGross,
        projectVatRate: project.projectVatRate,
        isBaseContractPaid: project.isBaseContractPaid,
        valueFromMilestones: project.valueFromMilestones,
        quotations: Array.isArray(project.quotations) ? structuredClone(project.quotations) : project.quotations,
        costs: Array.isArray(project.costs) ? structuredClone(project.costs) : project.costs,
        paymentTranches: Array.isArray(project.paymentTranches)
          ? structuredClone(project.paymentTranches)
          : project.paymentTranches,
        milestones: Array.isArray(project.milestones) ? structuredClone(project.milestones) : project.milestones,
      };

      const prevCosts = structuredClone(project.costs || []);
      const prevQuotes = Array.isArray(project.quotations)
        ? structuredClone(project.quotations)
        : project.quotations;
      const prevTasks = Array.isArray(appState.tasks)
        ? structuredClone(appState.tasks)
        : appState.tasks;
      const prevProjectRev = project.revision;
      const prevRev = appState.revision || 0;
      const explicitOrderStatusCostIds =
        body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'orderStatus')
          ? new Set<string>([validation.updatedCost.id])
          : undefined;

      let newRev: number;
      let syncChangedTaskIds = new Set<string>();
      let didChange = validation.changed;
      try {
        costs[costIndex] = validation.updatedCost;
        project.costs = costs;
        const syncRes = synchronizeProjectPayments(appState, project, {
          source: 'contractor_order',
          prevProject: beforeFinanceSnapshot,
          explicitOrderStatusCostIds,
        });
        syncChangedTaskIds = syncRes.changedTaskIds;
        didChange = didChange || syncRes.projectChanged || syncChangedTaskIds.size > 0;
        if (didChange) {
          project.revision = (project.revision || 1) + 1;
          newRev = stateStore.bumpStateRevision();
          await stateStore.saveStateAtomicAsync();
        } else {
          newRev = appState.revision || 0;
        }
      } catch (saveErr) {
        project.costs = prevCosts;
        project.quotations = prevQuotes;
        appState.tasks = prevTasks;
        project.revision = prevProjectRev;
        appState.revision = prevRev;
        throw saveErr;
      }

      if (didChange) {
        const auditDetails = buildFinanceAuditDetails(beforeFinanceSnapshot, project);
        if (auditDetails) {
          await securityLogger
            .record('finance_changed', {
              userId: caller.id,
              ip: getClientIp(req),
              userAgent: (req.headers['user-agent'] || '').slice(0, 100),
              details: {
                ...auditDetails,
                source: 'contractor_order_patch',
                costId: validation.updatedCost.id,
                contractorId: validation.updatedCost.contractorId ?? null,
              },
            })
            .catch(() => {});
        }
      }

      const affectedTasks =
        syncChangedTaskIds.size > 0
          ? (appState.tasks || []).filter((t: any) => t && syncChangedTaskIds.has(t.id))
          : [];
      const canSeeFinance = can(caller, 'finance.view', project, permConfig);
      const nextProjectRevision = project.revision !== undefined ? project.revision : 1;
      const latestCost = costs[costIndex] || validation.updatedCost;
      const responseOrder = redactOrderForCaller(
        latestCost,
        project.id,
        nextProjectRevision,
        canSeeFinance
      );

      return res.json({
        success: true,
        order: responseOrder,
        ...(affectedTasks.length > 0 ? { affectedTasks } : {}),
        projectRevision: nextProjectRevision,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Contractors] Błąd aktualizacji zamówienia kontrahenta:', err?.message || err);
      return res
        .status(500)
        .json({ error: err?.message || 'Nie udało się zaktualizować zamówienia kontrahenta.' });
    }
  });

  // PATCH /api/contractors/schedule/:projectId/:costId (P170 — edycja terminów zamówienia/wyceny z harmonogramu)
  const SCHEDULE_PATCH_ALLOWED_KEYS = new Set([
    'kind',
    'orderedAt',
    'deliveryDueDate',
    'deliveredAt',
    'dueDate',
    'blockingTaskIds',
    'expectedRevision',
  ]);
  const SCHEDULE_PATCH_ALLOWED_KINDS = new Set([
    'execution',
    'delivered',
    'payment_due',
    'quotation_due',
  ]);

  app.patch('/api/contractors/schedule/:projectId/:costId', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (hasForbiddenKeys(req.body)) {
        return res
          .status(400)
          .json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res
          .status(400)
          .json({ error: 'Nieprawidłowy format danych aktualizacji terminu.' });
      }

      const body = req.body as Record<string, any>;
      for (const key of Object.keys(body)) {
        if (!SCHEDULE_PATCH_ALLOWED_KEYS.has(key)) {
          return res.status(400).json({
            error: `Pole "${key}" nie może być modyfikowane w harmonogramie kontrahentów.`,
            field: key,
          });
        }
      }

      const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
      if (!SCHEDULE_PATCH_ALLOWED_KINDS.has(kind)) {
        return res.status(400).json({
          error: 'Nieprawidłowy typ pozycji harmonogramu (kind).',
          field: 'kind',
        });
      }

      const projects: any[] = Array.isArray(appState.projects) ? appState.projects : [];
      const project = projects.find((p) => p && p.id === req.params.projectId);
      if (!project) {
        return res
          .status(404)
          .json({ error: `Projekt o ID "${req.params.projectId}" nie został znaleziony.` });
      }

      const canEditProjectFinance = can(caller, 'finance.edit', project, permConfig);
      const canEditProjectContractors = can(
        caller,
        'contractors.edit',
        { type: 'contractor', companyId: project.companyId },
        permConfig
      );
      const isPaymentKind = kind === 'payment_due' || kind === 'quotation_due';

      if (caller.role !== 'admin' && !canAccessProject(caller, project, permConfig)) {
        return res.status(403).json({
          error: 'Brak dostępu do tego projektu.',
        });
      }

      if (isPaymentKind) {
        if (!canEditProjectFinance) {
          return res.status(403).json({
            error: 'Brak uprawnień do edycji terminu płatności w tym projekcie.',
          });
        }
      } else if (!canEditProjectFinance && !canEditProjectContractors) {
        return res.status(403).json({
          error: 'Brak uprawnień do edycji terminu realizacji zamówienia w tym projekcie.',
        });
      }

      const costs: any[] = Array.isArray(project.costs) ? project.costs : [];
      const costIndex = costs.findIndex((c) => c && c.id === req.params.costId);
      if (costIndex === -1) {
        return res
          .status(404)
          .json({ error: `Zamówienie o ID "${req.params.costId}" nie zostało znalezione.` });
      }

      const existingCost = costs[costIndex];
      const quotations: any[] = Array.isArray(project.quotations) ? project.quotations : [];
      const linkedQuoteIndex = quotations.findIndex(
        (q) =>
          q &&
          ((typeof existingCost.sourceQuotationId === 'string' &&
            existingCost.sourceQuotationId.trim() &&
            q.id === existingCost.sourceQuotationId.trim()) ||
            (typeof q.linkedCostId === 'string' && q.linkedCostId.trim() === existingCost.id))
      );
      const linkedQuote = linkedQuoteIndex >= 0 ? quotations[linkedQuoteIndex] : undefined;

      const rawIfMatch =
        req.headers['if-match'] ||
        (body.expectedRevision !== undefined ? String(body.expectedRevision) : null);
      if (rawIfMatch) {
        const cleanMatch = String(rawIfMatch).replace(/["W\/]/g, '').trim();
        const currentRevNum = project.revision !== undefined ? project.revision : 1;
        const currentRev = String(currentRevNum);
        if (cleanMatch !== '*' && cleanMatch !== currentRev) {
          const canSeeFinanceOnConflict = can(caller, 'finance.view', project, permConfig);
          return res.status(409).json({
            error: 'Konflikt wersji projektu (został zmodyfikowany przez innego użytkownika).',
            projectRevision: currentRevNum,
            revision: appState.revision,
            currentOrder: redactOrderForCaller(
              existingCost,
              project.id,
              currentRevNum,
              canSeeFinanceOnConflict
            ),
          });
        }
      }

      const isPaid = Boolean(
        existingCost.isPaid === true ||
          existingCost.status === 'paid' ||
          linkedQuote?.isPaid === true
      );
      const lockReason = isContractorOrderLocked({
        orderStatus: existingCost.orderStatus,
        isPaid,
        status: existingCost.status,
      });

      const hasProp = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
      const parseOptionalDate = (
        rawVal: unknown,
        field: string,
        label: string
      ): { ok: true; value: string | undefined } | { ok: false; error: string } => {
        if (rawVal === null || rawVal === '') {
          return { ok: true, value: undefined };
        }
        if (typeof rawVal !== 'string' || !isValidIsoCalendarDate(rawVal.trim())) {
          return {
            ok: false,
            error: `Pole „${label}” musi mieć poprawny format daty RRRR-MM-DD.`,
          };
        }
        return { ok: true, value: rawVal.trim() };
      };

      const isEditingAnyDate =
        (kind === 'execution' && (hasProp('orderedAt') || hasProp('deliveryDueDate'))) ||
        (kind === 'delivered' && hasProp('deliveredAt')) ||
        (isPaymentKind && hasProp('dueDate'));

      if (lockReason && isEditingAnyDate) {
        return res.status(400).json({
          error: getContractorOrderLockErrorMessage(lockReason),
          lockReason,
        });
      }

      if (kind === 'quotation_due' && !linkedQuote) {
        return res.status(404).json({
          error: 'Nie znaleziono powiązanej wyceny dla tego zamówienia.',
        });
      }

      const nextCost = { ...existingCost };
      const nextQuote = linkedQuote ? { ...linkedQuote } : undefined;
      let costChanged = false;
      let quoteChanged = false;
      let paymentDueChanged = false;
      const changeNotes: string[] = [];

      if (kind === 'execution') {
        if (hasProp('orderedAt')) {
          const parsed = parseOptionalDate(body.orderedAt, 'orderedAt', 'Data złożenia zamówienia');
          if (!parsed.ok) {
            return res.status(400).json({ error: parsed.error, field: 'orderedAt' });
          }
          if (parsed.value !== existingCost.orderedAt) {
            if (parsed.value) nextCost.orderedAt = parsed.value;
            else delete nextCost.orderedAt;
            costChanged = true;
            changeNotes.push(`złożenie: ${parsed.value || 'brak'}`);
          }
        }
        if (hasProp('deliveryDueDate')) {
          const parsed = parseOptionalDate(
            body.deliveryDueDate,
            'deliveryDueDate',
            'Termin dostawy'
          );
          if (!parsed.ok) {
            return res.status(400).json({ error: parsed.error, field: 'deliveryDueDate' });
          }
          if (parsed.value !== existingCost.deliveryDueDate) {
            if (parsed.value) nextCost.deliveryDueDate = parsed.value;
            else delete nextCost.deliveryDueDate;
            costChanged = true;
            changeNotes.push(`termin dostawy: ${parsed.value || 'brak'}`);
          }
        }
        if (
          nextCost.orderedAt &&
          nextCost.deliveryDueDate &&
          nextCost.orderedAt > nextCost.deliveryDueDate
        ) {
          return res.status(400).json({
            error: 'Data złożenia zamówienia nie może być późniejsza niż termin dostawy.',
            field: 'deliveryDueDate',
          });
        }
        if (hasProp('blockingTaskIds')) {
          const projectTasks = (appState.tasks || []).filter(
            (t: any) => t && t.projectId === project.id
          );
          const validated = validateBlockingTaskIdsForOrder(
            body.blockingTaskIds,
            project.id,
            projectTasks
          );
          if (!validated.ok) {
            return res.status(validated.status).json({
              error: validated.error,
              field: 'blockingTaskIds',
            });
          }
          const prevBlocking = Array.isArray(existingCost.blockingTaskIds)
            ? [...existingCost.blockingTaskIds].sort().join(',')
            : '';
          const nextBlocking = [...validated.ids].sort().join(',');
          if (prevBlocking !== nextBlocking) {
            if (validated.ids.length > 0) nextCost.blockingTaskIds = validated.ids;
            else delete nextCost.blockingTaskIds;
            costChanged = true;
            changeNotes.push(`zadania blokujące: ${validated.ids.length}`);
          }
        }
      } else if (kind === 'delivered') {
        if (hasProp('deliveredAt')) {
          const parsed = parseOptionalDate(body.deliveredAt, 'deliveredAt', 'Data dostawy');
          if (!parsed.ok) {
            return res.status(400).json({ error: parsed.error, field: 'deliveredAt' });
          }
          if (parsed.value !== existingCost.deliveredAt) {
            if (parsed.value) nextCost.deliveredAt = parsed.value;
            else delete nextCost.deliveredAt;
            costChanged = true;
            changeNotes.push(`dostarczono: ${parsed.value || 'brak'}`);
          }
        }
      } else if (kind === 'payment_due') {
        if (hasProp('dueDate')) {
          const parsed = parseOptionalDate(body.dueDate, 'dueDate', 'Termin płatności');
          if (!parsed.ok) {
            return res.status(400).json({ error: parsed.error, field: 'dueDate' });
          }
          const writeToQuoteOnly = !existingCost.dueDate && Boolean(linkedQuote?.dueDate);
          if (writeToQuoteOnly && nextQuote && linkedQuote) {
            if (parsed.value !== linkedQuote.dueDate) {
              if (parsed.value) nextQuote.dueDate = parsed.value;
              else delete nextQuote.dueDate;
              quoteChanged = true;
              paymentDueChanged = true;
              changeNotes.push(`termin płatności wyceny: ${parsed.value || 'brak'}`);
            }
          } else {
            if (parsed.value !== existingCost.dueDate) {
              if (parsed.value) nextCost.dueDate = parsed.value;
              else delete nextCost.dueDate;
              costChanged = true;
              paymentDueChanged = true;
              changeNotes.push(`termin płatności: ${parsed.value || 'brak'}`);
            }
          }
        }
      } else if (kind === 'quotation_due' && nextQuote && linkedQuote) {
        if (hasProp('dueDate')) {
          const parsed = parseOptionalDate(body.dueDate, 'dueDate', 'Termin płatności wyceny');
          if (!parsed.ok) {
            return res.status(400).json({ error: parsed.error, field: 'dueDate' });
          }
          if (parsed.value !== linkedQuote.dueDate) {
            if (parsed.value) nextQuote.dueDate = parsed.value;
            else delete nextQuote.dueDate;
            quoteChanged = true;
            paymentDueChanged = true;
            changeNotes.push(`termin płatności wyceny: ${parsed.value || 'brak'}`);
          }
        }
      }

      const beforeFinanceSnapshot = {
        id: project.id,
        key: project.key,
        budget: project.budget,
        projectValue: project.projectValue,
        projectValueGross: project.projectValueGross,
        projectVatRate: project.projectVatRate,
        isBaseContractPaid: project.isBaseContractPaid,
        valueFromMilestones: project.valueFromMilestones,
        quotations: Array.isArray(project.quotations) ? structuredClone(project.quotations) : project.quotations,
        costs: Array.isArray(project.costs) ? structuredClone(project.costs) : project.costs,
        paymentTranches: Array.isArray(project.paymentTranches)
          ? structuredClone(project.paymentTranches)
          : project.paymentTranches,
        milestones: Array.isArray(project.milestones) ? structuredClone(project.milestones) : project.milestones,
      };

      const prevCosts = structuredClone(project.costs || []);
      const prevQuotes = Array.isArray(project.quotations)
        ? structuredClone(project.quotations)
        : project.quotations;
      const prevTasks = Array.isArray(appState.tasks)
        ? structuredClone(appState.tasks)
        : appState.tasks;
      const prevLogs = Array.isArray(appState.activityLogs)
        ? [...appState.activityLogs]
        : appState.activityLogs;
      const prevProjectRev = project.revision;
      const prevRev = appState.revision || 0;

      let newRev = prevRev;
      let syncChangedTaskIds = new Set<string>();
      let didChange = costChanged || quoteChanged;

      try {
        if (costChanged) {
          costs[costIndex] = nextCost;
          project.costs = costs;
        }
        if (quoteChanged && linkedQuoteIndex >= 0 && nextQuote) {
          quotations[linkedQuoteIndex] = nextQuote;
          project.quotations = quotations;
        }
        if (paymentDueChanged) {
          const syncRes = synchronizeProjectPayments(appState, project, {
            source: 'project_patch',
            prevProject: beforeFinanceSnapshot,
          });
          syncChangedTaskIds = syncRes.changedTaskIds;
          didChange = didChange || syncRes.projectChanged || syncChangedTaskIds.size > 0;
        }
        if (didChange) {
          project.revision = (project.revision || 1) + 1;
          if (!Array.isArray(appState.activityLogs)) appState.activityLogs = [];
          const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
          appState.activityLogs.unshift({
            id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
            projectId: project.id,
            userId: caller.id,
            action: `${actorName} zaktualizował termin zamówienia "${existingCost.title}" z harmonogramu (${changeNotes.join(', ')})`,
            timestamp: new Date().toISOString(),
          });
          if (appState.activityLogs.length > 500) {
            appState.activityLogs = appState.activityLogs.slice(0, 500);
          }
          newRev = stateStore.bumpStateRevision();
          await stateStore.saveStateAtomicAsync();
        }
      } catch (saveErr) {
        project.costs = prevCosts;
        project.quotations = prevQuotes;
        appState.tasks = prevTasks;
        appState.activityLogs = prevLogs;
        project.revision = prevProjectRev;
        appState.revision = prevRev;
        throw saveErr;
      }

      if (didChange && isPaymentKind) {
        const auditDetails = buildFinanceAuditDetails(beforeFinanceSnapshot, project);
        if (auditDetails) {
          await securityLogger
            .record('finance_changed', {
              userId: caller.id,
              ip: getClientIp(req),
              userAgent: (req.headers['user-agent'] || '').slice(0, 100),
              details: {
                ...auditDetails,
                source: 'contractor_schedule_patch',
                kind,
                costId: existingCost.id,
                contractorId: existingCost.contractorId ?? null,
              },
            })
            .catch(() => {});
        }
      }

      const affectedTasks =
        syncChangedTaskIds.size > 0
          ? (appState.tasks || []).filter((t: any) => t && syncChangedTaskIds.has(t.id))
          : [];
      const canSeeFinance = can(caller, 'finance.view', project, permConfig);
      const nextProjectRevision = project.revision !== undefined ? project.revision : 1;
      const latestCost = costs[costIndex] || nextCost;
      const responseOrder = redactOrderForCaller(
        latestCost,
        project.id,
        nextProjectRevision,
        canSeeFinance
      );
      const responseProject = filterProjectForUser(project, caller, permConfig);

      return res.json({
        success: true,
        order: responseOrder,
        project: responseProject,
        ...(affectedTasks.length > 0 ? { affectedTasks } : {}),
        projectRevision: nextProjectRevision,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Contractors] Błąd aktualizacji terminu z harmonogramu:', err?.message || err);
      return res
        .status(500)
        .json({ error: err?.message || 'Nie udało się zaktualizować terminu z harmonogramu.' });
    }
  });

  // GET /api/contractors/:id
  app.get('/api/contractors/:id', requireAuth, (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!canViewContractorsModule(caller, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do przeglądania kontrahentów.',
        });
      }

      const contractors: Contractor[] = Array.isArray(appState.contractors)
        ? appState.contractors
        : [];
      const contractor = contractors.find((c) => c && c.id === req.params.id);
      if (!contractor) {
        return res
          .status(404)
          .json({ error: `Kontrahent o ID "${req.params.id}" nie został znaleziony.` });
      }

      if (!canViewContractor(caller, appState, contractor.id, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do podglądu tego kontrahenta.',
        });
      }

      const detail = buildContractorDetailWithOrders(appState, contractor, caller, permConfig);
      return res.json(detail);
    } catch (err: any) {
      logger.error('[Contractors] Błąd pobierania szczegółów kontrahenta:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się pobrać szczegółów kontrahenta.' });
    }
  });

  // GET /api/contractors/:id/reminder-preview
  app.get('/api/contractors/:id/reminder-preview', requireAuth, (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!canViewContractorsModule(caller, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do podglądu przypomnień kontrahenta.',
        });
      }
      const contractors: Contractor[] = Array.isArray(appState.contractors)
        ? appState.contractors
        : [];
      const contractor = contractors.find((c) => c && c.id === req.params.id);
      if (!contractor) {
        return res
          .status(404)
          .json({ error: `Kontrahent o ID "${req.params.id}" nie został znaleziony.` });
      }
      if (!canViewContractor(caller, appState, contractor.id, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do podglądu tego kontrahenta.',
        });
      }
      if (!contractorReminderService) {
        return res.status(503).json({ error: 'Serwis przypomnień do kontrahentów jest niedostępny.' });
      }

      const accessibleProjects = (Array.isArray(appState.projects) ? appState.projects : []).filter(
        (p: any) => p && canAccessProject(caller, p, permConfig)
      );
      const previewRes = contractorReminderService.previewManualReminder(contractor.id, {
        projects: accessibleProjects,
      });
      if (!previewRes.ok) {
        return res.status(previewRes.status).json({ error: previewRes.error });
      }
      return res.json({ success: true, preview: previewRes.preview });
    } catch (err: any) {
      logger.error('[Contractors] Błąd podglądu przypomnienia:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się przygotować podglądu przypomnienia.' });
    }
  });

  // POST /api/contractors/:id/remind-now
  app.post('/api/contractors/:id/remind-now', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!canEditContractorsModule(caller, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do wysyłania przypomnień kontrahentom.',
        });
      }
      const contractors: Contractor[] = Array.isArray(appState.contractors)
        ? appState.contractors
        : [];
      const contractor = contractors.find((c) => c && c.id === req.params.id);
      if (!contractor) {
        return res
          .status(404)
          .json({ error: `Kontrahent o ID "${req.params.id}" nie został znaleziony.` });
      }
      if (!canEditContractor(caller, appState, contractor.id, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do wysyłki przypomnienia dla tego kontrahenta.',
        });
      }
      if (!contractorReminderService) {
        return res.status(503).json({ error: 'Serwis przypomnień do kontrahentów jest niedostępny.' });
      }

      const accessibleProjects = (Array.isArray(appState.projects) ? appState.projects : []).filter(
        (p: any) => p && canAccessProject(caller, p, permConfig)
      );
      const sendRes = await contractorReminderService.sendManualReminder(contractor.id, caller.id, {
        projects: accessibleProjects,
      });
      if (!sendRes.ok) {
        return res.status(sendRes.status).json({ error: sendRes.error });
      }
      const detail = buildContractorDetailWithOrders(appState, contractor, caller, permConfig);
      return res.json({
        success: true,
        ...sendRes.result,
        sentReminders: detail.sentReminders,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Contractors] Błąd wysyłki ręcznego przypomnienia:', err?.message || err);
      return res.status(500).json({ error: err?.message || 'Nie udało się wysłać przypomnienia.' });
    }
  });

  // POST /api/contractors
  app.post('/api/contractors', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!canEditContractorsModule(caller, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do zarządzania bazą kontrahentów.',
        });
      }
      if (hasForbiddenKeys(req.body)) {
        return res
          .status(400)
          .json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const existingContractors: Contractor[] = Array.isArray(appState.contractors)
        ? appState.contractors
        : [];
      const validation = validateContractorPayload(req.body || {}, {
        mode: 'create',
        existingContractors,
        contractorCategories: appState.variables?.contractorCategories,
      });
      if (!validation.ok) {
        return res.status(validation.status).json({
          error: validation.error,
          ...(validation.field ? { field: validation.field } : {}),
        });
      }

      const nowIso = new Date().toISOString();
      const newContractor: Contractor = {
        id: `ctr-${crypto.randomUUID().slice(0, 12)}`,
        name: validation.data.name!,
        categoryIds: validation.data.categoryIds!,
        ...(validation.data.nip ? { nip: validation.data.nip } : {}),
        ...(validation.data.address ? { address: validation.data.address } : {}),
        ...(validation.data.contactPerson ? { contactPerson: validation.data.contactPerson } : {}),
        ...(validation.data.email ? { email: validation.data.email } : {}),
        ...(validation.data.phone ? { phone: validation.data.phone } : {}),
        ...(validation.data.notes ? { notes: validation.data.notes } : {}),
        isActive: validation.data.isActive !== false,
        reminders: validation.data.reminders!,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const prevContractors = [...existingContractors];
      const prevRev = appState.revision || 0;
      let newRev: number;
      try {
        existingContractors.push(newContractor);
        appState.contractors = existingContractors;
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        appState.contractors = prevContractors;
        appState.revision = prevRev;
        throw saveErr;
      }

      await securityLogger
        .record('contractor_created', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: {
            contractorId: newContractor.id,
            name: newContractor.name,
            categoryIds: newContractor.categoryIds,
          },
        })
        .catch(() => {});

      return res.status(201).json({
        success: true,
        contractor: newContractor,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Contractors] Błąd tworzenia kontrahenta:', err?.message || err);
      return res.status(500).json({ error: err?.message || 'Nie udało się utworzyć kontrahenta.' });
    }
  });

  // PATCH /api/contractors/:id
  app.patch('/api/contractors/:id', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!canEditContractorsModule(caller, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do edycji kontrahentów.',
        });
      }
      if (hasForbiddenKeys(req.body)) {
        return res
          .status(400)
          .json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const existingContractors: Contractor[] = Array.isArray(appState.contractors)
        ? appState.contractors
        : [];
      const index = existingContractors.findIndex((c) => c && c.id === req.params.id);
      if (index === -1) {
        return res
          .status(404)
          .json({ error: `Kontrahent o ID "${req.params.id}" nie został znaleziony.` });
      }

      const existing = existingContractors[index];
      if (!canEditContractor(caller, appState, existing.id, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do edycji tego kontrahenta.',
        });
      }

      const validation = validateContractorPayload(req.body || {}, {
        mode: 'patch',
        existingContractors,
        contractorCategories: appState.variables?.contractorCategories,
        targetId: existing.id,
      });
      if (!validation.ok) {
        return res.status(validation.status).json({
          error: validation.error,
          ...(validation.field ? { field: validation.field } : {}),
        });
      }

      const prevContractors = structuredClone(appState.contractors || []);
      const prevProjects = structuredClone(appState.projects || []);
      const prevTrash = structuredClone(appState.trash || []);
      const prevTenders = structuredClone(appState.tenders || []);
      const prevRev = appState.revision || 0;

      const updated: Contractor = {
        ...existing,
        updatedAt: new Date().toISOString(),
      };
      for (const [k, v] of Object.entries(validation.data)) {
        if (v === undefined) {
          delete (updated as any)[k];
        } else {
          (updated as any)[k] = v;
        }
      }

      let syncStats: {
        costsUpdated: number;
        quotationsUpdated: number;
        trashUpdated: number;
        tendersUpdated: number;
      };
      let newRev: number;
      try {
        existingContractors[index] = updated;
        appState.contractors = existingContractors;
        syncStats = syncContractorCopiesInState(appState, updated);
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        appState.contractors = prevContractors;
        appState.projects = prevProjects;
        appState.trash = prevTrash;
        appState.tenders = prevTenders;
        appState.revision = prevRev;
        throw saveErr;
      }

      await securityLogger
        .record('contractor_updated', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: {
            contractorId: updated.id,
            name: updated.name,
            isActive: updated.isActive,
            categoryIds: updated.categoryIds,
            syncStats,
          },
        })
        .catch(() => {});

      return res.json({
        success: true,
        contractor: updated,
        syncStats,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Contractors] Błąd aktualizacji kontrahenta:', err?.message || err);
      return res
        .status(500)
        .json({ error: err?.message || 'Nie udało się zaktualizować kontrahenta.' });
    }
  });

  // DELETE /api/contractors/:id
  app.delete('/api/contractors/:id', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      if (!canEditContractorsModule(caller, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do usuwania kontrahentów.',
        });
      }

      const existingContractors: Contractor[] = Array.isArray(appState.contractors)
        ? appState.contractors
        : [];
      const index = existingContractors.findIndex((c) => c && c.id === req.params.id);
      if (index === -1) {
        return res
          .status(404)
          .json({ error: `Kontrahent o ID "${req.params.id}" nie został znaleziony.` });
      }

      const target = existingContractors[index];
      if (!canEditContractor(caller, appState, target.id, permConfig)) {
        return res.status(403).json({
          error: 'Brak uprawnień do usunięcia tego kontrahenta.',
        });
      }

      const usage = findContractorUsage(appState, target.id);
      if (usage.totalCount > 0) {
        const parts: string[] = [];
        if (usage.costsCount > 0) parts.push(`koszty projektów: ${usage.costsCount}`);
        if (usage.quotationsCount > 0) parts.push(`wyceny projektów: ${usage.quotationsCount}`);
        if (usage.trashCount > 0) parts.push(`kosz projektów: ${usage.trashCount}`);
        if (usage.tendersCount > 0) parts.push(`przetargi: ${usage.tendersCount}`);
        return res.status(409).json({
          error: `Nie można usunąć kontrahenta „${target.name}”, ponieważ jest powiązany (${parts.join(', ')}). Możesz oznaczyć go jako nieaktywnego (isActive: false).`,
          usage,
        });
      }

      const prevContractors = [...existingContractors];
      const prevRev = appState.revision || 0;
      let newRev: number;
      try {
        existingContractors.splice(index, 1);
        appState.contractors = existingContractors;
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        appState.contractors = prevContractors;
        appState.revision = prevRev;
        throw saveErr;
      }

      await securityLogger
        .record('contractor_deleted', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: { contractorId: target.id, name: target.name },
        })
        .catch(() => {});

      return res.json({
        success: true,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Contractors] Błąd usuwania kontrahenta:', err?.message || err);
      return res.status(500).json({ error: err?.message || 'Nie udało się usunąć kontrahenta.' });
    }
  });
}
