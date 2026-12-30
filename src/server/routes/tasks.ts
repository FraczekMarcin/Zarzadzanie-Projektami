import express from 'express';
import crypto from 'crypto';
import {
  canCancelTask,
  canDeleteTasks,
  canRestoreCancelledTask,
  canWrite,
  FIELD_LIMITS,
  filterProjectForUser,
  hasForbiddenKeys,
  pickAllowedTaskFields,
  buildNewTaskRecord,
} from '../../utils/access.js';
import { can, canUserUseCompanyPermission, hasMatchingCompanyMembership, sanitizePermissionArray } from '../../utils/permissions.js';
import { canReparent, reconcileParentCompletionOnReparent } from '../../utils/taskTree.js';
import {
  activateWaitingProject,
  calculateDueDateFromDuration,
  getTodayIsoInTimezone,
} from '../../utils/deadlines.js';
import {
  enforceTaskProgressStatusCap,
  hasDirectSubtasks,
  reconcileLeafTaskConsistency,
  recomputeProjectProgress,
} from '../../utils/progress.js';
import {
  activateWaitingTask,
  getDefaultTaskStatusId,
  isTaskCancelled,
  isTaskCompleted,
  isTaskStatusClosed,
  isValidTaskStatus,
} from '../../utils/taskMeta.js';
import {
  applyDependencyRules,
  calculateDaysBetween,
  MAX_DEPENDENCY_EVENTS,
} from '../../utils/taskDependencies.js';
import {
  buildTaskRemovalPlan,
  validateRemovalSelection,
} from '../../utils/taskRemovalPlan.js';
import { isTaskLocked, planReschedule } from '../../utils/taskReschedule.js';
import {
  collectContractorOrderScheduleNodes,
  removeBlockingTaskIdsFromOrders,
} from '../../utils/contractors.js';
import {
  buildTaskEventHistoryEntry,
  MAX_TASK_EVENTS,
  validateTaskEventInput,
} from '../../utils/taskEvents.js';
import {
  buildTaskChangeActivityText,
  buildUndoPatch,
  computeUndoableTaskChanges,
  findUndoConflicts,
  isUndoableTaskField,
} from '../../utils/taskHistoryUndo.js';
import { PRIORITY_LABELS } from '../../utils/labels.js';
import { getClientIp } from '../security.js';
import { DISK_FULL_ERROR_MESSAGE, isDiskFullError, StateStore } from '../state.js';
import { SessionStore } from '../sessions.js';
import { SettingsService } from '../settings.js';
import { moveTaskToTrash } from '../trash.js';
import { findPaymentLinkedTargetsForTask, syncPaymentLinksFromTask } from '../paymentSync.js';
import { logger } from '../logger.js';

export function registerTaskRoutes(
  app: express.Express,
  deps: { stateStore: StateStore; sessionStore: SessionStore; settingsService: SettingsService }
): void {
  const { stateStore, sessionStore, settingsService } = deps;
  const { requireAuth } = sessionStore;

  const maybeAutoActivateWaitingProject = (
    appState: any,
    projectId: string | undefined | null,
    caller: any,
    nowIso: string
  ) => {
    if (!projectId) return null;
    const project = (appState.projects || []).find((p: any) => p && p.id === projectId);
    if (!project) return null;
    const timezone = settingsService.getEffectiveReminderSettings().timezone;
    const todayIso = getTodayIsoInTimezone(timezone);
    const res = activateWaitingProject(project, todayIso, { nowIso });
    if (!res.activated) return null;
    project.revision = (project.revision || 1) + 1;
    if (!Array.isArray(appState.activityLogs)) {
      appState.activityLogs = [];
    }
    const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
    appState.activityLogs.unshift({
      id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
      projectId: project.id,
      userId: caller?.id,
      action: `${actorName} uruchomił projekt [${project.key || project.id}] po przekroczeniu 1% postępu (Oczekujący → Aktywny, termin ${res.startDate}–${res.dueDate})`,
      timestamp: nowIso,
    });
    if (appState.activityLogs.length > 500) {
      appState.activityLogs = appState.activityLogs.slice(0, 500);
    }
    return project;
  };

  const maybeActivateWaitingParentTasks = (
    appState: any,
    projectId: string | undefined | null,
    todayIso: string,
    nowIso: string,
    caller: any,
    affectedTaskIds: Set<string>
  ) => {
    if (!projectId) return;
    const projectTasks = (appState.tasks || []).filter(
      (t: any) => t && t.projectId === projectId
    );
    for (const candidate of projectTasks) {
      if (!candidate || candidate.status !== 'waiting') continue;
      const prog = Number(candidate.progress);
      if (!Number.isFinite(prog) || prog <= 1) continue;
      if (!hasDirectSubtasks(projectTasks, candidate.id)) continue;
      const res = activateWaitingTask(candidate, todayIso, { nowIso });
      if (res.activated) {
        candidate.revision = (candidate.revision || 1) + 1;
        candidate.updatedAt = nowIso;
        affectedTaskIds.add(candidate.id);
        if (!Array.isArray(appState.activityLogs)) {
          appState.activityLogs = [];
        }
        const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
        appState.activityLogs.unshift({
          id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
          projectId: candidate.projectId || undefined,
          taskId: candidate.id,
          userId: caller?.id,
          action: `${actorName} uruchomił zadanie nadrzędne [${candidate.code || candidate.id}] po przekroczeniu 1% postępu (Oczekujący → W toku, termin ${res.startDate}–${res.dueDate})`,
          timestamp: nowIso,
        });
        if (appState.activityLogs.length > 500) {
          appState.activityLogs = appState.activityLogs.slice(0, 500);
        }
      }
    }
  };

  const applyTaskDependencyPatches = (
    appState: any,
    patches: Map<string, Partial<any>>,
    nowIso: string,
    primaryTaskId: string | null,
    affectedTaskIds: Set<string>,
    alreadyBumpedIds: Set<string>
  ): boolean => {
    if (!patches || patches.size === 0) return false;
    let anyChanged = false;
    for (const target of appState.tasks || []) {
      if (!target || !target.id) continue;
      const depPatch = patches.get(target.id);
      if (!depPatch) continue;
      anyChanged = true;
      for (const [key, value] of Object.entries(depPatch)) {
        if (key === 'completedAt' && value === undefined) {
          delete target.completedAt;
        } else if (value !== undefined) {
          target[key] = value;
        }
      }
      target.updatedAt = nowIso;
      if (target.id !== primaryTaskId) {
        if (!alreadyBumpedIds.has(target.id)) {
          target.revision = (target.revision || 1) + 1;
          alreadyBumpedIds.add(target.id);
        }
        affectedTaskIds.add(target.id);
      }
    }
    return anyChanged;
  };

  const resolveTopSelectedAncestorId = (
    target: any,
    selectedSet: ReadonlySet<string>,
    taskById: ReadonlyMap<string, any>,
    projectId: string | undefined | null
  ): string | null => {
    const visited = new Set<string>([target.id]);
    let topAncestorId: string | null = null;
    let currParentId = typeof target.parentId === 'string' ? target.parentId.trim() : '';
    while (currParentId && !visited.has(currParentId)) {
      visited.add(currParentId);
      const parent = taskById.get(currParentId);
      if (!parent || parent.projectId !== projectId) break;
      if (selectedSet.has(currParentId)) {
        topAncestorId = currParentId;
      }
      currParentId = typeof parent.parentId === 'string' ? parent.parentId.trim() : '';
    }
    return topAncestorId;
  };

  const checkExpectedRevisionsMap = (
    rawExpected: unknown,
    tasksToCheck: any[],
    appState: any
  ): { status: number; body: Record<string, any> } | null => {
    if (rawExpected === undefined || rawExpected === null) return null;
    if (typeof rawExpected !== 'object' || Array.isArray(rawExpected)) {
      return {
        status: 400,
        body: { error: 'Pole expectedRevisions musi być obiektem { taskId: revision }.' },
      };
    }
    const mapObj = rawExpected as Record<string, unknown>;
    for (const candidate of tasksToCheck) {
      if (!candidate || !candidate.id) continue;
      if (!Object.prototype.hasOwnProperty.call(mapObj, candidate.id)) continue;
      const expectedRaw = mapObj[candidate.id];
      const expectedStr = String(expectedRaw ?? '').replace(/["W\/]/g, '').trim();
      const currentStr = String(candidate.revision !== undefined ? candidate.revision : 1);
      if (expectedStr !== '*' && expectedStr !== currentStr) {
        return {
          status: 409,
          body: {
            error: `Konflikt wersji zadania ${candidate.code || candidate.id} (zostało zmodyfikowane przez innego użytkownika).`,
            currentTask: candidate,
            revision: appState.revision,
          },
        };
      }
    }
    return null;
  };

  const markProgressChangedTasks = (
    appState: any,
    projectId: string,
    preProgressById: ReadonlyMap<string, number>,
    nowIso: string,
    affectedTaskIds: Set<string>,
    alreadyBumpedIds: Set<string>
  ): void => {
    for (const t of appState.tasks || []) {
      if (!t || !t.id || t.projectId !== projectId) continue;
      const prevProg = preProgressById.get(t.id);
      if (prevProg === undefined || prevProg === t.progress) continue;
      if (!alreadyBumpedIds.has(t.id)) {
        t.revision = (t.revision || 1) + 1;
        t.updatedAt = nowIso;
        alreadyBumpedIds.add(t.id);
      }
      affectedTaskIds.add(t.id);
    }
  };

  const serializeIdList = (raw: unknown): string => {
    if (!Array.isArray(raw)) return '';
    return raw.map((item) => String(item ?? '').trim()).filter(Boolean).join('|');
  };

  // POST /api/tasks
  app.post('/api/tasks', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const caller = (req as any).user;
      if (!canWrite(caller, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do tworzenia zadań.' });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }
      const body = req.body || {};

      if (!body.title || !String(body.title).trim() || !body.projectId) {
        return res.status(400).json({ error: 'Wymagane pola zadania: title oraz projectId.' });
      }

      const targetProject = (appState.projects || []).find((p: any) => p.id === body.projectId);
      if (!targetProject) {
        return res.status(404).json({ error: `Projekt o ID "${body.projectId}" nie istnieje.` });
      }

      if (!can(caller, 'tasks.edit', targetProject, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do tworzenia zadań w tym projekcie.' });
      }

      let allowed: Record<string, any>;
      try {
        allowed = pickAllowedTaskFields(body, caller, { permissionConfig: permConfig });
      } catch (err: any) {
        return res.status(400).json({ error: err.message });
      }

      const sanitizedTitle = String(allowed.title ?? '').trim();
      if (!sanitizedTitle) {
        return res.status(400).json({ error: 'Wymagany tytuł zadania.' });
      }

      if (Object.prototype.hasOwnProperty.call(allowed, 'parentId')) {
        if (allowed.parentId === '' || allowed.parentId === null || allowed.parentId === undefined) {
          delete allowed.parentId;
        } else {
          const parentCheck = canReparent(appState.tasks || [], null, allowed.parentId, targetProject.id);
          if (!parentCheck.ok) {
            return res.status(400).json({ error: parentCheck.error });
          }
          allowed.parentId = String(allowed.parentId).trim();
        }
      }

      const officesCatalog = Array.isArray(appState.variables?.offices) ? appState.variables.offices : [];
      if (Object.prototype.hasOwnProperty.call(allowed, 'officeId')) {
        const rawOfficeId = allowed.officeId;
        if (rawOfficeId === '' || rawOfficeId === null || rawOfficeId === undefined) {
          delete allowed.officeId;
          delete allowed.officeContactId;
        } else {
          const officeId = String(rawOfficeId).trim();
          const office = officesCatalog.find((o: any) => o && o.id === officeId);
          if (!office) {
            return res.status(400).json({ error: `Wybrany urząd ("${officeId}") nie istnieje na liście.` });
          }
          allowed.officeId = office.id;
        }
      }
      if (Object.prototype.hasOwnProperty.call(allowed, 'officeContactId')) {
        const rawContactId = allowed.officeContactId;
        if (rawContactId === '' || rawContactId === null || rawContactId === undefined) {
          delete allowed.officeContactId;
        } else {
          if (!allowed.officeId) {
            return res.status(400).json({ error: 'Najpierw wybierz urząd, aby przypisać osobę kontaktową.' });
          }
          const contactId = String(rawContactId).trim();
          const office = officesCatalog.find((o: any) => o && o.id === allowed.officeId);
          const contact = office?.contacts?.find((c: any) => c && c.id === contactId);
          if (!contact) {
            return res.status(400).json({ error: 'Wybrana osoba kontaktowa nie należy do tego urzędu.' });
          }
          allowed.officeContactId = contact.id;
        }
      }

      const taskStatuses = appState.variables?.taskStatuses;
      if (allowed.status === 'cancelled') {
        return res.status(400).json({ error: 'Użyj akcji Anuluj/Przywróć zadanie.' });
      }
      if (
        allowed.status !== undefined &&
        !isValidTaskStatus(allowed.status, taskStatuses)
      ) {
        return res.status(400).json({
          error: `Nieprawidłowy stan zadania: "${String(allowed.status)}".`,
        });
      }

      const projKey = targetProject?.key || 'ZAD';
      const existingCount = (appState.tasks || []).filter((t: any) => t.projectId === targetProject.id).length;

      let newTask: any;
      try {
        newTask = buildNewTaskRecord({
          body,
          allowed,
          caller,
          projectId: targetProject.id,
          reporterId: caller.id,
          projectKey: projKey,
          existingCount,
          defaultStatus: getDefaultTaskStatusId(taskStatuses),
          taskStatuses,
        });
        if (allowed.officeId) newTask.officeId = allowed.officeId;
        if (allowed.officeContactId) newTask.officeContactId = allowed.officeContactId;
      } catch (err: any) {
        return res.status(400).json({ error: err.message });
      }

      const nowIso = newTask.createdAt || new Date().toISOString();
      const timezone = settingsService.getEffectiveReminderSettings().timezone;
      const todayIso = getTodayIsoInTimezone(timezone);
      const hasExplicitDueDate = typeof body.dueDate === 'string' && body.dueDate.trim().length > 0;
      const hasExplicitStartDate = typeof body.startDate === 'string' && body.startDate.trim().length > 0;
      if (newTask.status === 'waiting' && Number(newTask.progress) > 1) {
        activateWaitingTask(newTask, todayIso, { nowIso });
      }

      reconcileLeafTaskConsistency(newTask, {
        previousStatus: '',
        hasSubtasks: false,
        taskStatuses,
        nowIso,
      });

      if (
        !hasExplicitDueDate &&
        !isTaskCancelled(newTask) &&
        (isTaskCompleted(newTask, taskStatuses) || Number(newTask.progress) === 100)
      ) {
        newTask.dueDate = todayIso;
        if (!hasExplicitStartDate || todayIso < String(newTask.startDate || '')) {
          newTask.startDate = todayIso;
          newTask.durationDays = 0;
        } else {
          newTask.durationDays = calculateDaysBetween(newTask.startDate, newTask.dueDate);
        }
      }

      const preMutationProjectTasks = (appState.tasks || [])
        .filter((t: any) => t && t.projectId === targetProject.id)
        .map((t: any) => ({ ...t }));

      appState.tasks.unshift(newTask);
      const progressWeighting = settingsService.getEffectiveProgressWeighting();
      recomputeProjectProgress(appState, targetProject.id, {
        weighting: progressWeighting,
        taskStatuses,
      });
      const affectedTaskIds = new Set<string>();
      maybeActivateWaitingParentTasks(
        appState,
        targetProject.id,
        todayIso,
        nowIso,
        caller,
        affectedTaskIds
      );
      const alreadyBumpedIds = new Set<string>(affectedTaskIds);
      const depResult = applyDependencyRules(appState.tasks || [], {
        projectId: targetProject.id,
        today: todayIso,
        timezone,
        nowIso,
        statuses: taskStatuses,
        previousTasks: [...preMutationProjectTasks, { ...newTask }],
        skipParentAutoCompletion: true,
      });
      if (
        applyTaskDependencyPatches(
          appState,
          depResult.patches,
          nowIso,
          newTask.id,
          affectedTaskIds,
          alreadyBumpedIds
        )
      ) {
        recomputeProjectProgress(appState, targetProject.id, {
          weighting: progressWeighting,
          taskStatuses,
        });
        maybeActivateWaitingParentTasks(
          appState,
          targetProject.id,
          todayIso,
          nowIso,
          caller,
          affectedTaskIds
        );
      }

      const activatedProject = maybeAutoActivateWaitingProject(
        appState,
        targetProject.id,
        caller,
        nowIso
      );
      const affectedTasks =
        affectedTaskIds.size > 0
          ? (appState.tasks || []).filter((t: any) => affectedTaskIds.has(t.id))
          : [];
      const newRev = stateStore.bumpStateRevision();
      await stateStore.saveStateAtomicAsync();

      res.status(201).json({
        success: true,
        task: newTask,
        revision: newRev,
        ...(affectedTasks.length > 0 ? { affectedTasks } : {}),
        ...(depResult.events.length > 0 ? { events: depResult.events } : {}),
        ...(activatedProject
          ? { activatedProjects: [filterProjectForUser(activatedProject, caller, permConfig)] }
          : {}),
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd tworzenia zadania:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // PATCH /api/tasks/:id
  app.patch('/api/tasks/:id', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const { id } = req.params;
      const caller = (req as any).user;
      if (!canWrite(caller, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do edycji zadań.' });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }
      const patch = req.body || {};

      const task = (appState.tasks || []).find((t: any) => t.id === id);
      if (!task) {
        return res.status(404).json({ error: `Zadanie o ID "${id}" nie zostało znalezione.` });
      }

      const targetProject = (appState.projects || []).find((p: any) => p.id === task.projectId);
      if (!can(caller, 'tasks.edit', { type: 'task', task, project: targetProject || null }, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do edycji zadania w tym projekcie.' });
      }

      const hasGlobalTasksEdit = can(caller, 'tasks.edit', undefined, permConfig);
      if (patch.projectId !== undefined && patch.projectId !== task.projectId) {
        if (!hasGlobalTasksEdit) {
          return res.status(403).json({ error: 'Zmiana projektu zadania wymaga globalnego uprawnienia edycji zadań.' });
        }
        const destProject = (appState.projects || []).find((p: any) => p.id === patch.projectId);
        if (!destProject) {
          return res.status(404).json({ error: `Projekt docelowy o ID "${patch.projectId}" nie istnieje.` });
        }
      }

      const rawIfMatch = req.headers['if-match'] || (patch.expectedRevision !== undefined ? String(patch.expectedRevision) : null);
      if (rawIfMatch) {
        const cleanMatch = String(rawIfMatch).replace(/["W\/]/g, '').trim();
        const currentRev = String(task.revision !== undefined ? task.revision : 1);
        if (cleanMatch !== '*' && cleanMatch !== currentRev) {
          return res.status(409).json({
            error: 'Konflikt wersji zadania (zostało zmodyfikowane przez innego użytkownika).',
            currentTask: task,
            revision: appState.revision,
          });
        }
      }

      let allowedUpdates: Record<string, any>;
      try {
        allowedUpdates = pickAllowedTaskFields(patch, caller, { permissionConfig: permConfig });
      } catch (err: any) {
        return res.status(400).json({ error: err.message });
      }

      const officesCatalog = Array.isArray(appState.variables?.offices) ? appState.variables.offices : [];
      const hasOfficeIdPatch = Object.prototype.hasOwnProperty.call(allowedUpdates, 'officeId');
      const hasOfficeContactPatch = Object.prototype.hasOwnProperty.call(allowedUpdates, 'officeContactId');
      let effectiveOfficeId: string | undefined = task.officeId;

      if (hasOfficeIdPatch) {
        const rawOfficeId = allowedUpdates.officeId;
        if (rawOfficeId === '' || rawOfficeId === null || rawOfficeId === undefined) {
          allowedUpdates.officeId = undefined;
          allowedUpdates.officeContactId = undefined;
          effectiveOfficeId = undefined;
        } else {
          const officeId = String(rawOfficeId).trim();
          const office = officesCatalog.find((o: any) => o && o.id === officeId);
          if (!office) {
            return res.status(400).json({ error: `Wybrany urząd ("${officeId}") nie istnieje na liście.` });
          }
          allowedUpdates.officeId = office.id;
          effectiveOfficeId = office.id;
          if (!hasOfficeContactPatch && task.officeContactId) {
            const stillValid = Array.isArray(office.contacts) && office.contacts.some((c: any) => c && c.id === task.officeContactId);
            if (!stillValid) {
              allowedUpdates.officeContactId = undefined;
            }
          }
        }
      }
      if (hasOfficeContactPatch) {
        const rawContactId = allowedUpdates.officeContactId;
        if (rawContactId === '' || rawContactId === null || rawContactId === undefined) {
          allowedUpdates.officeContactId = undefined;
        } else {
          if (!effectiveOfficeId) {
            return res.status(400).json({ error: 'Najpierw wybierz urząd, aby przypisać osobę kontaktową.' });
          }
          const contactId = String(rawContactId).trim();
          const office = officesCatalog.find((o: any) => o && o.id === effectiveOfficeId);
          const contact = office?.contacts?.find((c: any) => c && c.id === contactId);
          if (!contact) {
            return res.status(400).json({ error: 'Wybrana osoba kontaktowa nie należy do tego urzędu.' });
          }
          allowedUpdates.officeContactId = contact.id;
        }
      }

      const taskStatuses = appState.variables?.taskStatuses;
      if (
        allowedUpdates.status === 'cancelled' ||
        (isTaskCancelled(task) &&
          allowedUpdates.status !== undefined &&
          allowedUpdates.status !== task.status)
      ) {
        return res.status(400).json({
          error: 'Użyj akcji Anuluj/Przywróć zadanie.',
        });
      }
      if (
        allowedUpdates.status !== undefined &&
        !isValidTaskStatus(allowedUpdates.status, taskStatuses)
      ) {
        return res.status(400).json({
          error: `Nieprawidłowy stan zadania: "${String(allowedUpdates.status)}".`,
        });
      }

      if (
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'progress') &&
        allowedUpdates.progress !== undefined &&
        hasDirectSubtasks(appState.tasks || [], task.id)
      ) {
        return res.status(400).json({
          error: 'Postęp zadania nadrzędnego wynika z podzadań',
        });
      }

      if (allowedUpdates.title !== undefined) {
        const sanitizedTitle = String(allowedUpdates.title).trim();
        if (!sanitizedTitle) {
          return res.status(400).json({ error: 'Wymagany tytuł zadania.' });
        }
        allowedUpdates.title = sanitizedTitle;
      }

      const hasParentPatch = Object.prototype.hasOwnProperty.call(allowedUpdates, 'parentId');
      const nextProjectId = allowedUpdates.projectId ?? task.projectId;
      if (hasParentPatch) {
        const rawParent = allowedUpdates.parentId;
        if (rawParent === '' || rawParent === null || rawParent === undefined) {
          allowedUpdates.parentId = undefined;
        } else {
          const parentCheck = canReparent(appState.tasks || [], task.id, rawParent, nextProjectId);
          if (!parentCheck.ok) {
            return res.status(400).json({ error: parentCheck.error });
          }
          allowedUpdates.parentId = String(rawParent).trim();
        }
      } else if (
        allowedUpdates.projectId !== undefined &&
        allowedUpdates.projectId !== task.projectId &&
        task.parentId
      ) {
        const parentCheck = canReparent(appState.tasks || [], task.id, task.parentId, nextProjectId);
        if (!parentCheck.ok) {
          return res.status(400).json({ error: parentCheck.error });
        }
      }

      const oldProjectId = task.projectId;
      const oldParentId = typeof task.parentId === 'string' && task.parentId.trim() ? task.parentId.trim() : null;
      const previousStatus = task.status;
      const previousProgress = task.progress;
      const prevTaskSnapshot = structuredClone(task);
      const hasExplicitStartDate =
        typeof allowedUpdates.startDate === 'string' && allowedUpdates.startDate.trim().length > 0;
      const hasExplicitDueDate =
        typeof allowedUpdates.dueDate === 'string' && allowedUpdates.dueDate.trim().length > 0;

      const paymentLinkTargets = findPaymentLinkedTargetsForTask(appState, task.id);
      if (paymentLinkTargets.length > 0) {
        const nextStatusCand = allowedUpdates.status !== undefined ? allowedUpdates.status : task.status;
        const prevProg = Number(task.progress ?? 0);
        const nextProg =
          allowedUpdates.progress !== undefined ? Number(allowedUpdates.progress) : prevProg;
        const willFlipCompleted =
          isTaskCompleted({ status: nextStatusCand } as any) !== isTaskCompleted(task) ||
          (allowedUpdates.progress !== undefined &&
            ((prevProg < 100 && nextProg >= 100) || (prevProg >= 100 && nextProg < 100)));
        const willChangeDate =
          (allowedUpdates.dueDate !== undefined && allowedUpdates.dueDate !== task.dueDate) ||
          (allowedUpdates.startDate !== undefined && allowedUpdates.startDate !== task.startDate);
        if (willFlipCompleted || willChangeDate) {
          for (const target of paymentLinkTargets) {
            if (!can(caller, 'finance.edit', target.project, permConfig)) {
              return res.status(403).json({
                error: 'Brak uprawnień do modyfikacji statusu lub terminu zadania powiązanego z płatnością.',
              });
            }
          }
        }
      }

      const prevLinkedProjectsSnapshot =
        paymentLinkTargets.length > 0
          ? Array.from(new Set(paymentLinkTargets.map((t) => t.project))).map((p) => ({
              project: p,
              costs: Array.isArray(p.costs) ? structuredClone(p.costs) : p.costs,
              quotations: Array.isArray(p.quotations) ? structuredClone(p.quotations) : p.quotations,
              paymentTranches: Array.isArray(p.paymentTranches)
                ? structuredClone(p.paymentTranches)
                : p.paymentTranches,
              revision: p.revision,
            }))
          : [];
      const prevAppRevForPayment = appState.revision || 0;

      const scopedProjectIds = Array.from(
        new Set([oldProjectId, nextProjectId].filter((pid): pid is string => Boolean(pid)))
      );
      const preMutationTasks = (appState.tasks || [])
        .filter((t: any) => t && scopedProjectIds.includes(t.projectId))
        .map((t: any) => ({ ...t }));

      for (const [key, value] of Object.entries(allowedUpdates)) {
        if ((key === 'parentId' || key === 'officeId' || key === 'officeContactId') && value === undefined) {
          delete task[key];
        } else {
          task[key] = value;
        }
      }

      const nowIso = new Date().toISOString();
      const timezone = settingsService.getEffectiveReminderSettings().timezone;
      const todayIso = getTodayIsoInTimezone(timezone);
      const isManualWaitingToInProgress =
        previousStatus === 'waiting' && allowedUpdates.status === 'in_progress';
      const isManualMoveIntoWaiting =
        previousStatus !== 'waiting' && allowedUpdates.status === 'waiting';

      if (isManualWaitingToInProgress) {
        activateWaitingTask(task, todayIso, {
          nowIso,
          forceManual: true,
          preserveExplicitDates: hasExplicitStartDate || hasExplicitDueDate,
        });
      } else if (!isManualMoveIntoWaiting && task.status === 'waiting' && Number(task.progress) > 1) {
        activateWaitingTask(task, todayIso, {
          nowIso,
          preserveExplicitDates: hasExplicitStartDate || hasExplicitDueDate,
        });
      }

      const hasExplicitDurationDays =
        typeof allowedUpdates.durationDays === 'number' &&
        Number.isFinite(allowedUpdates.durationDays) &&
        allowedUpdates.durationDays >= 0;
      if (hasExplicitDurationDays && !hasExplicitDueDate && task.startDate) {
        const roundedDur = Math.max(0, Math.round(allowedUpdates.durationDays));
        task.durationDays = roundedDur;
        task.dueDate = calculateDueDateFromDuration(task.startDate, roundedDur);
      } else if (
        (hasExplicitStartDate || hasExplicitDueDate) &&
        !hasExplicitDurationDays &&
        task.startDate &&
        task.dueDate
      ) {
        task.durationDays = calculateDaysBetween(task.startDate, task.dueDate);
      }

      const isParentAfterPatch = hasDirectSubtasks(appState.tasks || [], task.id);
      const leafSync = reconcileLeafTaskConsistency(task, {
        previousStatus,
        previousProgress,
        hasSubtasks: isParentAfterPatch,
        taskStatuses,
        nowIso,
      });
      if (isParentAfterPatch && !isTaskCancelled(task) && !isTaskCompleted(task, taskStatuses)) {
        if (task.completedAt) {
          delete task.completedAt;
        }
        if (typeof task.progress === 'number' && task.progress > 99) {
          task.progress = enforceTaskProgressStatusCap(task.status, task.progress, taskStatuses);
        }
      }

      task.revision = (task.revision || 1) + 1;
      task.updatedAt = nowIso;

      const rawUndoableChanges = computeUndoableTaskChanges(prevTaskSnapshot, task);
      const undoableChanges = isParentAfterPatch
        ? rawUndoableChanges.filter((c) => c.field !== 'progress')
        : rawUndoableChanges;
      let changeActivityLog: Record<string, any> | null = null;
      const prevLogsSnapshotForPatch =
        undoableChanges.length > 0
          ? Array.isArray(appState.activityLogs)
            ? [...appState.activityLogs]
            : []
          : null;

      if (undoableChanges.length > 0) {
        if (!Array.isArray(appState.activityLogs)) {
          appState.activityLogs = [];
        }
        const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
        const { action, details } = buildTaskChangeActivityText({
          actorName,
          taskCode: task.code || task.id,
          changes: undoableChanges,
          taskStatuses,
          users: appState.users || [],
          tasks: appState.tasks || [],
          taskTypes: appState.variables?.taskTypes,
        });
        changeActivityLog = {
          id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
          projectId: task.projectId || undefined,
          taskId: task.id,
          userId: caller.id,
          action,
          ...(details ? { details } : {}),
          timestamp: nowIso,
          changes: undoableChanges,
        };
        appState.activityLogs.unshift(changeActivityLog);
        if (appState.activityLogs.length > 500) {
          appState.activityLogs = appState.activityLogs.slice(0, 500);
        }
      }

      const progressWeighting = settingsService.getEffectiveProgressWeighting();
      const newParentId = typeof task.parentId === 'string' && task.parentId.trim() ? task.parentId.trim() : null;
      const affectedTaskIds = new Set<string>();
      const alreadyBumpedIds = new Set<string>([task.id]);

      if (hasParentPatch && (oldParentId !== newParentId || oldProjectId !== task.projectId)) {
        if (oldProjectId && oldProjectId !== task.projectId && oldParentId) {
          const oldProjRec = reconcileParentCompletionOnReparent(appState.tasks || [], {
            movedTaskId: task.id,
            oldParentId,
            newParentId: null,
            projectId: oldProjectId,
            progressOptions: { weighting: progressWeighting, taskStatuses },
            nowIso,
          });
          const statusSet = new Set(oldProjRec.changedStatusParentIds);
          for (const updatedItem of oldProjRec.tasks) {
            const target = (appState.tasks || []).find((t: any) => t.id === updatedItem.id);
            if (!target || target.id === task.id) continue;
            if (statusSet.has(target.id)) {
              target.status = updatedItem.status;
              if ((updatedItem as any).completedAt) {
                target.completedAt = (updatedItem as any).completedAt;
              } else {
                delete target.completedAt;
              }
              target.updatedAt = nowIso;
              target.revision = (target.revision || 1) + 1;
              alreadyBumpedIds.add(target.id);
              affectedTaskIds.add(target.id);
            }
          }
        }

        const rec = reconcileParentCompletionOnReparent(appState.tasks || [], {
          movedTaskId: task.id,
          oldParentId: oldProjectId === task.projectId ? oldParentId : null,
          newParentId,
          projectId: task.projectId,
          progressOptions: { weighting: progressWeighting, taskStatuses },
          nowIso,
        });
        const statusSet = new Set(rec.changedStatusParentIds);
        const progressSet = new Set(rec.changedProgressTaskIds);
        for (const updatedItem of rec.tasks) {
          const target = (appState.tasks || []).find((t: any) => t.id === updatedItem.id);
          if (!target || target.id === task.id) continue;
          if (statusSet.has(target.id)) {
            target.status = updatedItem.status;
            if ((updatedItem as any).completedAt) {
              target.completedAt = (updatedItem as any).completedAt;
            } else {
              delete target.completedAt;
            }
            target.updatedAt = nowIso;
            target.revision = (target.revision || 1) + 1;
            alreadyBumpedIds.add(target.id);
            affectedTaskIds.add(target.id);
          }
          if (progressSet.has(target.id)) {
            target.progress = updatedItem.progress;
            affectedTaskIds.add(target.id);
          }
        }
      }

      const activatedProjectsRaw: any[] = [];
      const dependencyEvents: string[] = [];
      for (const pid of scopedProjectIds) {
        recomputeProjectProgress(appState, pid, {
          weighting: progressWeighting,
          taskStatuses,
        });
        maybeActivateWaitingParentTasks(
          appState,
          pid,
          todayIso,
          nowIso,
          caller,
          affectedTaskIds
        );
        for (const idItem of affectedTaskIds) {
          alreadyBumpedIds.add(idItem);
        }

        const depResult = applyDependencyRules(appState.tasks || [], {
          projectId: pid,
          today: todayIso,
          timezone,
          nowIso,
          statuses: taskStatuses,
          previousTasks: preMutationTasks,
        });
        for (const evt of depResult.events) {
          if (dependencyEvents.length < MAX_DEPENDENCY_EVENTS) {
            dependencyEvents.push(evt);
          }
        }
        if (
          applyTaskDependencyPatches(
            appState,
            depResult.patches,
            nowIso,
            task.id,
            affectedTaskIds,
            alreadyBumpedIds
          )
        ) {
          recomputeProjectProgress(appState, pid, {
            weighting: progressWeighting,
            taskStatuses,
          });
          maybeActivateWaitingParentTasks(
            appState,
            pid,
            todayIso,
            nowIso,
            caller,
            affectedTaskIds
          );
        }

        const actProj = maybeAutoActivateWaitingProject(appState, pid, caller, nowIso);
        if (actProj) activatedProjectsRaw.push(actProj);
      }

      const paymentSyncRes = syncPaymentLinksFromTask(appState, task, prevTaskSnapshot, {
        todayIso,
        nowIso,
        affectedTaskIds,
        alreadyBumpedIds,
      });

      const affectedTasks =
        affectedTaskIds.size > 0
          ? (appState.tasks || []).filter((t: any) => affectedTaskIds.has(t.id))
          : [];
      const activatedProjects = activatedProjectsRaw.map((proj) =>
        filterProjectForUser(proj, caller, permConfig)
      );
      const affectedProjects = paymentSyncRes.affectedProjects.map((proj) =>
        filterProjectForUser(proj, caller, permConfig)
      );

      let newRev: number;
      try {
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        for (const snap of prevLinkedProjectsSnapshot) {
          snap.project.costs = snap.costs;
          snap.project.quotations = snap.quotations;
          snap.project.paymentTranches = snap.paymentTranches;
          snap.project.revision = snap.revision;
        }
        if (prevLogsSnapshotForPatch) {
          appState.activityLogs = prevLogsSnapshotForPatch;
        }
        appState.revision = prevAppRevForPayment;
        throw saveErr;
      }

      res.json({
        success: true,
        task,
        revision: newRev,
        ...(changeActivityLog ? { activityLog: changeActivityLog } : {}),
        ...(affectedTasks.length > 0 ? { affectedTasks } : {}),
        ...(affectedProjects.length > 0 ? { affectedProjects } : {}),
        ...(dependencyEvents.length > 0 ? { events: dependencyEvents } : {}),
        ...(activatedProjects.length > 0 ? { activatedProjects } : {}),
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd aktualizacji zadania:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // DELETE /api/tasks/:id
  app.delete('/api/tasks/:id', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const { id } = req.params;
      const caller = (req as any).user;
      if (!canDeleteTasks(caller)) {
        return res.status(403).json({
          error:
            'Usuwanie zadań jest dostępne tylko dla administratora. Jeśli jesteś przypisany do zadania, możesz je anulować.',
        });
      }

      const task = (appState.tasks || []).find((t: any) => t.id === id);
      if (!task) {
        return res.status(404).json({ error: `Zadanie o ID "${id}" nie istnieje.` });
      }

      const targetProject = (appState.projects || []).find((p: any) => p.id === task.projectId);
      const deletedProjectId = task.projectId;
      const preDeleteProjectTasks = deletedProjectId
        ? (appState.tasks || [])
            .filter((t: any) => t && t.projectId === deletedProjectId)
            .map((t: any) => ({ ...t }))
        : [];
      const retentionDays = settingsService.getEffectiveTrashRetentionDays();
      // Uwaga dot. podzadań: moveTaskToTrash zachowuje dotychczasowe zachowanie — odłącza bezpośrednie
      // podzadania usuwanego zadania nadrzędnego (usuwa parentId, przenosząc je na poziom główny)
      // i zapisuje ich ID w links.childTaskIds, zamiast kaskadowo je usuwać.
      const { trashEntry, affectedProjects: deletedOrderProjects } = moveTaskToTrash(
        appState,
        task,
        caller,
        retentionDays,
        Date.now()
      );
      const nowIso = new Date().toISOString();
      const taskStatuses = appState.variables?.taskStatuses;
      const timezone = settingsService.getEffectiveReminderSettings().timezone;
      const todayIso = getTodayIsoInTimezone(timezone);
      const affectedTaskIds = new Set<string>();
      const alreadyBumpedIds = new Set<string>();
      let dependencyEvents: string[] = [];

      if (deletedProjectId) {
        const progressWeighting = settingsService.getEffectiveProgressWeighting();
        recomputeProjectProgress(appState, deletedProjectId, {
          weighting: progressWeighting,
          taskStatuses,
        });
        const depResult = applyDependencyRules(appState.tasks || [], {
          projectId: deletedProjectId,
          today: todayIso,
          timezone,
          nowIso,
          statuses: taskStatuses,
          previousTasks: preDeleteProjectTasks,
          skipParentAutoCompletion: true,
        });
        dependencyEvents = depResult.events;
        if (
          applyTaskDependencyPatches(
            appState,
            depResult.patches,
            nowIso,
            null,
            affectedTaskIds,
            alreadyBumpedIds
          )
        ) {
          recomputeProjectProgress(appState, deletedProjectId, {
            weighting: progressWeighting,
            taskStatuses,
          });
        }
        maybeAutoActivateWaitingProject(
          appState,
          deletedProjectId,
          caller,
          nowIso
        );
      }

      const affectedTasks =
        affectedTaskIds.size > 0
          ? (appState.tasks || []).filter((t: any) => affectedTaskIds.has(t.id))
          : [];
      const newRev = stateStore.bumpStateRevision();
      await stateStore.saveStateAtomicAsync();

      await stateStore.securityLogger
        .record('task_deleted', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: {
            taskId: task.id,
            taskKey: task.code || null,
            title: task.title || null,
            projectId: deletedProjectId || null,
            projectKey: targetProject?.key || null,
            trashId: trashEntry.id,
          },
        })
        .catch(() => {});

      const affectedProjects =
        deletedOrderProjects.length > 0
          ? deletedOrderProjects.map((p: any) =>
              filterProjectForUser(p, caller, appState.permissionConfig)
            )
          : [];

      res.json({
        success: true,
        revision: newRev,
        trashId: trashEntry.id,
        ...(affectedTasks.length > 0 ? { affectedTasks } : {}),
        ...(affectedProjects.length > 0 ? { affectedProjects } : {}),
        ...(dependencyEvents.length > 0 ? { events: dependencyEvents } : {}),
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd usuwania zadania:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/tasks/:id/delete-selected (P125 — wyłącznie administrator)
  app.post('/api/tasks/:id/delete-selected', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const { id } = req.params;
      const caller = (req as any).user;

      if (!canDeleteTasks(caller)) {
        return res.status(403).json({
          error:
            'Usuwanie zadań jest dostępne tylko dla administratora. Jeśli jesteś przypisany do zadania, możesz je anulować.',
        });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({
          error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).',
        });
      }

      const body = req.body || {};
      const task = (appState.tasks || []).find((t: any) => t && t.id === id);
      if (!task) {
        return res.status(404).json({ error: `Zadanie o ID "${id}" nie istnieje.` });
      }

      const rawIfMatch =
        req.headers['if-match'] ||
        (body.expectedRevision !== undefined ? String(body.expectedRevision) : null);
      if (rawIfMatch) {
        const cleanMatch = String(rawIfMatch).replace(/["W\/]/g, '').trim();
        const currentRev = String(task.revision !== undefined ? task.revision : 1);
        if (cleanMatch !== '*' && cleanMatch !== currentRev) {
          return res.status(409).json({
            error: 'Konflikt wersji zadania (zostało zmodyfikowane przez innego użytkownika).',
            currentTask: task,
            revision: appState.revision,
          });
        }
      }

      if (!Array.isArray(body.taskIds) || body.taskIds.length === 0) {
        return res.status(400).json({
          error: 'Nie wybrano żadnych zadań do usunięcia.',
        });
      }

      const targetProject = (appState.projects || []).find(
        (p: any) => p && p.id === task.projectId
      );
      const taskStatuses = appState.variables?.taskStatuses;
      const plan = buildTaskRemovalPlan(appState.tasks || [], task.id, 'delete', caller, {
        project: targetProject || null,
        permissionConfig: permConfig,
        taskStatuses,
      });

      const validation = validateRemovalSelection(plan, body.taskIds);
      if (!validation.valid) {
        return res.status(validation.errorStatus || 400).json({ error: validation.error });
      }
      if (validation.effectiveSelection.length === 0) {
        return res.status(400).json({ error: 'Nie wybrano żadnych zadań do usunięcia.' });
      }

      const taskById = new Map<string, any>();
      for (const t of appState.tasks || []) {
        if (t && t.id) taskById.set(t.id, t);
      }

      const selectedSet = new Set(validation.effectiveSelection);
      const selectedTasksForRevCheck = [
        task,
        ...validation.effectiveSelection
          .filter((tid) => tid !== task.id)
          .map((tid) => taskById.get(tid))
          .filter(Boolean),
      ];
      const revConflict = checkExpectedRevisionsMap(
        body.expectedRevisions,
        selectedTasksForRevCheck,
        appState
      );
      if (revConflict) {
        return res.status(revConflict.status).json(revConflict.body);
      }

      const deletedProjectId = task.projectId;
      const preDeleteProjectTasks = deletedProjectId
        ? (appState.tasks || [])
            .filter((t: any) => t && t.projectId === deletedProjectId)
            .map((t: any) => ({ ...t }))
        : [];
      const preProgressById = new Map<string, number>();
      if (deletedProjectId) {
        for (const t of appState.tasks || []) {
          if (t && t.id && t.projectId === deletedProjectId) {
            preProgressById.set(t.id, Number(t.progress ?? 0));
          }
        }
      }
      const preDeleteRefsById = new Map<string, { blocking: string; deps: string }>();
      for (const t of appState.tasks || []) {
        if (!t || !t.id || selectedSet.has(t.id)) continue;
        preDeleteRefsById.set(t.id, {
          blocking: serializeIdList(t.blockingTaskIds),
          deps: serializeIdList(t.dependencies),
        });
      }

      // Usuwaj od najgłębszych podzadań w górę, aby zachować parentId w wpisach kosza dzieci
      const planItemById = new Map(plan.items.map((item) => [item.id, item]));
      const orderedToDelete = [...validation.effectiveSelection].sort((a, b) => {
        const da = planItemById.get(a)?.depth ?? 0;
        const db = planItemById.get(b)?.depth ?? 0;
        return db - da;
      });

      const retentionDays = settingsService.getEffectiveTrashRetentionDays();
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const removedIds: string[] = [];
      const removedCodes: string[] = [];
      const trashIds: string[] = [];
      const deletedOrderProjectsMap = new Map<string, any>();

      for (const tid of orderedToDelete) {
        const targetTask = (appState.tasks || []).find((t: any) => t && t.id === tid);
        if (!targetTask) continue;
        const { trashEntry, affectedProjects: orderAffected } = moveTaskToTrash(
          appState,
          targetTask,
          caller,
          retentionDays,
          nowMs
        );
        for (const ap of orderAffected) {
          if (ap && ap.id) deletedOrderProjectsMap.set(ap.id, ap);
        }
        removedIds.push(targetTask.id);
        removedCodes.push(targetTask.code || targetTask.id);
        trashIds.push(trashEntry.id);
      }

      const affectedTaskIds = new Set<string>();
      const alreadyBumpedIds = new Set<string>();

      // Podbij revision dla pozostałych zadań, którym wyczyszczono referencje do usuniętych blokad
      for (const t of appState.tasks || []) {
        if (!t || !t.id) continue;
        const prevRef = preDeleteRefsById.get(t.id);
        if (!prevRef) continue;
        if (
          prevRef.blocking !== serializeIdList(t.blockingTaskIds) ||
          prevRef.deps !== serializeIdList(t.dependencies)
        ) {
          t.revision = (t.revision || 1) + 1;
          t.updatedAt = nowIso;
          alreadyBumpedIds.add(t.id);
          affectedTaskIds.add(t.id);
        }
      }

      if (!Array.isArray(appState.activityLogs)) {
        appState.activityLogs = [];
      }
      const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
      appState.activityLogs.unshift({
        id: `act-${nowMs}-${crypto.randomUUID().slice(0, 8)}`,
        projectId: deletedProjectId || undefined,
        taskId: task.id,
        userId: caller.id,
        action: `${actorName} usunął wybrane zadania (tryb: delete_selected): ${removedCodes.join(', ')}`,
        timestamp: nowIso,
      });
      if (appState.activityLogs.length > 500) {
        appState.activityLogs = appState.activityLogs.slice(0, 500);
      }

      const timezone = settingsService.getEffectiveReminderSettings().timezone;
      const todayIso = getTodayIsoInTimezone(timezone);
      let dependencyEvents: string[] = [];
      let activatedProject: any = null;

      if (deletedProjectId) {
        const progressWeighting = settingsService.getEffectiveProgressWeighting();
        recomputeProjectProgress(appState, deletedProjectId, {
          weighting: progressWeighting,
          taskStatuses,
        });
        markProgressChangedTasks(
          appState,
          deletedProjectId,
          preProgressById,
          nowIso,
          affectedTaskIds,
          alreadyBumpedIds
        );
        maybeActivateWaitingParentTasks(
          appState,
          deletedProjectId,
          todayIso,
          nowIso,
          caller,
          affectedTaskIds
        );
        for (const idItem of affectedTaskIds) {
          alreadyBumpedIds.add(idItem);
        }

        const depResult = applyDependencyRules(appState.tasks || [], {
          projectId: deletedProjectId,
          today: todayIso,
          timezone,
          nowIso,
          statuses: taskStatuses,
          previousTasks: preDeleteProjectTasks,
          skipParentAutoCompletion: true,
        });
        dependencyEvents = depResult.events.slice(0, MAX_DEPENDENCY_EVENTS);
        if (
          applyTaskDependencyPatches(
            appState,
            depResult.patches,
            nowIso,
            null,
            affectedTaskIds,
            alreadyBumpedIds
          )
        ) {
          recomputeProjectProgress(appState, deletedProjectId, {
            weighting: progressWeighting,
            taskStatuses,
          });
          markProgressChangedTasks(
            appState,
            deletedProjectId,
            preProgressById,
            nowIso,
            affectedTaskIds,
            alreadyBumpedIds
          );
          maybeActivateWaitingParentTasks(
            appState,
            deletedProjectId,
            todayIso,
            nowIso,
            caller,
            affectedTaskIds
          );
        }
        activatedProject = maybeAutoActivateWaitingProject(
          appState,
          deletedProjectId,
          caller,
          nowIso
        );
      }

      const affectedTasks =
        affectedTaskIds.size > 0
          ? (appState.tasks || []).filter((t: any) => affectedTaskIds.has(t.id))
          : [];
      const newRev = stateStore.bumpStateRevision();
      await stateStore.saveStateAtomicAsync();

      await stateStore.securityLogger
        .record('task_deleted', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: {
            mode: 'delete_selected',
            taskId: task.id,
            taskKey: task.code || null,
            title: task.title || null,
            projectId: deletedProjectId || null,
            projectKey: targetProject?.key || null,
            removedIds,
            taskKeys: removedCodes,
            trashIds,
          },
        })
        .catch(() => {});

      const affectedProjects =
        deletedOrderProjectsMap.size > 0
          ? Array.from(deletedOrderProjectsMap.values()).map((p: any) =>
              filterProjectForUser(p, caller, permConfig)
            )
          : [];

      res.json({
        success: true,
        revision: newRev,
        removedIds,
        trashIds,
        ...(affectedTasks.length > 0 ? { affectedTasks } : {}),
        ...(affectedProjects.length > 0 ? { affectedProjects } : {}),
        ...(dependencyEvents.length > 0 ? { events: dependencyEvents } : {}),
        ...(activatedProject
          ? { activatedProjects: [filterProjectForUser(activatedProject, caller, permConfig)] }
          : {}),
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd usuwania wybranych zadań:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/tasks/:id/cancel
  app.post('/api/tasks/:id/cancel', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const { id } = req.params;
      const caller = (req as any).user;

      if (!canWrite(caller, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do anulowania zadań.' });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({
          error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).',
        });
      }

      const body = req.body || {};
      const task = (appState.tasks || []).find((t: any) => t && t.id === id);
      if (!task) {
        return res.status(404).json({ error: `Zadanie o ID "${id}" nie zostało znalezione.` });
      }

      const targetProject = (appState.projects || []).find(
        (p: any) => p && p.id === task.projectId
      );
      const taskStatuses = appState.variables?.taskStatuses;

      const rawIfMatch =
        req.headers['if-match'] ||
        (body.expectedRevision !== undefined ? String(body.expectedRevision) : null);
      if (rawIfMatch) {
        const cleanMatch = String(rawIfMatch).replace(/["W\/]/g, '').trim();
        const currentRev = String(task.revision !== undefined ? task.revision : 1);
        if (cleanMatch !== '*' && cleanMatch !== currentRev) {
          return res.status(409).json({
            error: 'Konflikt wersji zadania (zostało zmodyfikowane przez innego użytkownika).',
            currentTask: task,
            revision: appState.revision,
          });
        }
      }

      // P125: tryb z jawną listą wybranych zadań (taskIds)
      if (body.taskIds !== undefined) {
        if (!Array.isArray(body.taskIds) || body.taskIds.length === 0) {
          return res.status(400).json({ error: 'Nie wybrano żadnych zadań do anulowania.' });
        }

        let trimmedReasonSelected = '';
        if (body.reason !== undefined && body.reason !== null) {
          if (typeof body.reason !== 'string') {
            return res.status(400).json({ error: 'Powód anulowania musi być tekstem.' });
          }
          trimmedReasonSelected = body.reason.trim();
          if (trimmedReasonSelected.length > FIELD_LIMITS.cancelReason) {
            return res.status(400).json({
              error: `Powód anulowania może mieć maksymalnie ${FIELD_LIMITS.cancelReason} znaków.`,
            });
          }
        }

        const plan = buildTaskRemovalPlan(appState.tasks || [], task.id, 'cancel', caller, {
          project: targetProject || null,
          permissionConfig: permConfig,
          taskStatuses,
        });
        const validation = validateRemovalSelection(plan, body.taskIds);
        if (!validation.valid) {
          return res.status(validation.errorStatus || 400).json({ error: validation.error });
        }
        if (validation.effectiveSelection.length === 0) {
          return res.status(400).json({ error: 'Nie wybrano żadnych zadań do anulowania.' });
        }

        const taskById = new Map<string, any>();
        for (const t of appState.tasks || []) {
          if (t && t.id) taskById.set(t.id, t);
        }

        const selectedSet = new Set(validation.effectiveSelection);
        const selectedTasksForRevCheck = [
          task,
          ...validation.effectiveSelection
            .filter((tid) => tid !== task.id)
            .map((tid) => taskById.get(tid))
            .filter(Boolean),
        ];
        const revConflict = checkExpectedRevisionsMap(
          body.expectedRevisions,
          selectedTasksForRevCheck,
          appState
        );
        if (revConflict) {
          return res.status(revConflict.status).json(revConflict.body);
        }

        const projectId = task.projectId;
        const nowIso = new Date().toISOString();
        const timezone = settingsService.getEffectiveReminderSettings().timezone;
        const todayIso = getTodayIsoInTimezone(timezone);
        const progressWeighting = settingsService.getEffectiveProgressWeighting();

        const preMutationProjectTasks = projectId
          ? (appState.tasks || [])
              .filter((t: any) => t && t.projectId === projectId)
              .map((t: any) => ({ ...t }))
          : [];
        const preProgressById = new Map<string, number>();
        if (projectId) {
          for (const t of appState.tasks || []) {
            if (t && t.id && t.projectId === projectId) {
              preProgressById.set(t.id, Number(t.progress ?? 0));
            }
          }
        }

        const affectedTaskIds = new Set<string>();
        const alreadyBumpedIds = new Set<string>();
        const cancelledIds: string[] = [];
        const cancelledCodes: string[] = [];

        for (const tid of validation.effectiveSelection) {
          const targetTask = taskById.get(tid);
          if (!targetTask) continue;
          const topAncestorId = resolveTopSelectedAncestorId(
            targetTask,
            selectedSet,
            taskById,
            projectId
          );
          targetTask.status = 'cancelled';
          targetTask.cancelledAt = nowIso;
          targetTask.cancelledBy = caller.id;
          if (topAncestorId) {
            targetTask.cancelledWithParentId = topAncestorId;
          } else {
            delete targetTask.cancelledWithParentId;
          }
          if (trimmedReasonSelected) {
            targetTask.cancelReason = trimmedReasonSelected;
          } else {
            delete targetTask.cancelReason;
          }
          targetTask.revision = (targetTask.revision || 1) + 1;
          targetTask.updatedAt = nowIso;
          affectedTaskIds.add(targetTask.id);
          alreadyBumpedIds.add(targetTask.id);
          cancelledIds.push(targetTask.id);
          cancelledCodes.push(targetTask.code || targetTask.id);
        }

        const orderCleanupSelected = removeBlockingTaskIdsFromOrders(appState, cancelledIds);

        if (!Array.isArray(appState.activityLogs)) {
          appState.activityLogs = [];
        }
        const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
        appState.activityLogs.unshift({
          id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
          projectId: projectId || undefined,
          taskId: task.id,
          userId: caller.id,
          action: `${actorName} anulował wybrane zadania (tryb: cancel_selected): ${cancelledCodes.join(', ')}${trimmedReasonSelected ? ` (powód: ${trimmedReasonSelected})` : ''}`,
          timestamp: nowIso,
        });
        if (appState.activityLogs.length > 500) {
          appState.activityLogs = appState.activityLogs.slice(0, 500);
        }

        let dependencyEvents: string[] = [];
        let activatedProject: any = null;
        if (projectId) {
          recomputeProjectProgress(appState, projectId, {
            weighting: progressWeighting,
            taskStatuses,
          });
          markProgressChangedTasks(
            appState,
            projectId,
            preProgressById,
            nowIso,
            affectedTaskIds,
            alreadyBumpedIds
          );
          maybeActivateWaitingParentTasks(
            appState,
            projectId,
            todayIso,
            nowIso,
            caller,
            affectedTaskIds
          );
          for (const idItem of affectedTaskIds) {
            alreadyBumpedIds.add(idItem);
          }

          const depResult = applyDependencyRules(appState.tasks || [], {
            projectId,
            today: todayIso,
            timezone,
            nowIso,
            statuses: taskStatuses,
            previousTasks: preMutationProjectTasks,
          });
          dependencyEvents = depResult.events.slice(0, MAX_DEPENDENCY_EVENTS);
          if (
            applyTaskDependencyPatches(
              appState,
              depResult.patches,
              nowIso,
              null,
              affectedTaskIds,
              alreadyBumpedIds
            )
          ) {
            recomputeProjectProgress(appState, projectId, {
              weighting: progressWeighting,
              taskStatuses,
            });
            markProgressChangedTasks(
              appState,
              projectId,
              preProgressById,
              nowIso,
              affectedTaskIds,
              alreadyBumpedIds
            );
            maybeActivateWaitingParentTasks(
              appState,
              projectId,
              todayIso,
              nowIso,
              caller,
              affectedTaskIds
            );
          }
          activatedProject = maybeAutoActivateWaitingProject(
            appState,
            projectId,
            caller,
            nowIso
          );
        }

        const affectedTasks =
          affectedTaskIds.size > 0
            ? (appState.tasks || []).filter((t: any) => affectedTaskIds.has(t.id))
            : [];
        const newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();

        await stateStore.securityLogger
          .record('task_cancelled', {
            userId: caller.id,
            ip: getClientIp(req),
            userAgent: (req.headers['user-agent'] || '').slice(0, 100),
            details: {
              mode: 'cancel_selected',
              taskId: task.id,
              taskKey: task.code || null,
              title: task.title || null,
              projectId: projectId || null,
              projectKey: targetProject?.key || null,
              reason: trimmedReasonSelected || null,
              cancelledIds,
              taskKeys: cancelledCodes,
              cascadedCount: Math.max(0, cancelledIds.length - (selectedSet.has(task.id) ? 1 : 0)),
            },
          })
          .catch(() => {});

        const affectedProjectsSelected =
          orderCleanupSelected.affectedProjects.length > 0
            ? orderCleanupSelected.affectedProjects.map((p: any) =>
                filterProjectForUser(p, caller, permConfig)
              )
            : [];

        return res.json({
          success: true,
          task,
          cancelledIds,
          revision: newRev,
          ...(affectedTasks.length > 0 ? { affectedTasks } : {}),
          ...(affectedProjectsSelected.length > 0 ? { affectedProjects: affectedProjectsSelected } : {}),
          ...(dependencyEvents.length > 0 ? { events: dependencyEvents } : {}),
          ...(activatedProject
            ? { activatedProjects: [filterProjectForUser(activatedProject, caller, permConfig)] }
            : {}),
        });
      }

      if (!canCancelTask(caller, task, targetProject || null, permConfig)) {
        return res.status(403).json({
          error: 'Anulować zadanie może wyłącznie administrator lub osoba przypisana do zadania.',
        });
      }

      if (isTaskCancelled(task)) {
        return res.status(400).json({ error: 'Zadanie jest już anulowane.' });
      }
      if (isTaskCompleted(task, taskStatuses)) {
        return res.status(400).json({ error: 'Zadania ukończonego nie można anulować.' });
      }

      let trimmedReason = '';
      if (body.reason !== undefined && body.reason !== null) {
        if (typeof body.reason !== 'string') {
          return res.status(400).json({ error: 'Powód anulowania musi być tekstem.' });
        }
        trimmedReason = body.reason.trim();
        if (trimmedReason.length > FIELD_LIMITS.cancelReason) {
          return res.status(400).json({
            error: `Powód anulowania może mieć maksymalnie ${FIELD_LIMITS.cancelReason} znaków.`,
          });
        }
      }

      const projectId = task.projectId;
      const nowIso = new Date().toISOString();
      const timezone = settingsService.getEffectiveReminderSettings().timezone;
      const todayIso = getTodayIsoInTimezone(timezone);
      const progressWeighting = settingsService.getEffectiveProgressWeighting();

      const preMutationProjectTasks = projectId
        ? (appState.tasks || [])
            .filter((t: any) => t && t.projectId === projectId)
            .map((t: any) => ({ ...t }))
        : [];

      // Zbierz wszystkich potomków w tym samym projekcie (BFS z ochroną przed cyklami)
      const descendants: any[] = [];
      const visited = new Set<string>([task.id]);
      const queue: string[] = [task.id];
      while (queue.length > 0) {
        const currParentId = queue.shift()!;
        for (const candidate of appState.tasks || []) {
          if (!candidate || !candidate.id || visited.has(candidate.id)) continue;
          if (candidate.projectId !== projectId) continue;
          const pId = typeof candidate.parentId === 'string' ? candidate.parentId.trim() : '';
          if (pId === currParentId) {
            visited.add(candidate.id);
            descendants.push(candidate);
            queue.push(candidate.id);
          }
        }
      }

      task.status = 'cancelled';
      task.cancelledAt = nowIso;
      task.cancelledBy = caller.id;
      delete task.cancelledWithParentId;
      if (trimmedReason) {
        task.cancelReason = trimmedReason;
      } else {
        delete task.cancelReason;
      }
      task.revision = (task.revision || 1) + 1;
      task.updatedAt = nowIso;

      const affectedTaskIds = new Set<string>();
      const alreadyBumpedIds = new Set<string>([task.id]);
      const cascadedIds: string[] = [];

      for (const child of descendants) {
        if (isTaskCancelled(child) || isTaskCompleted(child, taskStatuses)) {
          continue;
        }
        child.status = 'cancelled';
        child.cancelledAt = nowIso;
        child.cancelledBy = caller.id;
        child.cancelledWithParentId = task.id;
        if (trimmedReason) {
          child.cancelReason = trimmedReason;
        } else {
          delete child.cancelReason;
        }
        child.revision = (child.revision || 1) + 1;
        child.updatedAt = nowIso;
        affectedTaskIds.add(child.id);
        alreadyBumpedIds.add(child.id);
        cascadedIds.push(child.id);
      }

      const orderCleanup = removeBlockingTaskIdsFromOrders(appState, [task.id, ...cascadedIds]);

      if (!Array.isArray(appState.activityLogs)) {
        appState.activityLogs = [];
      }
      const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
      appState.activityLogs.unshift({
        id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
        projectId: projectId || undefined,
        taskId: task.id,
        userId: caller.id,
        action: `${actorName} anulował zadanie [${task.code || task.id}]${trimmedReason ? ` (powód: ${trimmedReason})` : ''}`,
        timestamp: nowIso,
      });
      if (appState.activityLogs.length > 500) {
        appState.activityLogs = appState.activityLogs.slice(0, 500);
      }

      let dependencyEvents: string[] = [];
      let activatedProject: any = null;
      if (projectId) {
        recomputeProjectProgress(appState, projectId, {
          weighting: progressWeighting,
          taskStatuses,
        });
        maybeActivateWaitingParentTasks(
          appState,
          projectId,
          todayIso,
          nowIso,
          caller,
          affectedTaskIds
        );
        for (const idItem of affectedTaskIds) {
          alreadyBumpedIds.add(idItem);
        }

        const depResult = applyDependencyRules(appState.tasks || [], {
          projectId,
          today: todayIso,
          timezone,
          nowIso,
          statuses: taskStatuses,
          previousTasks: preMutationProjectTasks,
        });
        dependencyEvents = depResult.events.slice(0, MAX_DEPENDENCY_EVENTS);
        if (
          applyTaskDependencyPatches(
            appState,
            depResult.patches,
            nowIso,
            task.id,
            affectedTaskIds,
            alreadyBumpedIds
          )
        ) {
          recomputeProjectProgress(appState, projectId, {
            weighting: progressWeighting,
            taskStatuses,
          });
          maybeActivateWaitingParentTasks(
            appState,
            projectId,
            todayIso,
            nowIso,
            caller,
            affectedTaskIds
          );
        }
        activatedProject = maybeAutoActivateWaitingProject(
          appState,
          projectId,
          caller,
          nowIso
        );
      }

      const affectedTasks =
        affectedTaskIds.size > 0
          ? (appState.tasks || []).filter((t: any) => affectedTaskIds.has(t.id))
          : [];
      const newRev = stateStore.bumpStateRevision();
      await stateStore.saveStateAtomicAsync();

      await stateStore.securityLogger
        .record('task_cancelled', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: {
            taskId: task.id,
            taskKey: task.code || null,
            title: task.title || null,
            projectId: projectId || null,
            projectKey: targetProject?.key || null,
            reason: trimmedReason || null,
            cascadedCount: cascadedIds.length,
          },
        })
        .catch(() => {});

      const affectedProjects =
        orderCleanup.affectedProjects.length > 0
          ? orderCleanup.affectedProjects.map((p: any) =>
              filterProjectForUser(p, caller, permConfig)
            )
          : [];

      res.json({
        success: true,
        task,
        revision: newRev,
        ...(affectedTasks.length > 0 ? { affectedTasks } : {}),
        ...(affectedProjects.length > 0 ? { affectedProjects } : {}),
        ...(dependencyEvents.length > 0 ? { events: dependencyEvents } : {}),
        ...(activatedProject
          ? { activatedProjects: [filterProjectForUser(activatedProject, caller, permConfig)] }
          : {}),
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd anulowania zadania:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/tasks/:id/restore
  app.post('/api/tasks/:id/restore', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const { id } = req.params;
      const caller = (req as any).user;

      if (!canWrite(caller, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do przywracania zadań.' });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({
          error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).',
        });
      }

      const body = req.body || {};
      const task = (appState.tasks || []).find((t: any) => t && t.id === id);
      if (!task) {
        return res.status(404).json({ error: `Zadanie o ID "${id}" nie zostało znalezione.` });
      }

      const targetProject = (appState.projects || []).find(
        (p: any) => p && p.id === task.projectId
      );
      if (!canRestoreCancelledTask(caller, task, targetProject || null, permConfig)) {
        return res.status(403).json({
          error: 'Przywrócić anulowane zadanie może wyłącznie administrator lub osoba przypisana do zadania.',
        });
      }

      const rawIfMatch =
        req.headers['if-match'] ||
        (body.expectedRevision !== undefined ? String(body.expectedRevision) : null);
      if (rawIfMatch) {
        const cleanMatch = String(rawIfMatch).replace(/["W\/]/g, '').trim();
        const currentRev = String(task.revision !== undefined ? task.revision : 1);
        if (cleanMatch !== '*' && cleanMatch !== currentRev) {
          return res.status(409).json({
            error: 'Konflikt wersji zadania (zostało zmodyfikowane przez innego użytkownika).',
            currentTask: task,
            revision: appState.revision,
          });
        }
      }

      if (!isTaskCancelled(task)) {
        return res.status(400).json({ error: 'Zadanie nie jest anulowane.' });
      }

      const parentCascadeId =
        typeof task.cancelledWithParentId === 'string' ? task.cancelledWithParentId.trim() : '';
      if (parentCascadeId) {
        const cascadeParent = (appState.tasks || []).find(
          (t: any) => t && t.id === parentCascadeId
        );
        if (cascadeParent && isTaskCancelled(cascadeParent)) {
          return res.status(400).json({
            error:
              'Zadanie zostało anulowane razem z zadaniem nadrzędnym. Najpierw przywróć zadanie nadrzędne.',
          });
        }
      }

      const projectId = task.projectId;
      const nowIso = new Date().toISOString();
      const timezone = settingsService.getEffectiveReminderSettings().timezone;
      const todayIso = getTodayIsoInTimezone(timezone);
      const progressWeighting = settingsService.getEffectiveProgressWeighting();
      const taskStatuses = appState.variables?.taskStatuses;

      const preMutationProjectTasks = projectId
        ? (appState.tasks || [])
            .filter((t: any) => t && t.projectId === projectId)
            .map((t: any) => ({ ...t }))
        : [];

      task.status = 'to_do';
      delete task.cancelledAt;
      delete task.cancelledBy;
      delete task.cancelReason;
      delete task.cancelledWithParentId;
      task.revision = (task.revision || 1) + 1;
      task.updatedAt = nowIso;

      const affectedTaskIds = new Set<string>();
      const alreadyBumpedIds = new Set<string>([task.id]);
      const restoredChildIds: string[] = [];

      // Zbierz poddrzewo potomków i przywróć te, które mają cancelledWithParentId === task.id
      const subtreeDescendants: any[] = [];
      const visited = new Set<string>([task.id]);
      const queue: string[] = [task.id];
      while (queue.length > 0) {
        const currParentId = queue.shift()!;
        for (const candidate of appState.tasks || []) {
          if (!candidate || !candidate.id || visited.has(candidate.id)) continue;
          if (candidate.projectId !== projectId) continue;
          const pId = typeof candidate.parentId === 'string' ? candidate.parentId.trim() : '';
          if (pId === currParentId) {
            visited.add(candidate.id);
            subtreeDescendants.push(candidate);
            queue.push(candidate.id);
          }
        }
      }

      for (const child of subtreeDescendants) {
        if (!isTaskCancelled(child) || child.cancelledWithParentId !== task.id) {
          continue;
        }
        child.status = 'to_do';
        delete child.cancelledAt;
        delete child.cancelledBy;
        delete child.cancelReason;
        delete child.cancelledWithParentId;
        child.revision = (child.revision || 1) + 1;
        child.updatedAt = nowIso;
        affectedTaskIds.add(child.id);
        alreadyBumpedIds.add(child.id);
        restoredChildIds.push(child.id);
      }

      if (!Array.isArray(appState.activityLogs)) {
        appState.activityLogs = [];
      }
      const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
      appState.activityLogs.unshift({
        id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
        projectId: projectId || undefined,
        taskId: task.id,
        userId: caller.id,
        action: `${actorName} przywrócił anulowane zadanie [${task.code || task.id}]`,
        timestamp: nowIso,
      });
      if (appState.activityLogs.length > 500) {
        appState.activityLogs = appState.activityLogs.slice(0, 500);
      }

      let dependencyEvents: string[] = [];
      let activatedProject: any = null;
      if (projectId) {
        recomputeProjectProgress(appState, projectId, {
          weighting: progressWeighting,
          taskStatuses,
        });
        maybeActivateWaitingParentTasks(
          appState,
          projectId,
          todayIso,
          nowIso,
          caller,
          affectedTaskIds
        );
        for (const idItem of affectedTaskIds) {
          alreadyBumpedIds.add(idItem);
        }

        const depResult = applyDependencyRules(appState.tasks || [], {
          projectId,
          today: todayIso,
          timezone,
          nowIso,
          statuses: taskStatuses,
          previousTasks: preMutationProjectTasks,
        });
        dependencyEvents = depResult.events.slice(0, MAX_DEPENDENCY_EVENTS);
        if (
          applyTaskDependencyPatches(
            appState,
            depResult.patches,
            nowIso,
            task.id,
            affectedTaskIds,
            alreadyBumpedIds
          )
        ) {
          recomputeProjectProgress(appState, projectId, {
            weighting: progressWeighting,
            taskStatuses,
          });
          maybeActivateWaitingParentTasks(
            appState,
            projectId,
            todayIso,
            nowIso,
            caller,
            affectedTaskIds
          );
        }
        activatedProject = maybeAutoActivateWaitingProject(
          appState,
          projectId,
          caller,
          nowIso
        );
      }

      const affectedTasks =
        affectedTaskIds.size > 0
          ? (appState.tasks || []).filter((t: any) => affectedTaskIds.has(t.id))
          : [];
      const newRev = stateStore.bumpStateRevision();
      await stateStore.saveStateAtomicAsync();

      await stateStore.securityLogger
        .record('task_restored', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: {
            taskId: task.id,
            taskKey: task.code || null,
            title: task.title || null,
            projectId: projectId || null,
            projectKey: targetProject?.key || null,
            restoredChildrenCount: restoredChildIds.length,
          },
        })
        .catch(() => {});

      res.json({
        success: true,
        task,
        revision: newRev,
        ...(affectedTasks.length > 0 ? { affectedTasks } : {}),
        ...(dependencyEvents.length > 0 ? { events: dependencyEvents } : {}),
        ...(activatedProject
          ? { activatedProjects: [filterProjectForUser(activatedProject, caller, permConfig)] }
          : {}),
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd przywracania zadania:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/tasks/:id/reschedule (P129 — atomowe przesuwanie terminów z podzadaniami i kaskadą)
  app.post('/api/tasks/:id/reschedule', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const { id } = req.params;
      const caller = (req as any).user;

      if (!canWrite(caller, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do edycji terminów zadań.' });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({
          error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).',
        });
      }

      const body = req.body || {};
      const task = (appState.tasks || []).find((t: any) => t && t.id === id);
      if (!task) {
        return res.status(404).json({ error: `Zadanie o ID "${id}" nie zostało znalezione.` });
      }

      const targetProject = (appState.projects || []).find(
        (p: any) => p && p.id === task.projectId
      );
      if (
        !can(
          caller,
          'tasks.edit',
          { type: 'task', task, project: targetProject || null },
          permConfig
        )
      ) {
        return res.status(403).json({
          error: 'Brak uprawnień do edycji terminów zadania w tym projekcie.',
        });
      }

      const rawIfMatch =
        req.headers['if-match'] ||
        (body.expectedRevision !== undefined ? String(body.expectedRevision) : null);
      if (rawIfMatch) {
        const cleanMatch = String(rawIfMatch).replace(/["W\/]/g, '').trim();
        const currentRev = String(task.revision !== undefined ? task.revision : 1);
        if (cleanMatch !== '*' && cleanMatch !== currentRev) {
          return res.status(409).json({
            error: 'Konflikt wersji zadania (zostało zmodyfikowane przez innego użytkownika).',
            currentTask: task,
            revision: appState.revision,
          });
        }
      }

      const taskStatuses = appState.variables?.taskStatuses;
      const orderNodes = collectContractorOrderScheduleNodes(appState, task.projectId);
      // Serwer samodzielnie wylicza zmiany przez planReschedule (ignoruje listę zmian od klienta)
      const plan = planReschedule(
        appState.tasks || [],
        task.id,
        body.startDate,
        body.dueDate,
        { statuses: taskStatuses, orders: orderNodes }
      );
      if (plan.error) {
        return res.status(400).json({ error: plan.error });
      }

      const plannedOrderChanges = Array.isArray(plan.orderChanges) ? plan.orderChanges : [];
      const plannedSkippedOrders = Array.isArray(plan.skippedOrders) ? plan.skippedOrders : [];

      if (plan.changes.length === 0 && plannedOrderChanges.length === 0) {
        return res.json({
          success: true,
          task,
          affectedTasks: [],
          events: [],
          skipped: plan.skipped,
          ...(plannedSkippedOrders.length > 0 ? { skippedOrders: plannedSkippedOrders } : {}),
          ...(plan.hasCycle ? { hasCycle: true } : {}),
          warnings: plan.warnings,
          revision: appState.revision,
        });
      }

      const taskById = new Map<string, any>();
      for (const t of appState.tasks || []) {
        if (t && t.id) taskById.set(t.id, t);
      }

      const plannedTasksForRevCheck = plan.changes
        .map((ch) => taskById.get(ch.id))
        .filter(Boolean);
      const revConflict = checkExpectedRevisionsMap(
        body.expectedRevisions,
        plannedTasksForRevCheck,
        appState
      );
      if (revConflict) {
        return res.status(revConflict.status).json(revConflict.body);
      }

      const projectId = task.projectId;
      const preProgressById = new Map<string, number>();
      if (projectId) {
        for (const t of appState.tasks || []) {
          if (t && t.id && t.projectId === projectId) {
            preProgressById.set(t.id, Number(t.progress ?? 0));
          }
        }
      }

      const nowIso = new Date().toISOString();
      const timezone = settingsService.getEffectiveReminderSettings().timezone;
      const todayIso = getTodayIsoInTimezone(timezone);
      const progressWeighting = settingsService.getEffectiveProgressWeighting();

      const oldStart = task.startDate;
      const oldDue = task.dueDate;
      const prevPrimaryRescheduleSnapshot = structuredClone(task);
      const affectedTaskIds = new Set<string>();
      const alreadyBumpedIds = new Set<string>();
      const rescheduledIds = new Set<string>();
      const rescheduleEvents: string[] = [];

      const preRescheduleTasksById = new Map<string, any>();
      const linkedPaymentProjects = new Set<any>();
      for (const change of plan.changes) {
        const target = taskById.get(change.id);
        if (!target) continue;
        const targets = findPaymentLinkedTargetsForTask(appState, target.id);
        if (targets.length > 0) {
          for (const lt of targets) {
            if (!can(caller, 'finance.edit', lt.project, permConfig)) {
              return res.status(403).json({
                error: 'Brak uprawnień do zmiany terminu zadania powiązanego z płatnością.',
              });
            }
            linkedPaymentProjects.add(lt.project);
          }
          preRescheduleTasksById.set(target.id, structuredClone(target));
        }
      }
      const orderTargetProjects = new Map<string, any>();
      const orderCostsToUpdate: Array<{ project: any; cost: any; change: (typeof plannedOrderChanges)[number] }> = [];
      for (const och of plannedOrderChanges) {
        const proj = (appState.projects || []).find((p: any) => p && p.id === och.projectId);
        if (!proj || !Array.isArray(proj.costs)) continue;
        const costObj = proj.costs.find((c: any) => c && c.id === och.costId);
        if (!costObj) continue;
        const canEditProjFinance = can(caller, 'finance.edit', proj, permConfig);
        const canEditProjContractors = can(
          caller,
          'contractors.edit',
          { type: 'contractor', companyId: proj.companyId },
          permConfig
        );
        if (!canEditProjFinance && !canEditProjContractors) {
          return res.status(403).json({
            error: 'Brak uprawnień do przesunięcia powiązanego zamówienia kontrahenta w tym projekcie.',
          });
        }
        const expectedProjRevRaw =
          body.expectedProjectRevisions && typeof body.expectedProjectRevisions === 'object'
            ? body.expectedProjectRevisions[proj.id]
            : body.expectedProjectRevision;
        if (expectedProjRevRaw !== undefined && expectedProjRevRaw !== null) {
          const currentProjRev = proj.revision !== undefined ? proj.revision : 1;
          if (String(expectedProjRevRaw).trim() !== String(currentProjRev)) {
            return res.status(409).json({
              error: 'Konflikt wersji projektu (zamówienie zostało zmodyfikowane przez innego użytkownika).',
              projectRevision: currentProjRev,
              revision: appState.revision,
            });
          }
        }
        orderTargetProjects.set(proj.id, proj);
        orderCostsToUpdate.push({ project: proj, cost: costObj, change: och });
      }

      const snapshotProjectsSet = new Set<any>(linkedPaymentProjects);
      for (const p of orderTargetProjects.values()) {
        snapshotProjectsSet.add(p);
      }

      const prevRescheduleProjectsSnapshot = Array.from(snapshotProjectsSet).map((p) => ({
        project: p,
        costs: Array.isArray(p.costs) ? structuredClone(p.costs) : p.costs,
        quotations: Array.isArray(p.quotations) ? structuredClone(p.quotations) : p.quotations,
        paymentTranches: Array.isArray(p.paymentTranches)
          ? structuredClone(p.paymentTranches)
          : p.paymentTranches,
        revision: p.revision,
      }));
      const prevAppRevReschedule = appState.revision || 0;

      for (const change of plan.changes) {
        const target = taskById.get(change.id);
        if (!target) continue;
        target.startDate = change.startDate;
        target.dueDate = change.dueDate;
        target.durationDays = calculateDaysBetween(change.startDate, change.dueDate);
        target.revision = (target.revision || 1) + 1;
        target.updatedAt = nowIso;
        alreadyBumpedIds.add(target.id);
        rescheduledIds.add(target.id);

        if (change.id !== task.id) {
          affectedTaskIds.add(target.id);
          if (rescheduleEvents.length < MAX_DEPENDENCY_EVENTS) {
            const label = target.code ? `[${target.code}]` : `[${target.id}]`;
            const reasonLabel =
              change.reason === 'subtask' ? 'podzadanie' : 'zadanie zablokowane';
            rescheduleEvents.push(
              `Przesunięto ${reasonLabel} ${label} "${target.title}" na ${change.startDate}–${change.dueDate} (${target.durationDays} dni).`
            );
          }
        }
      }

      const affectedOrderProjectsMap = new Map<string, any>();
      const affectedOrders: any[] = [];
      for (const item of orderCostsToUpdate) {
        const { project: proj, cost: costObj, change: och } = item;
        if (och.orderedAt) {
          costObj.orderedAt = och.orderedAt;
        }
        if (och.deliveryDueDate) {
          costObj.deliveryDueDate = och.deliveryDueDate;
        }
        affectedOrderProjectsMap.set(proj.id, proj);
        affectedOrders.push({
          costId: costObj.id,
          projectId: proj.id,
          title: costObj.title,
          orderedAt: costObj.orderedAt,
          deliveryDueDate: costObj.deliveryDueDate,
        });
        if (rescheduleEvents.length < MAX_DEPENDENCY_EVENTS) {
          const rangeLabel =
            och.orderedAt && och.deliveryDueDate
              ? `${och.orderedAt}–${och.deliveryDueDate}`
              : och.deliveryDueDate || och.orderedAt || '';
          rescheduleEvents.push(
            `Przesunięto zamówienie "${costObj.title}" na ${rangeLabel}.`
          );
        }
      }
      for (const proj of affectedOrderProjectsMap.values()) {
        proj.revision = (proj.revision || 1) + 1;
      }

      if (!Array.isArray(appState.activityLogs)) {
        appState.activityLogs = [];
      }
      const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
      const rescheduleUndoChanges = computeUndoableTaskChanges(prevPrimaryRescheduleSnapshot, task);
      const rescheduleActivityLog: Record<string, any> = {
        id: `act-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
        projectId: projectId || undefined,
        taskId: task.id,
        userId: caller.id,
        action: `${actorName} przesunął termin [${task.code || task.id}]: ${oldStart}–${oldDue} → ${task.startDate}–${task.dueDate} (zmieniono zadań: ${plan.changes.length})`,
        timestamp: nowIso,
        ...(rescheduleUndoChanges.length > 0 ? { changes: rescheduleUndoChanges } : {}),
      };
      appState.activityLogs.unshift(rescheduleActivityLog);
      if (appState.activityLogs.length > 500) {
        appState.activityLogs = appState.activityLogs.slice(0, 500);
      }

      let activatedProject: any = null;
      if (projectId) {
        recomputeProjectProgress(appState, projectId, {
          weighting: progressWeighting,
          taskStatuses,
        });
        markProgressChangedTasks(
          appState,
          projectId,
          preProgressById,
          nowIso,
          affectedTaskIds,
          alreadyBumpedIds
        );
        maybeActivateWaitingParentTasks(
          appState,
          projectId,
          todayIso,
          nowIso,
          caller,
          affectedTaskIds
        );
        for (const idItem of affectedTaskIds) {
          alreadyBumpedIds.add(idItem);
        }

        // Uruchom applyDependencyRules dla spójności statusów i nieobjętych zadań,
        // bez nadpisywania dat już przeliczonych przez planReschedule (zachowanie odstępów).
        const postRescheduleSnapshot = (appState.tasks || [])
          .filter((t: any) => t && t.projectId === projectId)
          .map((t: any) => ({ ...t }));
        const depResult = applyDependencyRules(appState.tasks || [], {
          projectId,
          today: todayIso,
          timezone,
          nowIso,
          statuses: taskStatuses,
          previousTasks: postRescheduleSnapshot,
        });
        const lockedOrSkippedIds = new Set<string>(plan.skipped.map((s) => s.id));
        const filteredPatches = new Map<string, Partial<any>>();
        let anyNonRescheduledDateShift = false;
        for (const [tid, depPatch] of depResult.patches.entries()) {
          const patchTarget = taskById.get(tid);
          const isProtectedTask =
            rescheduledIds.has(tid) ||
            lockedOrSkippedIds.has(tid) ||
            isTaskCancelled(patchTarget) ||
            isTaskLocked(patchTarget, taskStatuses) !== null;
          if (isProtectedTask) {
            const { startDate: _s, dueDate: _d, durationDays: _dur, ...nonDatePatch } = depPatch;
            if (Object.keys(nonDatePatch).some((k) => k !== 'updatedAt')) {
              filteredPatches.set(tid, nonDatePatch);
            }
          } else {
            filteredPatches.set(tid, depPatch);
            if (
              depPatch.startDate !== undefined ||
              depPatch.dueDate !== undefined ||
              depPatch.durationDays !== undefined
            ) {
              anyNonRescheduledDateShift = true;
            }
          }
        }
        if (filteredPatches.size > 0) {
          for (const evt of depResult.events) {
            if (
              !anyNonRescheduledDateShift &&
              evt.startsWith('Przesunięto termin zadania ')
            ) {
              continue;
            }
            if (rescheduleEvents.length < MAX_DEPENDENCY_EVENTS) {
              rescheduleEvents.push(evt);
            }
          }
        }
        if (
          applyTaskDependencyPatches(
            appState,
            filteredPatches,
            nowIso,
            task.id,
            affectedTaskIds,
            alreadyBumpedIds
          )
        ) {
          recomputeProjectProgress(appState, projectId, {
            weighting: progressWeighting,
            taskStatuses,
          });
          markProgressChangedTasks(
            appState,
            projectId,
            preProgressById,
            nowIso,
            affectedTaskIds,
            alreadyBumpedIds
          );
          maybeActivateWaitingParentTasks(
            appState,
            projectId,
            todayIso,
            nowIso,
            caller,
            affectedTaskIds
          );
        }
        activatedProject = maybeAutoActivateWaitingProject(
          appState,
          projectId,
          caller,
          nowIso
        );
      }

      const paymentAffectedProjectsMap = new Map<string, any>();
      for (const [tid, prevSnap] of preRescheduleTasksById.entries()) {
        const movedTask = taskById.get(tid);
        if (!movedTask) continue;
        const pSync = syncPaymentLinksFromTask(appState, movedTask, prevSnap, {
          todayIso,
          nowIso,
          affectedTaskIds,
          alreadyBumpedIds,
        });
        for (const ap of pSync.affectedProjects) {
          paymentAffectedProjectsMap.set(ap.id, ap);
        }
      }
      const combinedAffectedProjectsMap = new Map<string, any>(paymentAffectedProjectsMap);
      for (const [pid, proj] of affectedOrderProjectsMap.entries()) {
        combinedAffectedProjectsMap.set(pid, proj);
      }
      const affectedProjects = Array.from(combinedAffectedProjectsMap.values()).map((proj) =>
        filterProjectForUser(proj, caller, permConfig)
      );

      const affectedTasks =
        affectedTaskIds.size > 0
          ? (appState.tasks || []).filter((t: any) => affectedTaskIds.has(t.id) && t.id !== task.id)
          : [];
      let newRev: number;
      try {
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        for (const snap of prevRescheduleProjectsSnapshot) {
          snap.project.costs = snap.costs;
          snap.project.quotations = snap.quotations;
          snap.project.paymentTranches = snap.paymentTranches;
          snap.project.revision = snap.revision;
        }
        appState.revision = prevAppRevReschedule;
        throw saveErr;
      }

      res.json({
        success: true,
        task,
        affectedTasks,
        ...(affectedProjects.length > 0 ? { affectedProjects } : {}),
        ...(affectedOrders.length > 0 ? { affectedOrders } : {}),
        events: rescheduleEvents,
        skipped: plan.skipped,
        ...(plannedSkippedOrders.length > 0 ? { skippedOrders: plannedSkippedOrders } : {}),
        ...(plan.hasCycle ? { hasCycle: true } : {}),
        warnings: plan.warnings,
        revision: newRev,
        ...(activatedProject
          ? { activatedProjects: [filterProjectForUser(activatedProject, caller, permConfig)] }
          : {}),
        activityLog: rescheduleActivityLog,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd przesuwania terminów zadania:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/tasks/:id/history/:logId/undo (P182)
  app.post('/api/tasks/:id/history/:logId/undo', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const { id, logId } = req.params;
      const caller = (req as any).user;

      if (!canWrite(caller, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do cofania zmian zadań.' });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const task = (appState.tasks || []).find((t: any) => t.id === id);
      if (!task) {
        return res.status(404).json({ error: `Zadanie o ID "${id}" nie zostało znalezione.` });
      }

      const targetProject = (appState.projects || []).find((p: any) => p.id === task.projectId);
      if (!can(caller, 'tasks.edit', { type: 'task', task, project: targetProject || null }, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do edycji zadania w tym projekcie.' });
      }

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const rawIfMatch =
        req.headers['if-match'] ||
        (body.expectedRevision !== undefined && body.expectedRevision !== null
          ? String(body.expectedRevision)
          : null);
      if (rawIfMatch) {
        const cleanMatch = String(rawIfMatch).replace(/["W\/]/g, '').trim();
        const currentRev = String(task.revision !== undefined ? task.revision : 1);
        if (cleanMatch !== '*' && cleanMatch !== currentRev) {
          return res.status(409).json({
            error: 'Konflikt wersji zadania (zostało zmodyfikowane przez innego użytkownika).',
            currentTask: task,
            revision: appState.revision,
          });
        }
      }

      const logEntry = (appState.activityLogs || []).find(
        (entry: any) => entry && entry.id === logId && entry.taskId === task.id
      );
      if (!logEntry) {
        return res.status(404).json({ error: 'Nie znaleziono wpisu historii dla tego zadania.' });
      }
      if (!Array.isArray(logEntry.changes) || logEntry.changes.length === 0) {
        return res.status(400).json({
          error: 'Ten wpis historii nie zawiera zmian możliwych do cofnięcia.',
        });
      }
      if (logEntry.undone) {
        return res.status(409).json({
          error: 'Ta zmiana została już cofnięta.',
        });
      }
      if (logEntry.changes.some((c: any) => !c || !isUndoableTaskField(c.field))) {
        return res.status(400).json({
          error: 'Wpis historii zawiera nieobsługiwane pole do cofnięcia.',
        });
      }

      const paymentLinkTargets = findPaymentLinkedTargetsForTask(appState, task.id);
      if (paymentLinkTargets.length > 0) {
        for (const target of paymentLinkTargets) {
          if (!can(caller, 'finance.edit', target.project, permConfig)) {
            return res.status(403).json({
              error: 'Brak uprawnień finansowych do cofnięcia zmian zadania powiązanego z płatnością.',
            });
          }
        }
      }

      const isParentBeforeUndo = hasDirectSubtasks(appState.tasks || [], task.id);
      const effectiveChanges = isParentBeforeUndo
        ? logEntry.changes.filter((c: any) => c.field !== 'progress')
        : logEntry.changes;
      if (effectiveChanges.length === 0) {
        return res.status(400).json({
          error: 'Postęp zadania nadrzędnego wynika z podzadań',
        });
      }

      const conflicts = findUndoConflicts(task, effectiveChanges);
      if (conflicts.length > 0) {
        const fieldNames = conflicts.map((c) => c.label).join(', ');
        return res.status(409).json({
          error: `Nie można cofnąć zmiany — później zmieniono: ${fieldNames}.`,
          conflicts,
          currentTask: task,
          revision: appState.revision,
        });
      }

      const rawUndoPatch = buildUndoPatch(effectiveChanges);
      let allowedUpdates: Record<string, any>;
      try {
        allowedUpdates = pickAllowedTaskFields(rawUndoPatch, caller, { permissionConfig: permConfig });
      } catch (err: any) {
        return res.status(400).json({ error: err.message });
      }

      const taskStatuses = appState.variables?.taskStatuses;
      if (
        allowedUpdates.status === 'cancelled' ||
        (isTaskCancelled(task) &&
          allowedUpdates.status !== undefined &&
          allowedUpdates.status !== task.status)
      ) {
        return res.status(400).json({
          error: 'Użyj akcji Anuluj/Przywróć zadanie.',
        });
      }
      if (
        allowedUpdates.status !== undefined &&
        !isValidTaskStatus(allowedUpdates.status, taskStatuses)
      ) {
        return res.status(400).json({
          error: `Nieprawidłowy stan zadania: "${String(allowedUpdates.status)}".`,
        });
      }
      if (
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'progress') &&
        allowedUpdates.progress !== undefined &&
        hasDirectSubtasks(appState.tasks || [], task.id)
      ) {
        return res.status(400).json({
          error: 'Postęp zadania nadrzędnego wynika z podzadań',
        });
      }
      if (allowedUpdates.title !== undefined) {
        const sanitizedTitle = String(allowedUpdates.title ?? '').trim();
        if (!sanitizedTitle) {
          return res.status(400).json({ error: 'Wymagany tytuł zadania.' });
        }
        allowedUpdates.title = sanitizedTitle;
      }

      const hasParentUndo = Object.prototype.hasOwnProperty.call(allowedUpdates, 'parentId');
      if (hasParentUndo) {
        const rawParent = allowedUpdates.parentId;
        if (rawParent === '' || rawParent === null || rawParent === undefined) {
          allowedUpdates.parentId = undefined;
        } else {
          const parentCheck = canReparent(appState.tasks || [], task.id, rawParent, task.projectId);
          if (!parentCheck.ok) {
            return res.status(400).json({ error: parentCheck.error });
          }
          allowedUpdates.parentId = String(rawParent).trim();
        }
      }

      const oldProjectId = task.projectId;
      const oldParentId = typeof task.parentId === 'string' && task.parentId.trim() ? task.parentId.trim() : null;
      const previousStatus = task.status;
      const previousProgress = task.progress;
      const prevTaskSnapshot = structuredClone(task);
      const prevLogUndone = logEntry.undone;
      const prevAppRev = appState.revision || 0;
      const prevTasksInProjectSnapshot = (appState.tasks || [])
        .filter((t: any) => t && t.projectId === oldProjectId)
        .map((t: any) => ({ target: t, data: structuredClone(t) }));
      const prevLinkedProjectsSnapshot =
        paymentLinkTargets.length > 0
          ? Array.from(new Set(paymentLinkTargets.map((t) => t.project))).map((p) => ({
              project: p,
              costs: Array.isArray(p.costs) ? structuredClone(p.costs) : p.costs,
              quotations: Array.isArray(p.quotations) ? structuredClone(p.quotations) : p.quotations,
              paymentTranches: Array.isArray(p.paymentTranches)
                ? structuredClone(p.paymentTranches)
                : p.paymentTranches,
              revision: p.revision,
            }))
          : [];
      const prevTargetProjectProgress = targetProject ? targetProject.progress : undefined;
      const prevTargetProjectStatus = targetProject ? targetProject.status : undefined;
      const prevTargetProjectStartDate = targetProject ? targetProject.startDate : undefined;
      const prevTargetProjectDueDate = targetProject ? targetProject.dueDate : undefined;
      const prevTargetProjectDurationDays = targetProject ? targetProject.durationDays : undefined;
      const prevTargetProjectRevision = targetProject ? targetProject.revision : undefined;
      const prevActivityLogsSnapshot = Array.isArray(appState.activityLogs)
        ? [...appState.activityLogs]
        : [];

      const preMutationTasks = (appState.tasks || [])
        .filter((t: any) => t && t.projectId === oldProjectId)
        .map((t: any) => ({ ...t }));

      const hasExplicitStartDate =
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'startDate') &&
        typeof allowedUpdates.startDate === 'string' &&
        allowedUpdates.startDate.trim().length > 0;
      const hasExplicitDueDate =
        Object.prototype.hasOwnProperty.call(allowedUpdates, 'dueDate') &&
        typeof allowedUpdates.dueDate === 'string' &&
        allowedUpdates.dueDate.trim().length > 0;

      for (const [key, value] of Object.entries(allowedUpdates)) {
        if (
          (key === 'parentId' || key === 'assigneeId' || key === 'startDate' || key === 'dueDate') &&
          value === undefined
        ) {
          delete task[key];
        } else if (key === 'blockingTaskIds') {
          const nextBlockers = Array.isArray(value) ? [...value] : [];
          task.blockingTaskIds = nextBlockers;
          if (Array.isArray(task.dependencies)) {
            task.dependencies = [...nextBlockers];
          }
        } else {
          task[key] = value;
        }
      }

      const nowIso = new Date().toISOString();
      const timezone = settingsService.getEffectiveReminderSettings().timezone;
      const todayIso = getTodayIsoInTimezone(timezone);

      const isRestoringWaiting =
        previousStatus !== 'waiting' && allowedUpdates.status === 'waiting';
      if (
        !isRestoringWaiting &&
        previousStatus === 'waiting' &&
        allowedUpdates.status === 'in_progress'
      ) {
        activateWaitingTask(task, todayIso, {
          nowIso,
          forceManual: true,
          preserveExplicitDates: hasExplicitStartDate || hasExplicitDueDate,
        });
      } else if (!isRestoringWaiting && task.status === 'waiting' && Number(task.progress) > 1) {
        activateWaitingTask(task, todayIso, {
          nowIso,
          preserveExplicitDates: hasExplicitStartDate || hasExplicitDueDate,
        });
      }

      if (
        (hasExplicitStartDate || hasExplicitDueDate) &&
        allowedUpdates.durationDays === undefined &&
        task.startDate &&
        task.dueDate
      ) {
        task.durationDays = calculateDaysBetween(task.startDate, task.dueDate);
      }

      const isParentAfterUndo = hasDirectSubtasks(appState.tasks || [], task.id);
      reconcileLeafTaskConsistency(task, {
        previousStatus,
        previousProgress,
        hasSubtasks: isParentAfterUndo,
        taskStatuses,
        nowIso,
      });
      if (isParentAfterUndo && !isTaskCancelled(task) && !isTaskCompleted(task, taskStatuses)) {
        if (task.completedAt) {
          delete task.completedAt;
        }
        if (typeof task.progress === 'number' && task.progress > 99) {
          task.progress = enforceTaskProgressStatusCap(task.status, task.progress, taskStatuses);
        }
      }

      task.revision = (task.revision || 1) + 1;
      task.updatedAt = nowIso;

      const actorName = caller?.name || caller?.email || caller?.id || 'Użytkownik';
      logEntry.undone = {
        at: nowIso,
        by: actorName,
        byUserId: caller.id,
      };

      const progressWeighting = settingsService.getEffectiveProgressWeighting();
      const newParentId = typeof task.parentId === 'string' && task.parentId.trim() ? task.parentId.trim() : null;
      const affectedTaskIds = new Set<string>();
      const alreadyBumpedIds = new Set<string>([task.id]);

      if (hasParentUndo && oldParentId !== newParentId) {
        const rec = reconcileParentCompletionOnReparent(appState.tasks || [], {
          movedTaskId: task.id,
          oldParentId,
          newParentId,
          projectId: task.projectId,
          progressOptions: { weighting: progressWeighting, taskStatuses },
          nowIso,
        });
        const statusSet = new Set(rec.changedStatusParentIds);
        const progressSet = new Set(rec.changedProgressTaskIds);
        for (const updatedItem of rec.tasks) {
          const target = (appState.tasks || []).find((t: any) => t.id === updatedItem.id);
          if (!target || target.id === task.id) continue;
          if (statusSet.has(target.id)) {
            target.status = updatedItem.status;
            if ((updatedItem as any).completedAt) {
              target.completedAt = (updatedItem as any).completedAt;
            } else {
              delete target.completedAt;
            }
            target.updatedAt = nowIso;
            target.revision = (target.revision || 1) + 1;
            alreadyBumpedIds.add(target.id);
            affectedTaskIds.add(target.id);
          }
          if (progressSet.has(target.id)) {
            target.progress = updatedItem.progress;
            affectedTaskIds.add(target.id);
          }
        }
      }

      const activatedProjectsRaw: any[] = [];
      const dependencyEvents: string[] = [];
      if (oldProjectId) {
        recomputeProjectProgress(appState, oldProjectId, {
          weighting: progressWeighting,
          taskStatuses,
        });
        maybeActivateWaitingParentTasks(
          appState,
          oldProjectId,
          todayIso,
          nowIso,
          caller,
          affectedTaskIds
        );
        for (const idItem of affectedTaskIds) {
          alreadyBumpedIds.add(idItem);
        }

        const depResult = applyDependencyRules(appState.tasks || [], {
          projectId: oldProjectId,
          today: todayIso,
          timezone,
          nowIso,
          statuses: taskStatuses,
          previousTasks: preMutationTasks,
        });
        for (const evt of depResult.events) {
          if (dependencyEvents.length < MAX_DEPENDENCY_EVENTS) {
            dependencyEvents.push(evt);
          }
        }
        if (
          applyTaskDependencyPatches(
            appState,
            depResult.patches,
            nowIso,
            task.id,
            affectedTaskIds,
            alreadyBumpedIds
          )
        ) {
          recomputeProjectProgress(appState, oldProjectId, {
            weighting: progressWeighting,
            taskStatuses,
          });
          maybeActivateWaitingParentTasks(
            appState,
            oldProjectId,
            todayIso,
            nowIso,
            caller,
            affectedTaskIds
          );
        }

        const actProj = maybeAutoActivateWaitingProject(appState, oldProjectId, caller, nowIso);
        if (actProj) activatedProjectsRaw.push(actProj);
      }

      const paymentSyncRes = syncPaymentLinksFromTask(appState, task, prevTaskSnapshot, {
        todayIso,
        nowIso,
        affectedTaskIds,
        alreadyBumpedIds,
      });

      const affectedTasks =
        affectedTaskIds.size > 0
          ? (appState.tasks || []).filter((t: any) => affectedTaskIds.has(t.id))
          : [];
      const activatedProjects = activatedProjectsRaw.map((proj) =>
        filterProjectForUser(proj, caller, permConfig)
      );
      const affectedProjects = paymentSyncRes.affectedProjects.map((proj) =>
        filterProjectForUser(proj, caller, permConfig)
      );

      let newRev: number;
      try {
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        for (const snap of prevTasksInProjectSnapshot) {
          for (const key of Object.keys(snap.target)) {
            if (!Object.prototype.hasOwnProperty.call(snap.data, key)) {
              delete snap.target[key];
            }
          }
          Object.assign(snap.target, snap.data);
        }
        for (const snap of prevLinkedProjectsSnapshot) {
          snap.project.costs = snap.costs;
          snap.project.quotations = snap.quotations;
          snap.project.paymentTranches = snap.paymentTranches;
          snap.project.revision = snap.revision;
        }
        if (targetProject) {
          targetProject.progress = prevTargetProjectProgress;
          targetProject.status = prevTargetProjectStatus;
          targetProject.startDate = prevTargetProjectStartDate;
          targetProject.dueDate = prevTargetProjectDueDate;
          targetProject.durationDays = prevTargetProjectDurationDays;
          targetProject.revision = prevTargetProjectRevision;
        }
        if (prevLogUndone === undefined) {
          delete logEntry.undone;
        } else {
          logEntry.undone = prevLogUndone;
        }
        appState.activityLogs = prevActivityLogsSnapshot;
        appState.revision = prevAppRev;
        throw saveErr;
      }

      res.json({
        success: true,
        task,
        activityLog: logEntry,
        revision: newRev,
        ...(affectedTasks.length > 0 ? { affectedTasks } : {}),
        ...(affectedProjects.length > 0 ? { affectedProjects } : {}),
        ...(dependencyEvents.length > 0 ? { events: dependencyEvents } : {}),
        ...(activatedProjects.length > 0 ? { activatedProjects } : {}),
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd cofania zmiany zadania:', err);
      res.status(500).json({ error: err.message });
    }
  });

  const checkTaskEventExpectedRevision = (
    req: express.Request,
    task: any,
    appState: any,
    body?: any
  ): { ok: true } | { ok: false; payload: Record<string, unknown> } => {
    const rawIfMatch =
      req.headers['if-match'] ||
      (body && body.expectedRevision !== undefined ? String(body.expectedRevision) : null) ||
      (req.query && req.query.expectedRevision !== undefined
        ? String(req.query.expectedRevision)
        : null);
    if (!rawIfMatch) return { ok: true };
    const cleanMatch = String(rawIfMatch).replace(/["W\/]/g, '').trim();
    const currentRev = String(task.revision !== undefined ? task.revision : 1);
    if (cleanMatch !== '*' && cleanMatch !== currentRev) {
      return {
        ok: false,
        payload: {
          error: 'Konflikt wersji zadania (zostało zmodyfikowane przez innego użytkownika).',
          currentTask: task,
          revision: appState.revision,
        },
      };
    }
    return { ok: true };
  };

  const pushTaskEventActivityLog = (
    appState: any,
    caller: any,
    task: any,
    verb: 'added' | 'updated' | 'deleted',
    event: { kind: any; date: string; dueDate?: string; replyDays?: number; title: string; officer?: string },
    now: string
  ) => {
    const entry = buildTaskEventHistoryEntry(caller?.name || caller?.email || 'Użytkownik', task.code || task.id, verb, event);
    if (!Array.isArray(appState.activityLogs)) {
      appState.activityLogs = [];
    }
    const logItem = {
      id: `log-${crypto.randomUUID()}`,
      taskId: task.id,
      projectId: task.projectId,
      userId: caller?.id || '',
      action: entry.action,
      details: entry.details,
      timestamp: now,
    };
    appState.activityLogs.unshift(logItem);
    if (appState.activityLogs.length > 500) {
      appState.activityLogs = appState.activityLogs.slice(0, 500);
    }
    return logItem;
  };

  app.post('/api/tasks/:id/events', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const caller = (req as any).user;
      if (!canWrite(caller, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do edycji zadań.' });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const task = (appState.tasks || []).find((t: any) => t.id === req.params.id);
      if (!task) {
        return res.status(404).json({ error: `Zadanie o ID "${req.params.id}" nie zostało znalezione.` });
      }

      const targetProject = (appState.projects || []).find((p: any) => p.id === task.projectId);
      if (!can(caller, 'tasks.edit', { type: 'task', task, project: targetProject || null }, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do edycji zadania w tym projekcie.' });
      }

      const revCheck = checkTaskEventExpectedRevision(req, task, appState, req.body);
      if (!revCheck.ok) {
        return res.status(409).json(revCheck.payload);
      }

      const validation = validateTaskEventInput(req.body);
      if (!validation.ok || !validation.value) {
        return res.status(400).json({
          error: validation.error || 'Nieprawidłowe dane wydarzenia.',
          ...(validation.field ? { field: validation.field } : {}),
        });
      }

      const existingEvents = Array.isArray(task.events) ? task.events : [];
      if (existingEvents.length >= MAX_TASK_EVENTS) {
        return res.status(400).json({
          error: `Zadanie może zawierać maksymalnie ${MAX_TASK_EVENTS} wydarzeń.`,
        });
      }

      const now = new Date().toISOString();
      const newEvent = {
        id: `tev-${crypto.randomUUID()}`,
        ...validation.value,
        createdAt: now,
        createdBy: caller.id,
      };

      const prevEvents = task.events;
      const prevRevision = task.revision;
      const prevUpdatedAt = task.updatedAt;
      const prevAppRev = appState.revision || 0;
      const prevLogsLen = Array.isArray(appState.activityLogs) ? appState.activityLogs.length : 0;
      const prevLogsSnapshot = Array.isArray(appState.activityLogs) ? [...appState.activityLogs] : undefined;

      task.events = [...existingEvents, newEvent];
      task.revision = (task.revision !== undefined ? Number(task.revision) : 1) + 1;
      task.updatedAt = now;
      const activityLog = pushTaskEventActivityLog(appState, caller, task, 'added', newEvent, now);

      let newRev = prevAppRev;
      try {
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        task.events = prevEvents;
        task.revision = prevRevision;
        task.updatedAt = prevUpdatedAt;
        appState.revision = prevAppRev;
        if (prevLogsSnapshot) {
          appState.activityLogs = prevLogsSnapshot;
        } else if (Array.isArray(appState.activityLogs) && appState.activityLogs.length !== prevLogsLen) {
          appState.activityLogs = [];
        }
        throw saveErr;
      }

      return res.status(201).json({
        success: true,
        event: newEvent,
        task,
        activityLog,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd dodawania wydarzenia do zadania:', err);
      return res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/tasks/:id/events/:eventId', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const caller = (req as any).user;
      if (!canWrite(caller, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do edycji zadań.' });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const task = (appState.tasks || []).find((t: any) => t.id === req.params.id);
      if (!task) {
        return res.status(404).json({ error: `Zadanie o ID "${req.params.id}" nie zostało znalezione.` });
      }

      const targetProject = (appState.projects || []).find((p: any) => p.id === task.projectId);
      if (!can(caller, 'tasks.edit', { type: 'task', task, project: targetProject || null }, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do edycji zadania w tym projekcie.' });
      }

      const revCheck = checkTaskEventExpectedRevision(req, task, appState, req.body);
      if (!revCheck.ok) {
        return res.status(409).json(revCheck.payload);
      }

      const existingEvents = Array.isArray(task.events) ? task.events : [];
      const eventIndex = existingEvents.findIndex((e: any) => e && e.id === req.params.eventId);
      if (eventIndex === -1) {
        return res.status(404).json({ error: `Wydarzenie o ID "${req.params.eventId}" nie zostało znalezione.` });
      }
      const existingEvent = existingEvents[eventIndex];

      const validation = validateTaskEventInput(req.body);
      if (!validation.ok || !validation.value) {
        return res.status(400).json({
          error: validation.error || 'Nieprawidłowe dane wydarzenia.',
          ...(validation.field ? { field: validation.field } : {}),
        });
      }

      const now = new Date().toISOString();
      const updatedEvent = {
        id: existingEvent.id,
        ...validation.value,
        createdAt: existingEvent.createdAt,
        createdBy: existingEvent.createdBy,
      };

      const prevEvents = task.events;
      const prevRevision = task.revision;
      const prevUpdatedAt = task.updatedAt;
      const prevAppRev = appState.revision || 0;
      const prevLogsSnapshot = Array.isArray(appState.activityLogs) ? [...appState.activityLogs] : undefined;

      task.events = existingEvents.map((e: any, idx: number) => (idx === eventIndex ? updatedEvent : e));
      task.revision = (task.revision !== undefined ? Number(task.revision) : 1) + 1;
      task.updatedAt = now;
      const activityLog = pushTaskEventActivityLog(appState, caller, task, 'updated', updatedEvent, now);

      let newRev = prevAppRev;
      try {
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        task.events = prevEvents;
        task.revision = prevRevision;
        task.updatedAt = prevUpdatedAt;
        appState.revision = prevAppRev;
        if (prevLogsSnapshot) {
          appState.activityLogs = prevLogsSnapshot;
        }
        throw saveErr;
      }

      return res.json({
        success: true,
        event: updatedEvent,
        task,
        activityLog,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd aktualizacji wydarzenia w zadaniu:', err);
      return res.status(500).json({ error: err.message });
    }
  });

  app.delete('/api/tasks/:id/events/:eventId', requireAuth, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const caller = (req as any).user;
      if (!canWrite(caller, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do edycji zadań.' });
      }
      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const task = (appState.tasks || []).find((t: any) => t.id === req.params.id);
      if (!task) {
        return res.status(404).json({ error: `Zadanie o ID "${req.params.id}" nie zostało znalezione.` });
      }

      const targetProject = (appState.projects || []).find((p: any) => p.id === task.projectId);
      if (!can(caller, 'tasks.edit', { type: 'task', task, project: targetProject || null }, permConfig)) {
        return res.status(403).json({ error: 'Brak uprawnień do edycji zadania w tym projekcie.' });
      }

      const revCheck = checkTaskEventExpectedRevision(req, task, appState, req.body);
      if (!revCheck.ok) {
        return res.status(409).json(revCheck.payload);
      }

      const existingEvents = Array.isArray(task.events) ? task.events : [];
      const removedEvent = existingEvents.find((e: any) => e && e.id === req.params.eventId);
      if (!removedEvent) {
        return res.status(404).json({ error: `Wydarzenie o ID "${req.params.eventId}" nie zostało znalezione.` });
      }

      const now = new Date().toISOString();
      const prevEvents = task.events;
      const prevRevision = task.revision;
      const prevUpdatedAt = task.updatedAt;
      const prevAppRev = appState.revision || 0;
      const prevLogsSnapshot = Array.isArray(appState.activityLogs) ? [...appState.activityLogs] : undefined;

      task.events = existingEvents.filter((e: any) => !e || e.id !== req.params.eventId);
      task.revision = (task.revision !== undefined ? Number(task.revision) : 1) + 1;
      task.updatedAt = now;
      const activityLog = pushTaskEventActivityLog(appState, caller, task, 'deleted', removedEvent, now);

      let newRev = prevAppRev;
      try {
        newRev = stateStore.bumpStateRevision();
        await stateStore.saveStateAtomicAsync();
      } catch (saveErr) {
        task.events = prevEvents;
        task.revision = prevRevision;
        task.updatedAt = prevUpdatedAt;
        appState.revision = prevAppRev;
        if (prevLogsSnapshot) {
          appState.activityLogs = prevLogsSnapshot;
        }
        throw saveErr;
      }

      return res.json({
        success: true,
        removedEventId: req.params.eventId,
        task,
        activityLog,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd usuwania wydarzenia z zadania:', err);
      return res.status(500).json({ error: err.message });
    }
  });
}
