import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Clock,
  FileText,
  Landmark,
  Mail,
  PhoneIncoming,
  PhoneOutgoing,
} from 'lucide-react';
import type { Project, Task, TaskEventKind, TaskStatusOption } from '../types';
import { useVariables } from '../hooks/useVariables';
import { resolveTaskOfficeInfo } from '../utils/offices';
import {
  formatTaskEventTooltipPreview,
  getEventDeadlineStatus,
  getTaskEventKindLabel,
} from '../utils/taskEvents';
import { getTodayIso } from '../utils/today';
import {
  formatWaitingTaskDeadlineText,
  getTaskStatusMeta,
  isTaskCancelled,
} from '../utils/taskMeta';
import { formatTaskCancelledDate } from '../utils/taskCancelUi';
import { getProjectDisplayName } from '../utils/projectMeta';

export interface GanttTooltipAnchor {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface GanttTaskTooltipProps {
  task: Task;
  project?: Project;
  taskStatuses?: readonly TaskStatusOption[];
  lockLabel?: string | null;
  anchorRect: GanttTooltipAnchor;
  tooltipId: string;
}

const VIEWPORT_PADDING = 10;
const ANCHOR_GAP = 8;

function renderTooltipEventIcon(kind: TaskEventKind | string | undefined) {
  if (kind === 'telefon_przychodzacy') {
    return <PhoneIncoming className="w-3 h-3 shrink-0 text-sky-800 dark:text-sky-300" aria-hidden="true" />;
  }
  if (kind === 'telefon_wychodzacy') {
    return <PhoneOutgoing className="w-3 h-3 shrink-0 text-indigo-800 dark:text-indigo-300" aria-hidden="true" />;
  }
  if (kind === 'email') {
    return <Mail className="w-3 h-3 shrink-0 text-emerald-800 dark:text-emerald-300" aria-hidden="true" />;
  }
  return <FileText className="w-3 h-3 shrink-0 text-orange-800 dark:text-orange-300" aria-hidden="true" />;
}

export const GanttTaskTooltip: React.FC<GanttTaskTooltipProps> = ({
  task,
  project,
  taskStatuses,
  lockLabel,
  anchorRect,
  tooltipId,
}) => {
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>({
    left: Math.max(VIEWPORT_PADDING, anchorRect.left),
    top: Math.max(VIEWPORT_PADDING, anchorRect.bottom + ANCHOR_GAP),
  });

  const { offices } = useVariables();
  const isCancelled = isTaskCancelled(task);
  const isWaiting = task.status === 'waiting';
  const statusLabel = getTaskStatusMeta(task.status, taskStatuses).label;
  const todayIso = getTodayIso();
  const eventPreview = formatTaskEventTooltipPreview(task.events, 3, todayIso);
  const officeInfo = resolveTaskOfficeInfo(task, offices);

  useLayoutEffect(() => {
    const el = tooltipRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = anchorRect.left;
    if (left + rect.width > vw - VIEWPORT_PADDING) {
      left = Math.max(VIEWPORT_PADDING, vw - VIEWPORT_PADDING - rect.width);
    }
    if (left < VIEWPORT_PADDING) {
      left = VIEWPORT_PADDING;
    }

    let top = anchorRect.bottom + ANCHOR_GAP;
    if (top + rect.height > vh - VIEWPORT_PADDING) {
      const aboveTop = anchorRect.top - ANCHOR_GAP - rect.height;
      if (aboveTop >= VIEWPORT_PADDING) {
        top = aboveTop;
      } else {
        top = Math.max(VIEWPORT_PADDING, vh - VIEWPORT_PADDING - rect.height);
      }
    }

    setPosition({ left, top });
  }, [anchorRect, task.id, eventPreview.totalCount]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={tooltipRef}
      id={tooltipId}
      role="tooltip"
      data-testid="gantt-task-tooltip"
      style={{ left: position.left, top: position.top }}
      className="fixed z-[70] pointer-events-none w-[min(340px,calc(100vw-20px))] rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xl p-3 text-xs space-y-2"
    >
      <div className="space-y-0.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <span className="font-mono text-[11px] font-bold text-sky-800 dark:text-sky-300 mr-1.5">
              {task.code}
            </span>
            <span className="font-semibold break-words">{task.title}</span>
          </div>
          <span className="font-mono tabular-nums text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700 shrink-0">
            {task.progress ?? 0}%
          </span>
        </div>
        {project && (
          <p className="text-[11px] text-slate-600 dark:text-slate-300 truncate">
            [{project.key}] {getProjectDisplayName(project)}
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-700 dark:text-slate-300 border-t border-slate-200 dark:border-slate-700 pt-1.5">
        <span>
          Status: <strong className="text-slate-900 dark:text-white">{statusLabel}</strong>
        </span>
        {isCancelled ? (
          <span>Anulowano {formatTaskCancelledDate(task)}</span>
        ) : isWaiting ? (
          <span>{formatWaitingTaskDeadlineText(task.durationDays)}</span>
        ) : (
          <span className="font-mono tabular-nums">
            {task.startDate || '—'} → {task.dueDate || '—'} ({task.durationDays ?? 0}d)
          </span>
        )}
        {lockLabel && (
          <span className="text-amber-800 dark:text-amber-300 font-medium">{lockLabel}</span>
        )}
      </div>

      {officeInfo.office && (
        <div
          data-testid="gantt-task-tooltip-office"
          className="border-t border-sky-200 dark:border-sky-800/80 pt-1.5 space-y-0.5 text-[11px]"
        >
          <div className="flex items-center gap-1.5 font-semibold text-sky-900 dark:text-sky-300">
            <Landmark className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span className="break-words">{officeInfo.office.name}</span>
          </div>
          {officeInfo.contact && (
            <div className="text-[10px] text-slate-700 dark:text-slate-300">
              Osoba: <span className="font-semibold text-slate-900 dark:text-white">{officeInfo.contact.name}</span>
              {officeInfo.contact.position ? ` · ${officeInfo.contact.position}` : ''}
            </div>
          )}
          {(officeInfo.contact?.phone || officeInfo.office.phone) && (
            <div className="text-[10px] text-slate-700 dark:text-slate-300 font-mono tabular-nums">
              Tel.: {officeInfo.contact?.phone || officeInfo.office.phone}
            </div>
          )}
          {(officeInfo.contact?.email || officeInfo.office.email) && (
            <div className="text-[10px] text-slate-700 dark:text-slate-300 break-all">
              E-mail: {officeInfo.contact?.email || officeInfo.office.email}
            </div>
          )}
        </div>
      )}

      {eventPreview.totalCount > 0 && (
        <div
          data-testid="gantt-task-tooltip-events"
          className="border-t border-orange-200 dark:border-orange-800/80 pt-2 space-y-1.5"
        >
          <div className="flex items-center gap-1.5 text-[11px] font-bold text-orange-900 dark:text-orange-300">
            <FileText className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>Wydarzenia ({eventPreview.totalCount})</span>
          </div>
          <ul className="space-y-1.5">
            {eventPreview.items.map((ev) => {
              const deadlineStatus = ev.dueDate
                ? getEventDeadlineStatus(ev.dueDate, todayIso)
                : null;
              return (
                <li
                  key={ev.id}
                  data-testid="gantt-task-tooltip-event-item"
                  className="rounded border border-orange-200/80 dark:border-orange-800/70 bg-orange-50/70 dark:bg-orange-950/40 px-2 py-1.5 space-y-0.5 text-[11px]"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    {renderTooltipEventIcon(ev.kind)}
                    <span className="font-mono tabular-nums font-semibold text-slate-800 dark:text-slate-200">
                      {ev.date}
                    </span>
                    <span className="font-semibold text-orange-900 dark:text-orange-200">
                      {getTaskEventKindLabel(ev.kind)}
                    </span>
                  </div>
                  <p className="font-semibold text-slate-900 dark:text-white break-words">
                    {ev.title}
                  </p>
                  {ev.dueDate && deadlineStatus && (
                    <div
                      data-testid="gantt-task-tooltip-event-deadline"
                      className={`flex flex-wrap items-center gap-1 text-[10px] font-semibold ${
                        deadlineStatus.isOverdue
                          ? 'text-rose-800 dark:text-rose-300'
                          : 'text-amber-900 dark:text-amber-300'
                      }`}
                    >
                      {deadlineStatus.isOverdue ? (
                        <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
                      ) : (
                        <Clock className="w-3 h-3 shrink-0" aria-hidden="true" />
                      )}
                      <span>
                        Uzupełnić do: <span className="font-mono tabular-nums">{ev.dueDate}</span> ·{' '}
                        {deadlineStatus.label}
                      </span>
                    </div>
                  )}
                  {(ev.officer || ev.phone || ev.email) && (
                    <div className="text-[10px] text-slate-700 dark:text-slate-300 space-y-0.5">
                      {ev.officer && <div>Prowadzący: {ev.officer}</div>}
                      {ev.phone && <div>Tel.: {ev.phone}</div>}
                      {ev.email && <div className="break-all">E-mail: {ev.email}</div>}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {eventPreview.remainingCount > 0 && (
            <p
              data-testid="gantt-task-tooltip-events-more"
              className="text-[11px] font-semibold text-orange-900 dark:text-orange-300"
            >
              + {eventPreview.remainingCount} więcej
            </p>
          )}
        </div>
      )}
    </div>,
    document.body
  );
};
