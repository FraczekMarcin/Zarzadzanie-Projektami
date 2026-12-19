import type { PermissionConfig, Task, TaskStatusOption } from '../types/index.js';
import { canCancelTask, canDeleteTasks } from './access.js';
import { isTaskCancelled, isTaskCompleted } from './taskMeta.js';

export type TaskRemovalMode = 'cancel' | 'delete';
export type TaskRemovalRole = 'root' | 'subtask' | 'dependent' | 'dependentSubtask';

export interface TaskRemovalPlanItem {
  id: string;
  code: string;
  title: string;
  status: string;
  assigneeId?: string;
  depth: number;
  role: TaskRemovalRole;
  parentInPlanId?: string;
  requiredWithParent: boolean;
  selectable: boolean;
  canAct: boolean;
  reason?: string;
}

export interface TaskRemovalPlan {
  rootId: string;
  projectId: string;
  mode: TaskRemovalMode;
  items: TaskRemovalPlanItem[];
}

export interface KeptTaskInfo {
  id: string;
  code: string;
  reason: string;
}

export interface NormalizedRemovalSelection {
  selectedIds: string[];
  kept: KeptTaskInfo[];
}

export interface RemovalValidationResult {
  valid: boolean;
  error?: string;
  errorStatus?: 400 | 403;
  effectiveSelection: string[];
}

export interface TaskRemovalUserLike {
  id: string;
  role?: string;
  groupIds?: string[];
  companyIds?: string[];
  permissionGrants?: any[];
  permissionDenials?: any[];
  effectivePermissions?: any[];
}

export interface TaskRemovalPlanOptions {
  project?: {
    id?: string;
    ownerId?: string | null;
    memberIds?: string[];
    companyId?: string | null;
  } | null;
  permissionConfig?: PermissionConfig | null;
  taskStatuses?: readonly TaskStatusOption[] | null;
}

const REASON_NO_CANCEL_PERMISSION = 'Brak uprawnień do anulowania tego zadania';
const REASON_NO_DELETE_PERMISSION = 'Usuwanie zadań jest dostępne tylko dla administratora.';
const REASON_ALREADY_CANCELLED = 'Zadanie jest już anulowane.';
const REASON_ALREADY_COMPLETED = 'Zadania ukończonego nie można anulować.';

function normalizeParentId(task: { id?: string; parentId?: string | null } | null | undefined): string {
  if (!task || typeof task.parentId !== 'string') return '';
  const trimmed = task.parentId.trim();
  if (!trimmed || trimmed === task.id) return '';
  return trimmed;
}

function getBlockerIds(task: Partial<Task> | null | undefined): string[] {
  if (!task) return [];
  const raw = Array.isArray(task.blockingTaskIds)
    ? task.blockingTaskIds
    : Array.isArray(task.dependencies)
      ? task.dependencies
      : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function getTaskLabel(item: { code?: string; id: string }): string {
  return item.code && item.code.trim() ? item.code.trim() : item.id;
}

function canUserCancelTaskOrAncestor(
  user: TaskRemovalUserLike | null | undefined,
  task: Task,
  byId: ReadonlyMap<string, Task>,
  projectId: string,
  options?: TaskRemovalPlanOptions
): boolean {
  if (!user || !user.role) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'viewer') return false;

  const visited = new Set<string>();
  let current: Task | undefined = task;
  while (current && current.id && !visited.has(current.id)) {
    visited.add(current.id);
    if (
      canCancelTask(
        user,
        current,
        options?.project ?? null,
        options?.permissionConfig ?? undefined
      )
    ) {
      return true;
    }
    const pId = normalizeParentId(current);
    if (!pId) break;
    const parent = byId.get(pId);
    if (!parent || parent.projectId !== projectId) break;
    current = parent;
  }
  return false;
}

/**
 * Buduje plan usuwania lub anulowania zadania:
 * - zadanie bazowe (`root`) i całe jego poddrzewo (`subtask`),
 * - zadania blokowane bezpośrednio lub pośrednio (przechodnio, bez duplikatów i cykli)
 *   przez bazowe i jego podzadania (`dependent`) wraz z własnymi podzadaniami (`dependentSubtask`).
 */
export function buildTaskRemovalPlan(
  tasks: readonly Task[],
  rootId: string,
  mode: TaskRemovalMode,
  user: TaskRemovalUserLike | null | undefined,
  options?: TaskRemovalPlanOptions
): TaskRemovalPlan {
  const sourceTasks = Array.isArray(tasks) ? tasks : [];
  const byId = new Map<string, Task>();
  for (const t of sourceTasks) {
    if (t && t.id) {
      byId.set(t.id, t);
    }
  }

  const root = byId.get(rootId);
  if (!root) {
    return {
      rootId,
      projectId: '',
      mode,
      items: [],
    };
  }

  const projectId = root.projectId;
  const projectTasks = sourceTasks.filter((t) => t && t.id && t.projectId === projectId);

  const childrenByParent = new Map<string, string[]>();
  const dependentsByBlocker = new Map<string, string[]>();

  for (const t of projectTasks) {
    const pId = normalizeParentId(t);
    if (pId && byId.has(pId) && byId.get(pId)?.projectId === projectId) {
      const list = childrenByParent.get(pId);
      if (list) {
        list.push(t.id);
      } else {
        childrenByParent.set(pId, [t.id]);
      }
    }

    for (const blockerId of getBlockerIds(t)) {
      if (!blockerId || blockerId === t.id) continue;
      if (!byId.has(blockerId) || byId.get(blockerId)?.projectId !== projectId) continue;
      const deps = dependentsByBlocker.get(blockerId);
      if (deps) {
        deps.push(t.id);
      } else {
        dependentsByBlocker.set(blockerId, [t.id]);
      }
    }
  }

  // Krok 1: zbierz poddrzewo zadania bazowego (BFS z ochroną przed cyklami)
  const rootSubtreeIds = new Set<string>([root.id]);
  const rootQueue: string[] = [root.id];
  while (rootQueue.length > 0) {
    const currId = rootQueue.shift()!;
    for (const childId of childrenByParent.get(currId) || []) {
      if (rootSubtreeIds.has(childId)) continue;
      rootSubtreeIds.add(childId);
      rootQueue.push(childId);
    }
  }

  // Krok 2: przechodnio zbierz zadania blokowane (dependent) oraz ich własne podzadania (dependentSubtask)
  const planIds = new Set<string>(rootSubtreeIds);
  const discoveryOrder: string[] = Array.from(rootSubtreeIds);
  const bfsQueue: string[] = Array.from(rootSubtreeIds);

  while (bfsQueue.length > 0) {
    const currId = bfsQueue.shift()!;
    for (const depId of dependentsByBlocker.get(currId) || []) {
      if (planIds.has(depId)) continue;
      planIds.add(depId);
      discoveryOrder.push(depId);
      bfsQueue.push(depId);
    }
    for (const childId of childrenByParent.get(currId) || []) {
      if (planIds.has(childId)) continue;
      planIds.add(childId);
      discoveryOrder.push(childId);
      bfsQueue.push(childId);
    }
  }

  // Krok 3: ustal parentInPlanId z ochroną przed cyklami rodzic-dziecko
  const parentInPlanMap = new Map<string, string | undefined>();
  for (const id of discoveryOrder) {
    if (id === root.id) {
      parentInPlanMap.set(id, undefined);
      continue;
    }
    const task = byId.get(id)!;
    const rawParentId = normalizeParentId(task);
    if (!rawParentId || !planIds.has(rawParentId)) {
      parentInPlanMap.set(id, undefined);
      continue;
    }
    // Sprawdź czy rawParentId nie tworzy cyklu z id
    const seen = new Set<string>([id]);
    let cursor: string | undefined = rawParentId;
    let createsCycle = false;
    while (cursor) {
      if (seen.has(cursor)) {
        createsCycle = true;
        break;
      }
      seen.add(cursor);
      const cursorTask = byId.get(cursor);
      if (!cursorTask || !planIds.has(cursor)) break;
      const nextP = normalizeParentId(cursorTask);
      cursor = nextP && planIds.has(nextP) ? nextP : undefined;
    }
    parentInPlanMap.set(id, createsCycle ? undefined : rawParentId);
  }

  const planChildrenByParent = new Map<string, string[]>();
  const topLevelDependentRoots: string[] = [];
  for (const id of discoveryOrder) {
    const pInPlan = parentInPlanMap.get(id);
    if (pInPlan) {
      const list = planChildrenByParent.get(pInPlan);
      if (list) {
        list.push(id);
      } else {
        planChildrenByParent.set(pInPlan, [id]);
      }
    } else if (id !== root.id) {
      topLevelDependentRoots.push(id);
    }
  }

  const isAdminDelete = mode === 'delete' ? canDeleteTasks(user) : false;
  const taskStatuses = options?.taskStatuses;

  const createPlanItem = (
    id: string,
    role: TaskRemovalRole,
    depth: number,
    parentInPlanId: string | undefined
  ): TaskRemovalPlanItem => {
    const task = byId.get(id)!;
    const isCancelled = isTaskCancelled(task);
    const isCompleted = isTaskCompleted(task, taskStatuses);

    let canAct: boolean;
    let selectable: boolean;
    let requiredWithParent: boolean;
    let reason: string | undefined;

    if (mode === 'delete') {
      canAct = isAdminDelete;
      requiredWithParent = Boolean(parentInPlanId);
      selectable = canAct;
      if (!canAct) {
        reason = REASON_NO_DELETE_PERMISSION;
      }
    } else {
      canAct = canUserCancelTaskOrAncestor(user, task, byId, projectId, options);
      if (isCancelled) {
        selectable = false;
        requiredWithParent = false;
        reason = REASON_ALREADY_CANCELLED;
      } else if (isCompleted) {
        selectable = false;
        requiredWithParent = false;
        reason = REASON_ALREADY_COMPLETED;
      } else if (!canAct) {
        selectable = false;
        requiredWithParent = false;
        reason = REASON_NO_CANCEL_PERMISSION;
      } else {
        selectable = true;
        requiredWithParent = Boolean(parentInPlanId);
      }
    }

    return {
      id: task.id,
      code: task.code || task.id,
      title: task.title || '',
      status: task.status || '',
      ...(task.assigneeId ? { assigneeId: task.assigneeId } : {}),
      depth,
      role,
      ...(parentInPlanId ? { parentInPlanId } : {}),
      requiredWithParent,
      selectable,
      canAct,
      ...(reason ? { reason } : {}),
    };
  };

  // Krok 4: ułóż pozycje w kolejności pre-order (najpierw korzeń i poddrzewo, potem zadania zależne i ich poddrzewa)
  const items: TaskRemovalPlanItem[] = [];
  const emitted = new Set<string>();

  const emitTree = (nodeId: string, isRootTree: boolean, depth: number, parentInPlanId?: string) => {
    if (emitted.has(nodeId)) return;
    emitted.add(nodeId);
    const role: TaskRemovalRole = isRootTree
      ? depth === 0
        ? 'root'
        : 'subtask'
      : depth === 0
        ? 'dependent'
        : 'dependentSubtask';
    items.push(createPlanItem(nodeId, role, depth, parentInPlanId));
    for (const childId of planChildrenByParent.get(nodeId) || []) {
      emitTree(childId, isRootTree, depth + 1, nodeId);
    }
  };

  emitTree(root.id, true, 0, undefined);
  for (const depRootId of topLevelDependentRoots) {
    emitTree(depRootId, false, 0, undefined);
  }
  // Asekuracja na wypadek odizolowanego cyklu (nie powinno wystąpić po kroku 3)
  for (const id of discoveryOrder) {
    if (!emitted.has(id)) {
      emitTree(id, rootSubtreeIds.has(id), 0, undefined);
    }
  }

  return {
    rootId: root.id,
    projectId,
    mode,
    items,
  };
}

/**
 * Domyślne zaznaczenie planu:
 * zadanie bazowe i jego podzadania (tylko selectable && canAct).
 * Zadania blokowane (dependent oraz dependentSubtask) są domyślnie niezaznaczone.
 */
export function getDefaultSelection(plan: TaskRemovalPlan): string[] {
  if (!plan || !Array.isArray(plan.items)) return [];
  return plan.items
    .filter(
      (item) =>
        (item.role === 'root' || item.role === 'subtask') &&
        item.selectable &&
        item.canAct
    )
    .map((item) => item.id);
}

/**
 * Normalizuje zaznaczenie: kaskadowo w górę odznacza każdego rodzica,
 * którego co najmniej jedno wymagane podzadanie (requiredWithParent) nie jest zaznaczone.
 * Zwraca wynikowe zaznaczenie oraz listę `kept` z uzasadnieniem.
 */
export function normalizeSelection(
  plan: TaskRemovalPlan,
  selectedIds: readonly string[]
): NormalizedRemovalSelection {
  if (!plan || !Array.isArray(plan.items) || !Array.isArray(selectedIds)) {
    return { selectedIds: [], kept: [] };
  }

  const byId = new Map<string, TaskRemovalPlanItem>();
  const childrenByParent = new Map<string, TaskRemovalPlanItem[]>();
  for (const item of plan.items) {
    byId.set(item.id, item);
    if (item.parentInPlanId) {
      const list = childrenByParent.get(item.parentInPlanId);
      if (list) {
        list.push(item);
      } else {
        childrenByParent.set(item.parentInPlanId, [item]);
      }
    }
  }

  const selected = new Set<string>();
  for (const rawId of selectedIds) {
    if (typeof rawId === 'string' && byId.has(rawId)) {
      selected.add(rawId);
    }
  }

  const orderedBottomUp = [...plan.items].sort((a, b) => b.depth - a.depth);
  const keptMap = new Map<string, KeptTaskInfo>();

  let changed = true;
  while (changed) {
    changed = false;
    for (const item of orderedBottomUp) {
      if (!selected.has(item.id)) continue;
      const children = childrenByParent.get(item.id) || [];
      const missingRequiredChild = children.find(
        (child) => child.requiredWithParent && !selected.has(child.id)
      );
      if (missingRequiredChild) {
        selected.delete(item.id);
        const childCode = getTaskLabel(missingRequiredChild);
        keptMap.set(item.id, {
          id: item.id,
          code: getTaskLabel(item),
          reason: `Zostaje, ponieważ zostaje jego podzadanie ${childCode}`,
        });
        changed = true;
      }
    }
  }

  const normalizedSelectedIds = plan.items
    .filter((item) => selected.has(item.id))
    .map((item) => item.id);

  return {
    selectedIds: normalizedSelectedIds,
    kept: Array.from(keptMap.values()),
  };
}

/**
 * Waliduje zaznaczenie użytkownika względem planu:
 * - odrzuca ID spoza planu,
 * - odrzuca zadania bez uprawnień (`canAct=false`) lub niedostępne (`selectable=false`),
 * - pilnuje reguły spójności: zaznaczony rodzic wymaga zaznaczenia wszystkich swoich
 *   wymaganych podzadań (`requiredWithParent`).
 * Puste zaznaczenie jest dozwolone w samej funkcji (serwer odrzuca je jako 400).
 */
export function validateRemovalSelection(
  plan: TaskRemovalPlan,
  selectedIds: readonly string[]
): RemovalValidationResult {
  if (!plan || !Array.isArray(plan.items)) {
    return {
      valid: false,
      error: 'Nieprawidłowy plan operacji.',
      errorStatus: 400,
      effectiveSelection: [],
    };
  }
  if (!Array.isArray(selectedIds)) {
    return {
      valid: false,
      error: 'Lista wybranych zadań musi być tablicą identyfikatorów.',
      errorStatus: 400,
      effectiveSelection: [],
    };
  }

  const byId = new Map<string, TaskRemovalPlanItem>();
  const childrenByParent = new Map<string, TaskRemovalPlanItem[]>();
  for (const item of plan.items) {
    byId.set(item.id, item);
    if (item.parentInPlanId) {
      const list = childrenByParent.get(item.parentInPlanId);
      if (list) {
        list.push(item);
      } else {
        childrenByParent.set(item.parentInPlanId, [item]);
      }
    }
  }

  const uniqueSelected = new Set<string>();
  for (const rawId of selectedIds) {
    if (typeof rawId !== 'string' || !rawId.trim()) {
      return {
        valid: false,
        error: 'Identyfikator wybranego zadania musi być niepustym tekstem.',
        errorStatus: 400,
        effectiveSelection: [],
      };
    }
    const id = rawId.trim();
    const item = byId.get(id);
    if (!item) {
      return {
        valid: false,
        error: `Zadanie o ID "${id}" nie należy do planu operacji.`,
        errorStatus: 400,
        effectiveSelection: [],
      };
    }
    if (!item.canAct) {
      return {
        valid: false,
        error: item.reason || `Brak uprawnień do zadania ${getTaskLabel(item)}.`,
        errorStatus: 403,
        effectiveSelection: [],
      };
    }
    if (!item.selectable) {
      return {
        valid: false,
        error: item.reason || `Zadanie ${getTaskLabel(item)} nie podlega tej operacji.`,
        errorStatus: 400,
        effectiveSelection: [],
      };
    }
    uniqueSelected.add(id);
  }

  // Sprawdź regułę spójności od najgłębszych poziomów w górę
  const orderedBottomUp = [...plan.items].sort((a, b) => b.depth - a.depth);
  for (const item of orderedBottomUp) {
    if (!uniqueSelected.has(item.id)) continue;
    const children = childrenByParent.get(item.id) || [];
    const missingRequiredChild = children.find(
      (child) => child.requiredWithParent && !uniqueSelected.has(child.id)
    );
    if (missingRequiredChild) {
      const parentCode = getTaskLabel(item);
      const childCode = getTaskLabel(missingRequiredChild);
      return {
        valid: false,
        error: `Zadanie ${parentCode} musi pozostać, ponieważ zostaje jego podzadanie ${childCode}.`,
        errorStatus: 400,
        effectiveSelection: normalizeSelection(plan, Array.from(uniqueSelected)).selectedIds,
      };
    }
  }

  const effectiveSelection = plan.items
    .filter((item) => uniqueSelected.has(item.id))
    .map((item) => item.id);

  return {
    valid: true,
    effectiveSelection,
  };
}
