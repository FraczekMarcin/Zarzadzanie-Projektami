import React, { useEffect, useId, useMemo, useRef } from 'react';
import type { TaskStatusOption, User } from '../types';
import { getTaskStatusMeta } from '../utils/taskMeta';
import { ScrollRegion } from './ScrollRegion';
import {
  normalizeSelection,
  type TaskRemovalPlan,
  type TaskRemovalPlanItem,
} from '../utils/taskRemovalPlan';

export interface TaskRemovalSelectorProps {
  plan: TaskRemovalPlan;
  selectedIds: string[];
  onChange: (nextSelectedIds: string[]) => void;
  users: readonly User[];
  taskStatuses?: readonly TaskStatusOption[] | null;
  disabled?: boolean;
}

interface GroupHeaderProps {
  groupId: 'root' | 'subtasks' | 'dependents';
  headingId: string;
  title: string;
  toggleIds: string[];
  selectedSet: ReadonlySet<string>;
  disabled: boolean;
  onSelectAll: () => void;
  onDeselectAll: () => void;
}

const GroupHeader: React.FC<GroupHeaderProps> = ({
  groupId,
  headingId,
  title,
  toggleIds,
  selectedSet,
  disabled,
  onSelectAll,
  onDeselectAll,
}) => {
  const checkboxRef = useRef<HTMLInputElement>(null);
  const total = toggleIds.length;
  const checkedCount = toggleIds.filter((id) => selectedSet.has(id)).length;
  const isAll = total > 0 && checkedCount === total;
  const isMixed = checkedCount > 0 && checkedCount < total;

  useEffect(() => {
    if (checkboxRef.current) {
      checkboxRef.current.indeterminate = isMixed;
    }
  }, [isMixed]);

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-slate-200 dark:border-slate-700">
      <h4
        id={headingId}
        className="text-[11px] font-bold uppercase tracking-wide text-slate-700 dark:text-slate-200"
      >
        {title}
      </h4>
      {total > 0 && (
        <div className="flex items-center gap-3 text-[11px]">
          <label className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-200 font-medium cursor-pointer select-none">
            <input
              ref={checkboxRef}
              type="checkbox"
              checked={isAll}
              aria-checked={isMixed ? 'mixed' : isAll ? 'true' : 'false'}
              disabled={disabled}
              onChange={() => {
                if (isAll) {
                  onDeselectAll();
                } else {
                  onSelectAll();
                }
              }}
              aria-label={`Zaznacz wszystkie — ${title}`}
              data-testid={`task-removal-group-toggle-${groupId}`}
              className="w-3.5 h-3.5 rounded border-slate-400 dark:border-slate-500 text-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-500 disabled:opacity-50"
            />
            <span>Zaznacz wszystkie</span>
          </label>
          <button
            type="button"
            disabled={disabled || checkedCount === 0}
            onClick={onDeselectAll}
            aria-label={`Odznacz wszystkie — ${title}`}
            data-testid={`task-removal-group-clear-${groupId}`}
            className="text-slate-700 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white underline disabled:opacity-50 disabled:no-underline cursor-pointer disabled:cursor-not-allowed focus:outline-none focus:ring-2 focus:ring-sky-500 rounded"
          >
            Odznacz wszystkie
          </button>
        </div>
      )}
    </div>
  );
};

function computeBlockedParentReasons(
  plan: TaskRemovalPlan,
  selectedSet: ReadonlySet<string>
): Map<string, string> {
  const childrenByParent = new Map<string, TaskRemovalPlanItem[]>();
  for (const item of plan.items) {
    if (!item.parentInPlanId) continue;
    const list = childrenByParent.get(item.parentInPlanId);
    if (list) {
      list.push(item);
    } else {
      childrenByParent.set(item.parentInPlanId, [item]);
    }
  }

  const reasons = new Map<string, string>();
  for (const item of plan.items) {
    if (!item.selectable || !item.canAct) continue;
    const children = childrenByParent.get(item.id) || [];
    const unselectedRequiredChild = children.find(
      (child) => child.requiredWithParent && !selectedSet.has(child.id)
    );
    if (unselectedRequiredChild) {
      const childCode = unselectedRequiredChild.code || unselectedRequiredChild.id;
      reasons.set(item.id, `Zostaje, ponieważ zostaje jego podzadanie ${childCode}`);
    }
  }
  return reasons;
}

export const TaskRemovalSelector: React.FC<TaskRemovalSelectorProps> = ({
  plan,
  selectedIds,
  onChange,
  users,
  taskStatuses,
  disabled = false,
}) => {
  const uid = useId();

  const userNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const u of users) {
      if (u && u.id) {
        map.set(u.id, u.name || u.email || u.id);
      }
    }
    return map;
  }, [users]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const blockedParentReasons = useMemo(
    () => computeBlockedParentReasons(plan, selectedSet),
    [plan, selectedSet]
  );

  const rootItems = useMemo(
    () => plan.items.filter((item) => item.role === 'root'),
    [plan.items]
  );
  const subtaskItems = useMemo(
    () => plan.items.filter((item) => item.role === 'subtask'),
    [plan.items]
  );
  const dependentItems = useMemo(
    () =>
      plan.items.filter(
        (item) => item.role === 'dependent' || item.role === 'dependentSubtask'
      ),
    [plan.items]
  );

  const selectedCount = useMemo(
    () => plan.items.filter((item) => selectedSet.has(item.id)).length,
    [plan.items, selectedSet]
  );
  const keptCount = Math.max(0, plan.items.length - selectedCount);

  const keptWithReason = useMemo(() => {
    const rows: Array<{ id: string; code: string; reason: string }> = [];
    for (const item of plan.items) {
      if (selectedSet.has(item.id)) continue;
      const parentReason = blockedParentReasons.get(item.id);
      if (parentReason) {
        rows.push({
          id: item.id,
          code: item.code || item.id,
          reason: parentReason,
        });
      } else if (!item.selectable || !item.canAct) {
        rows.push({
          id: item.id,
          code: item.code || item.id,
          reason: item.reason || 'Nie podlega tej operacji.',
        });
      }
    }
    return rows;
  }, [plan.items, selectedSet, blockedParentReasons]);

  const hasUnselectedDependent = useMemo(
    () =>
      dependentItems.some((item) => {
        if (selectedSet.has(item.id)) return false;
        const meta = getTaskStatusMeta(item.status, taskStatuses);
        return !meta.isClosed;
      }),
    [dependentItems, selectedSet, taskStatuses]
  );

  const handleToggleItem = (item: TaskRemovalPlanItem) => {
    if (disabled || !item.selectable || !item.canAct) return;
    const isBlockedParent = blockedParentReasons.has(item.id);
    if (isBlockedParent && !selectedSet.has(item.id)) return;

    const next = new Set(selectedSet);
    if (next.has(item.id)) {
      next.delete(item.id);
    } else {
      next.add(item.id);
    }
    const normalized = normalizeSelection(plan, Array.from(next));
    onChange(normalized.selectedIds);
  };

  const handleSelectGroup = (items: TaskRemovalPlanItem[]) => {
    if (disabled) return;
    const next = new Set(selectedSet);
    for (const item of items) {
      if (item.selectable && item.canAct) {
        next.add(item.id);
      }
    }
    const normalized = normalizeSelection(plan, Array.from(next));
    onChange(normalized.selectedIds);
  };

  const handleDeselectGroup = (items: TaskRemovalPlanItem[]) => {
    if (disabled) return;
    const next = new Set(selectedSet);
    for (const item of items) {
      next.delete(item.id);
    }
    const normalized = normalizeSelection(plan, Array.from(next));
    onChange(normalized.selectedIds);
  };

  const renderRow = (item: TaskRemovalPlanItem) => {
    const checkboxId = `${uid}-chk-${item.id}`;
    const reasonId = `${uid}-reason-${item.id}`;
    const isChecked = selectedSet.has(item.id);
    const parentReason = blockedParentReasons.get(item.id);
    const isUnavailable = !item.selectable || !item.canAct;
    const isRowDisabled = disabled || isUnavailable || Boolean(parentReason);
    const statusMeta = getTaskStatusMeta(item.status, taskStatuses);
    const assigneeName = item.assigneeId
      ? userNameById.get(item.assigneeId) || 'Przypisano'
      : 'Nieprzypisane';
    const displayReason = parentReason || (isUnavailable ? item.reason : undefined);
    const indentDepth =
      item.role === 'subtask'
        ? Math.max(0, Math.min(item.depth, 5))
        : item.role === 'dependentSubtask'
          ? Math.max(0, Math.min(item.depth, 5))
          : 0;
    const indentClass =
      indentDepth === 0
        ? ''
        : indentDepth === 1
          ? 'pl-5'
          : indentDepth === 2
            ? 'pl-9'
            : indentDepth === 3
              ? 'pl-13'
              : 'pl-16';

    return (
      <div
        key={item.id}
        data-testid={`task-removal-row-${item.id}`}
        className={`rounded-lg border px-2.5 py-2 transition-colors ${indentClass} ${
          isUnavailable
            ? 'border-slate-200 dark:border-slate-700/80 bg-slate-50 dark:bg-slate-800/50 text-slate-600 dark:text-slate-300'
            : parentReason
              ? 'border-amber-300 dark:border-amber-700/80 bg-amber-50/70 dark:bg-amber-950/30 text-slate-900 dark:text-slate-100'
              : isChecked
                ? 'border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100'
                : 'border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-800/40 text-slate-800 dark:text-slate-200'
        }`}
      >
        <div className="flex items-start gap-2.5">
          <input
            id={checkboxId}
            type="checkbox"
            checked={isChecked}
            disabled={isRowDisabled}
            aria-describedby={displayReason ? reasonId : undefined}
            data-testid={`task-removal-checkbox-${item.id}`}
            onChange={() => handleToggleItem(item)}
            className="mt-0.5 w-4 h-4 shrink-0 rounded border-slate-400 dark:border-slate-500 text-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-500 disabled:opacity-50"
          />
          <div className="min-w-0 flex-1">
            <label
              htmlFor={checkboxId}
              className={`block text-xs leading-snug ${
                isRowDisabled ? 'cursor-not-allowed' : 'cursor-pointer'
              }`}
            >
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                  {item.code}
                </span>
                <span
                  className={`font-medium break-words ${
                    isUnavailable
                      ? 'line-through text-slate-600 dark:text-slate-300'
                      : 'text-slate-900 dark:text-slate-100'
                  }`}
                >
                  {item.title}
                </span>
                <span
                  className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-semibold leading-none ${statusMeta.badgeClass}`}
                >
                  {statusMeta.label}
                </span>
                <span className="text-[11px] text-slate-600 dark:text-slate-300">
                  {assigneeName}
                </span>
              </span>
            </label>
            {displayReason && (
              <p
                id={reasonId}
                data-testid={`task-removal-reason-${item.id}`}
                className={`mt-1 text-[11px] font-medium ${
                  parentReason
                    ? 'text-amber-900 dark:text-amber-200'
                    : 'text-slate-600 dark:text-slate-300'
                }`}
              >
                {displayReason}
              </p>
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderGroup = (
    groupId: 'root' | 'subtasks' | 'dependents',
    title: string,
    items: TaskRemovalPlanItem[]
  ) => {
    if (items.length === 0) return null;
    const headingId = `${uid}-group-${groupId}`;
    const toggleIds = items
      .filter((item) => item.selectable && item.canAct)
      .map((item) => item.id);

    return (
      <div
        role="group"
        aria-labelledby={headingId}
        data-testid={`task-removal-group-${groupId}`}
        className="space-y-2"
      >
        <GroupHeader
          groupId={groupId}
          headingId={headingId}
          title={title}
          toggleIds={toggleIds}
          selectedSet={selectedSet}
          disabled={disabled}
          onSelectAll={() => handleSelectGroup(items)}
          onDeselectAll={() => handleDeselectGroup(items)}
        />
        <div className="space-y-1.5">{items.map(renderRow)}</div>
      </div>
    );
  };

  const summaryVerb = plan.mode === 'delete' ? 'usuniętych' : 'anulowanych';

  return (
    <div className="space-y-3" data-testid="task-removal-selector">
      <ScrollRegion
        label="Lista zadań do wyboru"
        className="space-y-4 max-h-72 overflow-y-auto pr-1"
      >
        {renderGroup('root', 'Zadanie', rootItems)}
        {renderGroup('subtasks', 'Podzadania', subtaskItems)}
        {renderGroup(
          'dependents',
          'Zadania blokowane przez to zadanie',
          dependentItems
        )}
      </ScrollRegion>

      <div
        aria-live="polite"
        data-testid="task-removal-summary"
        className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800/80 p-3 text-xs text-slate-800 dark:text-slate-100 space-y-1.5"
      >
        <p className="font-semibold">
          Zostanie {summaryVerb}: {selectedCount}, pozostaje: {keptCount}
        </p>

        {keptWithReason.length > 0 && (
          <ul className="space-y-0.5 text-[11px] text-slate-700 dark:text-slate-200 list-disc pl-4">
            {keptWithReason.map((entry) => (
              <li key={entry.id}>
                <span className="font-mono font-semibold">{entry.code}</span>:{' '}
                {entry.reason}
              </li>
            ))}
          </ul>
        )}

        {hasUnselectedDependent && (
          <p className="text-[11px] font-medium text-emerald-800 dark:text-emerald-300">
            Niezaznaczone zadania zależne zostaną odblokowane.
          </p>
        )}
      </div>
    </div>
  );
};
