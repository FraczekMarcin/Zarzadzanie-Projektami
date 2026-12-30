import React, { useState, useRef, useId } from 'react';
import { ScrollRegion } from './ScrollRegion';
import { Project, ProjectDeliverable, Task, User, Priority, Company } from '../types';
import { copyToClipboard } from '../utils/clipboard';
import { FIELD_LIMITS, canViewFinance } from '../utils/access';
import { can } from '../utils/permissions';
import { computeProjectFinance } from '../utils/finance';
import { formatMoney } from '../utils/money';
import {
  getProjectDisplayName,
  hasDistinctShortName,
  resolveProjectPriority,
  resolveProjectStatus,
  resolveProjectSubtype,
  resolveProjectType,
} from '../utils/projectMeta';
import { isTaskCancelled, isTaskCompleted, isTaskStatusClosed } from '../utils/taskMeta';
import { getCompanyBadgeColors } from '../utils/colorContrast';
import { useIsDarkTheme } from '../hooks/useIsDarkTheme';
import { evaluateProjectDeadline, formatWaitingProjectDeadlineText } from '../utils/deadlines';
import { useAppTimezone, useVariables } from '../hooks/useVariables';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { DeliverablesEditor } from './projects/DeliverablesEditor';
import { computeEffectiveContractTerms } from '../utils/contractAnnexes';
import { 
  X, 
  Briefcase, 
  Calendar, 
  Clock, 
  Building2, 
  Phone, 
  Mail, 
  MapPin, 
  HardDrive, 
  Copy, 
  Check, 
  DollarSign, 
  TrendingUp, 
  Receipt, 
  Users, 
  Edit3, 
  Archive, 
  RotateCcw, 
  CheckCircle2, 
  AlertCircle, 
  AlertTriangle,
  Lock,
  Layers,
  ArrowRight,
  FileText,
} from 'lucide-react';
import type { FormSubmitResult } from '../hooks/useFormSubmit';

const EMPTY_DELIVERABLES: ProjectDeliverable[] = [];

interface ProjectDetailModalProps {
  project: Project | null;
  companies?: Company[];
  tasks: Task[];
  users: User[];
  currentUser: User | null;
  isOpen: boolean;
  onClose: () => void;
  onUpdateDeliverables?: (
    project: Project,
    deliverables: ProjectDeliverable[]
  ) => Promise<FormSubmitResult<Project> | void> | void;
  onQuickProgress?: (
    project: Project,
    deliverableId: string,
    doneCopies: number,
    subitemId?: string
  ) => Promise<FormSubmitResult<Project> | void> | void;
  onEditProject?: (project: Project) => void;
  onOpenFinancials?: (project: Project) => void;
  onArchiveProject?: (project: Project) => void;
  onRestoreProject?: (project: Project) => void;
}

export const ProjectDetailModal: React.FC<ProjectDetailModalProps> = ({
  project,
  companies = [],
  tasks,
  users,
  currentUser,
  isOpen,
  onClose,
  onUpdateDeliverables,
  onQuickProgress,
  onEditProject,
  onOpenFinancials,
  onArchiveProject,
  onRestoreProject,
}) => {
  const [copiedDiskPath, setCopiedDiskPath] = useState(false);
  const [showArchiveConfirm, setShowArchiveConfirm] = useState(false);
  const [deliverablesError, setDeliverablesError] = useState<string | null>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  const { projectStatuses, projectPriorities, projectTypes, projectDeadline, taskStatuses } =
    useVariables();
  const appTimezone = useAppTimezone();
  const isDark = useIsDarkTheme();
  const { backdropProps, requestClose } = useDismissOnOutsideClick({
    isOpen: Boolean(isOpen && project),
    mode: 'dismiss',
    panelRef: modalRef,
    onDismiss: onClose,
  });

  useFocusTrap({ isOpen: Boolean(isOpen && project), onClose: requestClose, containerRef: modalRef });

  if (!isOpen || !project) return null;

  const statusMeta = resolveProjectStatus(project.status, projectStatuses);
  const priorityMeta = resolveProjectPriority(project.priority, projectPriorities);
  const typeMeta = resolveProjectType(project.typeId, projectTypes);
  const subtypeMeta = resolveProjectSubtype(project.typeId, project.subtypeId, projectTypes);
  const deliverables = Array.isArray(project.deliverables) ? project.deliverables : EMPTY_DELIVERABLES;

  const projectTasks = tasks.filter((t) => t.projectId === project.id);
  const completedTasksCount = projectTasks.filter((t) =>
    isTaskCompleted(t, taskStatuses)
  ).length;
  const nonCancelledTasksCount = projectTasks.filter((t) => !isTaskCancelled(t)).length;
  const inProgressTasksCount = projectTasks.filter((t) => t.status === 'in_progress').length;
  const blockedTasksCount = projectTasks.filter((t) => t.status === 'blocked').length;
  const criticalTasksCount = projectTasks.filter(
    (t) =>
      t.priority === 'critical' &&
      !isTaskStatusClosed(t.status, taskStatuses) &&
      !isTaskCancelled(t)
  ).length;
  const allTasksDone = nonCancelledTasksCount > 0 && completedTasksCount === nonCancelledTasksCount;

  const assignedMembers = users.filter((u) => project.memberIds?.includes(u.id));

  const projectCompany = project.companyId
    ? companies.find((c) => c.id === project.companyId)
    : undefined;

  const finance = computeProjectFinance(project, projectCompany, { projectStatuses });
  const baselineValue = finance.baseProjectValueNet;
  const baselineValueGross = finance.baseProjectValueGross;
  const balanceNet = finance.profitNet;
  const marginPercent = finance.marginPercent;

  const canEditProject = can(currentUser, 'projects.edit', project);
  const canArchiveProject = can(currentUser, 'projects.archive', project);
  const canViewProjectFinance = canViewFinance(currentUser, project);
  const canEditProjectDeliverables = Boolean(
    (onUpdateDeliverables || onQuickProgress) && can(currentUser, 'projects.edit', project)
  );
  const contractTerms = computeEffectiveContractTerms(project, {
    isVatExempt: projectCompany?.vatPayer === false,
  });
  const effectiveContractEndDate = project.contractDate
    ? project.contractEndDate || contractTerms.effectiveDueDate
    : undefined;
  const effectiveContractDurationDays = project.contractDate
    ? project.contractDurationDays ?? contractTerms.effectiveDurationDays
    : undefined;
  const scheduleDiffersFromContract = Boolean(
    effectiveContractEndDate && project.dueDate && project.dueDate !== effectiveContractEndDate
  );
  const hasContractInfo = Boolean(
    project.contractNumber || project.contractDate || contractTerms.hasAnnexes
  );

  const handleCopyPath = async () => {
    if (!project.diskPath) return;
    const success = await copyToClipboard(project.diskPath);
    if (success) {
      setCopiedDiskPath(true);
      setTimeout(() => setCopiedDiskPath(false), 2000);
    }
  };

  const handleArchiveClick = () => {
    if (project.isArchived) {
      if (onRestoreProject) onRestoreProject(project);
      onClose();
      return;
    }

    if (!allTasksDone && nonCancelledTasksCount > 0) {
      setShowArchiveConfirm(true);
    } else {
      if (onArchiveProject) onArchiveProject(project);
      onClose();
    }
  };

  const confirmArchiveNow = () => {
    if (onArchiveProject) onArchiveProject(project);
    setShowArchiveConfirm(false);
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 overflow-y-auto"
      {...backdropProps}
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95"
      >
        {/* Header */}
        <div className="p-4 sm:p-6 border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/60 flex items-start justify-between gap-4">
          <div className="space-y-1.5 flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-mono text-xs font-bold px-2.5 py-1 rounded-md bg-sky-100 dark:bg-sky-950 text-sky-800 dark:text-sky-300 border border-sky-200 dark:border-sky-800">
                [{project.key}]
              </span>
              {(() => {
                const comp = project.companyId
                  ? companies.find((c) => c.id === project.companyId)
                  : undefined;
                return comp ? (
                  <span
                    style={getCompanyBadgeColors(comp, isDark ? 'dark' : 'light')}
                    title={`Firma prowadząca: ${comp.name}`}
                    className="font-mono text-xs font-bold px-2 py-1 rounded-md border"
                  >
                    {comp.letter} · {comp.name}
                  </span>
                ) : null;
              })()}
              <span
                className={`text-[11px] font-semibold px-2 py-0.5 rounded-full border ${statusMeta.badgeClass}`}
              >
                {statusMeta.label}
              </span>
              <span
                className={`text-[11px] font-semibold px-2 py-0.5 rounded-full border ${
                  typeMeta.hasType
                    ? typeMeta.badgeClass
                    : 'bg-slate-100 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
                }`}
              >
                Rodzaj:{' '}
                {typeMeta.hasType
                  ? subtypeMeta
                    ? `${typeMeta.label} · ${subtypeMeta.label}`
                    : typeMeta.label
                  : 'Brak'}
              </span>
              <span
                className={`text-[11px] font-semibold px-2 py-0.5 rounded-full border ${priorityMeta.badgeClass}`}
              >
                Priorytet: {priorityMeta.label}
              </span>
              {project.isArchived && (
                <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700 flex items-center gap-1">
                  <Archive className="w-3 h-3 text-slate-600 dark:text-slate-400" aria-hidden="true" />
                  <span>Zarchiwizowany</span>
                </span>
              )}
            </div>
            <h2 id={titleId} className="text-lg sm:text-xl font-bold text-slate-900 dark:text-white truncate">
              {getProjectDisplayName(project)}
            </h2>
            {hasDistinctShortName(project) && (
              <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Pełna nazwa: {project.name}
              </p>
            )}
            {project.description && (
              <p className="text-xs text-slate-600 dark:text-slate-400 line-clamp-2">
                {project.description}
              </p>
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Zamknij szczegóły projektu"
            className="p-1.5 rounded-lg text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {/* Modal Body */}
        <ScrollRegion
          label="Szczegóły projektu"
          className="p-4 sm:p-6 overflow-y-auto space-y-6 text-xs flex-1"
        >
          {/* Warning banner for archive confirmation */}
          {showArchiveConfirm && (
            <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/60 border-2 border-amber-400 dark:border-amber-700 text-amber-900 dark:text-amber-100 space-y-3">
              <div className="flex items-start gap-2.5">
                <AlertCircle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h4 className="font-bold text-sm">Ostrzeżenie: Projekt posiada nieukończone zadania</h4>
                  <p className="text-xs text-amber-800 dark:text-amber-200 leading-relaxed">
                    W projekcie pozostało {Math.max(0, nonCancelledTasksCount - completedTasksCount)} zadań nieoznaczonych jako zakończone.
                    Czy jako Administrator na pewno chcesz przenieść ten projekt do archiwum?
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 justify-end pt-1">
                <button
                  type="button"
                  onClick={() => setShowArchiveConfirm(false)}
                  className="px-3 py-1.5 rounded-lg bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold text-xs"
                >
                  Anuluj
                </button>
                <button
                  type="button"
                  onClick={confirmArchiveNow}
                  className="px-3 py-1.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-semibold text-xs shadow-xs"
                >
                  Tak, zarchiwizuj mimo to
                </button>
              </div>
            </div>
          )}

          {/* 1. KEY METRICS CARDS */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {(() => {
              const isWaitingStatus = project.status === 'waiting';
              const deadlineEval = evaluateProjectDeadline(project.dueDate, projectDeadline, {
                isClosed: statusMeta.isClosed,
                isWaiting: isWaitingStatus,
                isArchived: project.isArchived,
                timezone: appTimezone,
              });
              return (
                <div
                  className={`p-3 rounded-xl border space-y-1 ${
                    deadlineEval.isRed
                      ? 'bg-rose-50/70 dark:bg-rose-950/30 border-rose-300 dark:border-rose-800'
                      : 'bg-slate-50 dark:bg-slate-800/50 border-slate-200 dark:border-slate-800'
                  }`}
                >
                  <span className="text-[11px] text-slate-600 dark:text-slate-400 flex items-center gap-1">
                    {deadlineEval.isRed ? (
                      <AlertTriangle className="w-3.5 h-3.5 text-rose-700 dark:text-rose-400" aria-hidden="true" />
                    ) : (
                      <Calendar className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" aria-hidden="true" />
                    )}
                    <span>Termin realizacji</span>
                  </span>
                  {isWaitingStatus ? (
                    <>
                      <div
                        data-testid="project-waiting-deadline"
                        className="font-semibold text-sm text-purple-800 dark:text-purple-200"
                      >
                        {formatWaitingProjectDeadlineText(project.durationDays)}
                      </div>
                      <span className="text-[10px] text-slate-600 dark:text-slate-400 block">
                        Czas zacznie biec po przekroczeniu 1% postępu
                      </span>
                    </>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-baseline gap-1.5">
                        <span
                          className={`font-mono font-bold text-sm ${
                            deadlineEval.isRed
                              ? 'text-rose-700 dark:text-rose-400'
                              : 'text-slate-900 dark:text-white'
                          }`}
                        >
                          {project.dueDate}
                        </span>
                        {deadlineEval.showCounter && deadlineEval.text && (
                          <span
                            data-testid="project-deadline-counter"
                            className={`text-[11px] font-semibold ${
                              deadlineEval.isRed
                                ? 'text-rose-700 dark:text-rose-400'
                                : 'text-slate-600 dark:text-slate-400'
                            }`}
                          >
                            ({deadlineEval.text})
                          </span>
                        )}
                      </div>
                      <span className="text-[10px] text-slate-600 dark:text-slate-400 block">
                        Rozpoczęcie: {project.startDate} ({project.durationDays} dni)
                      </span>
                      {scheduleDiffersFromContract && effectiveContractEndDate && (
                        <span
                          data-testid="project-detail-contract-vs-schedule"
                          className="text-[10px] font-semibold text-amber-800 dark:text-amber-300 block"
                        >
                          Termin umowy: <span className="font-mono">{effectiveContractEndDate}</span>
                          {effectiveContractDurationDays !== undefined
                            ? ` (${effectiveContractDurationDays} dni)`
                            : ''}
                          {' · '}Harmonogram: <span className="font-mono">{project.dueDate}</span>
                        </span>
                      )}
                      {contractTerms.hasAnnexes && contractTerms.originalDueDate && (
                        <span
                          data-testid="project-detail-original-due"
                          className="text-[10px] text-indigo-800 dark:text-indigo-300 block"
                        >
                          Pierwotny termin: <span className="font-mono">{contractTerms.originalDueDate}</span>
                          {contractTerms.originalDurationDays !== undefined
                            ? ` (${contractTerms.originalDurationDays} dni)`
                            : ''}
                        </span>
                      )}
                    </>
                  )}
                  {project.startedAt && (
                    <span
                      data-testid="project-started-at"
                      className="text-[10px] text-slate-600 dark:text-slate-400 block"
                    >
                      Rozpoczęty: {project.startedAt.slice(0, 10)}
                    </span>
                  )}
                </div>
              );
            })()}

            <div className="p-3 bg-slate-50 dark:bg-slate-800/50 rounded-xl border border-slate-200 dark:border-slate-800 space-y-1">
              <span className="text-[11px] text-slate-600 dark:text-slate-400 flex items-center gap-1">
                <TrendingUp className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                <span>Postęp prac</span>
              </span>
              <span className="font-mono font-bold text-sm text-emerald-700 dark:text-emerald-400 block">
                {project.progress}%
              </span>
              <div className="w-full bg-slate-200 dark:bg-slate-700 rounded-full h-1.5 overflow-hidden">
                <div style={{ width: `${project.progress}%` }} className="bg-emerald-500 h-full" />
              </div>
            </div>

            <div className="p-3 bg-slate-50 dark:bg-slate-800/50 rounded-xl border border-slate-200 dark:border-slate-800 space-y-1">
              <span className="text-[11px] text-slate-600 dark:text-slate-400 flex items-center gap-1">
                <DollarSign className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
                <span>{finance.isVatExempt ? 'Wartość umowy (ZW)' : 'Wartość umowy (netto)'}</span>
              </span>
              <span className="font-mono font-bold text-sm text-slate-900 dark:text-white block">
                {baselineValue > 0 ? `${formatMoney(baselineValue)} zł` : 'Nie określono'}
              </span>
              <span className="text-[10px] text-slate-600 dark:text-slate-400">
                {finance.isVatExempt
                  ? 'Zwolniona z VAT (brutto = netto)'
                  : `Brutto: ${baselineValueGross > 0 ? `${formatMoney(baselineValueGross)} zł` : '-'}`}
              </span>
              {canViewProjectFinance && contractTerms.hasAnnexes && contractTerms.originalValueNet !== undefined && (
                <span
                  data-testid="project-detail-original-value"
                  className="text-[10px] text-indigo-800 dark:text-indigo-300 block"
                >
                  Pierwotna kwota: <span className="font-mono">{formatMoney(contractTerms.originalValueNet)} zł</span> netto
                </span>
              )}
            </div>

            <div className="p-3 bg-slate-50 dark:bg-slate-800/50 rounded-xl border border-slate-200 dark:border-slate-800 space-y-1">
              <span className="text-[11px] text-slate-600 dark:text-slate-400 flex items-center gap-1">
                <Receipt className="w-3.5 h-3.5 text-purple-600 dark:text-purple-400" aria-hidden="true" />
                <span>Wynik bilansu</span>
              </span>
              <span className={`font-mono font-bold text-sm block ${balanceNet >= 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'}`}>
                {formatMoney(balanceNet)} zł
              </span>
              <span className="text-[10px] text-slate-600 dark:text-slate-400">
                Marża projektu: {marginPercent}%
              </span>
            </div>
          </div>

          {/* 1b. UMOWA I ANEKSY */}
          {hasContractInfo && (
            <section
              data-testid="project-detail-contract-section"
              aria-labelledby="project-detail-contract-heading"
              className="p-4 bg-indigo-50/50 dark:bg-indigo-950/20 rounded-xl border border-indigo-200 dark:border-indigo-900/50 space-y-3"
            >
              <h4
                id="project-detail-contract-heading"
                className="font-bold text-indigo-950 dark:text-indigo-200 text-xs flex items-center gap-1.5 uppercase tracking-wider"
              >
                <FileText className="w-4 h-4 text-indigo-700 dark:text-indigo-400" aria-hidden="true" />
                <span>Umowa i aneksy</span>
              </h4>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 text-[11px]">
                {project.contractNumber && (
                  <div className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-indigo-200/70 dark:border-indigo-900/40">
                    <span className="text-slate-600 dark:text-slate-400 block">Nr umowy</span>
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      {project.contractNumber}
                    </span>
                  </div>
                )}
                {project.contractDate && (
                  <div className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-indigo-200/70 dark:border-indigo-900/40">
                    <span className="text-slate-600 dark:text-slate-400 block">Data umowy</span>
                    <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                      {project.contractDate}
                    </span>
                  </div>
                )}
                {project.contractDate && effectiveContractEndDate && (
                  <div className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-indigo-200/70 dark:border-indigo-900/40">
                    <span className="text-slate-600 dark:text-slate-400 block">Termin zakończenia umowy</span>
                    <span
                      data-testid="project-detail-contract-end-date"
                      className="font-mono font-semibold text-slate-900 dark:text-slate-100"
                    >
                      {effectiveContractEndDate}
                      {effectiveContractDurationDays !== undefined
                        ? ` (${effectiveContractDurationDays} dni)`
                        : ''}
                    </span>
                  </div>
                )}
                {scheduleDiffersFromContract && (
                  <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800">
                    <span className="text-amber-900 dark:text-amber-200 block">Termin harmonogramu</span>
                    <span
                      data-testid="project-detail-schedule-end-date"
                      className="font-mono font-semibold text-amber-950 dark:text-amber-100"
                    >
                      {project.dueDate} ({project.durationDays} dni)
                    </span>
                  </div>
                )}
                {contractTerms.hasAnnexes && (
                  <div className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-indigo-200/70 dark:border-indigo-900/40">
                    <span className="text-slate-600 dark:text-slate-400 block">
                      Termin umowy (pierwotny → obowiązujący)
                    </span>
                    <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                      {contractTerms.originalDueDate || '—'}
                      {contractTerms.originalDurationDays !== undefined
                        ? ` (${contractTerms.originalDurationDays} dni)`
                        : ''}{' '}
                      → {contractTerms.effectiveDueDate} ({contractTerms.effectiveDurationDays} dni)
                    </span>
                  </div>
                )}
                {canViewProjectFinance && contractTerms.hasAnnexes && contractTerms.originalValueNet !== undefined && (
                  <div className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-indigo-200/70 dark:border-indigo-900/40">
                    <span className="text-slate-600 dark:text-slate-400 block">
                      Kwota netto (pierwotna → obowiązująca)
                    </span>
                    <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                      {formatMoney(contractTerms.originalValueNet)} → {formatMoney(contractTerms.effectiveValueNet ?? 0)} zł
                    </span>
                  </div>
                )}
              </div>

              {canViewProjectFinance && contractTerms.trancheMismatch && (
                <div
                  role="alert"
                  className="p-2 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-[11px] flex items-start gap-2"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 text-amber-700 dark:text-amber-400 mt-0.5" aria-hidden="true" />
                  <span>{contractTerms.trancheMismatch.message}</span>
                </div>
              )}

              {contractTerms.sortedAnnexes.length > 0 && (
                <div className="space-y-1.5">
                  <span className="text-[11px] font-semibold text-indigo-900 dark:text-indigo-200 block">
                    Aneksy ({contractTerms.sortedAnnexes.length})
                  </span>
                  <ul data-testid="project-detail-annexes-list" className="space-y-1.5">
                    {contractTerms.sortedAnnexes.map((annex) => (
                      <li
                        key={annex.id}
                        data-testid="project-detail-annex-item"
                        className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-indigo-200/70 dark:border-indigo-900/40 text-[11px] space-y-1"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-bold text-slate-900 dark:text-slate-100">
                            {annex.number}
                          </span>
                          <span className="font-mono text-slate-600 dark:text-slate-400">
                            data: {annex.date}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-3 text-slate-700 dark:text-slate-300">
                          {(annex.newDueDate || annex.newDurationDays !== undefined) && (
                            <span className="font-mono">
                              Nowy termin: <strong>{annex.newDueDate || '—'}</strong>
                              {annex.newDurationDays !== undefined
                                ? ` (${annex.newDurationDays} dni)`
                                : ''}
                            </span>
                          )}
                          {canViewProjectFinance && annex.newValueNet !== undefined && (
                            <span className="font-mono">
                              Nowa kwota netto: <strong>{formatMoney(annex.newValueNet)} zł</strong>
                            </span>
                          )}
                        </div>
                        {annex.notes && (
                          <p className="text-slate-600 dark:text-slate-400 whitespace-pre-wrap break-words">
                            {annex.notes}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>
          )}

          {/* 2. CLIENT & DISK PATH DETAILS */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Zamawiający / Inwestor */}
            <div className="p-4 bg-slate-50 dark:bg-slate-800/40 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
              <h4 className="font-bold text-slate-700 dark:text-slate-200 text-xs flex items-center gap-1.5 uppercase tracking-wider">
                <Building2 className="w-4 h-4 text-sky-600 dark:text-sky-400" aria-hidden="true" />
                <span>Dane Zamawiającego / Inwestora</span>
              </h4>

              {project.clientName ? (
                <div className="space-y-2">
                  <div className="font-bold text-sm text-slate-900 dark:text-white">
                    {project.clientName}
                  </div>
                  {project.clientNip && (
                    <div className="text-slate-600 dark:text-slate-400 flex items-center gap-2">
                      <span className="font-mono text-slate-600 dark:text-slate-400">NIP:</span>
                      <span className="font-mono font-semibold">{project.clientNip}</span>
                    </div>
                  )}
                  {project.clientContactPerson && (
                    <div className="text-slate-600 dark:text-slate-400">
                      <span className="text-slate-600 dark:text-slate-400">Kontakt: </span>
                      <span className="font-medium text-slate-800 dark:text-slate-200">{project.clientContactPerson}</span>
                    </div>
                  )}
                  <div className="flex flex-wrap gap-3 pt-1">
                    {project.clientPhone && (
                      <a
                        href={`tel:${project.clientPhone}`}
                        className="flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline"
                      >
                        <Phone className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{project.clientPhone}</span>
                      </a>
                    )}
                    {project.clientEmail && (
                      <a
                        href={`mailto:${project.clientEmail}`}
                        className="flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline"
                      >
                        <Mail className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>{project.clientEmail}</span>
                      </a>
                    )}
                  </div>
                  {project.clientAddress && (
                    <div className="text-slate-600 dark:text-slate-400 flex items-start gap-1.5 pt-1">
                      <MapPin className="w-3.5 h-3.5 shrink-0 mt-0.5 text-slate-600 dark:text-slate-400" aria-hidden="true" />
                      <span>{project.clientAddress}</span>
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-slate-600 dark:text-slate-400 italic py-2">
                  Brak wprowadzonych danych zamawiającego dla tego projektu.
                </div>
              )}
            </div>

            {/* Lokalizacja na dysku & Zespół */}
            <div className="space-y-4">
              {/* Lokalizacja na dysku / NAS */}
              <div className="p-4 bg-slate-50 dark:bg-slate-800/40 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2">
                <h4 className="font-bold text-slate-700 dark:text-slate-200 text-xs flex items-center gap-1.5 uppercase tracking-wider">
                  <HardDrive className="w-4 h-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  <span>Ścieżka na dysku / serwerze NAS</span>
                </h4>
                {project.diskPath ? (
                  <div className="flex items-center justify-between gap-2 p-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                    <span className="font-mono text-slate-700 dark:text-slate-300 truncate">
                      {project.diskPath}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyPath}
                      aria-label={copiedDiskPath ? 'Skopiowano ścieżkę do schowka' : 'Skopiuj ścieżkę do schowka'}
                      className="p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white shrink-0"
                      title="Skopiuj ścieżkę do schowka"
                    >
                      {copiedDiskPath ? <Check className="w-4 h-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" /> : <Copy className="w-4 h-4" aria-hidden="true" />}
                    </button>
                  </div>
                ) : (
                  <div className="text-slate-600 dark:text-slate-400 italic">
                    Nie skonfigurowano ścieżki do plików projektu na serwerze pracowni.
                  </div>
                )}
              </div>

              {/* Zespół projektowy */}
              <div className="p-4 bg-slate-50 dark:bg-slate-800/40 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2">
                <h4 className="font-bold text-slate-700 dark:text-slate-200 text-xs flex items-center gap-1.5 uppercase tracking-wider">
                  <Users className="w-4 h-4 text-purple-600 dark:text-purple-400" aria-hidden="true" />
                  <span>Zespół projektowy ({assignedMembers.length})</span>
                </h4>
                <div className="flex flex-wrap gap-2">
                  {assignedMembers.length > 0 ? (
                    assignedMembers.map((m) => (
                      <div
                        key={m.id}
                        className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xs"
                      >
                        <div className="w-5 h-5 rounded-full bg-sky-700 text-white font-bold text-[10px] flex items-center justify-center" aria-hidden="true">
                          {m.initials}
                        </div>
                        <span className="font-semibold text-slate-800 dark:text-slate-200">{m.name}</span>
                        <span className="text-[10px] text-slate-600 dark:text-slate-400 font-normal">({m.department})</span>
                      </div>
                    ))
                  ) : (
                    <span className="text-slate-600 dark:text-slate-400 italic">Brak przypisanych członków zespołu.</span>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* 3. TASK STATISTICS */}
          <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="font-bold text-slate-700 dark:text-slate-200 text-xs flex items-center gap-1.5 uppercase tracking-wider">
                <Layers className="w-4 h-4 text-sky-600 dark:text-sky-400" aria-hidden="true" />
                <span>Stan realizacji zadań projektu ({nonCancelledTasksCount})</span>
              </h4>
              <span className="font-mono text-[11px] text-slate-600 dark:text-slate-400">
                Ukończono: {completedTasksCount}/{nonCancelledTasksCount}
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-center">
              <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60">
                <span className="font-mono font-bold text-base text-emerald-700 dark:text-emerald-300 block">
                  {completedTasksCount}
                </span>
                <span className="text-[10px] text-emerald-800 dark:text-emerald-200 font-semibold">Ukończone</span>
              </div>
              <div className="p-2.5 rounded-lg bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800/60">
                <span className="font-mono font-bold text-base text-sky-700 dark:text-sky-300 block">
                  {inProgressTasksCount}
                </span>
                <span className="text-[10px] text-sky-800 dark:text-sky-200 font-semibold">W toku</span>
              </div>
              <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/60">
                <span className="font-mono font-bold text-base text-rose-700 dark:text-rose-300 block">
                  {blockedTasksCount}
                </span>
                <span className="text-[10px] text-rose-800 dark:text-rose-200 font-semibold">Zablokowane</span>
              </div>
              <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60">
                <span className="font-mono font-bold text-base text-amber-700 dark:text-amber-300 block">
                  {criticalTasksCount}
                </span>
                <span className="text-[10px] text-amber-800 dark:text-amber-200 font-semibold">Krytyczne</span>
              </div>
            </div>
          </div>

          {/* 4. ELEMENTY DO ODBIORU */}
          <DeliverablesEditor
            deliverables={deliverables}
            paymentTranches={project.paymentTranches}
            canEdit={canEditProjectDeliverables}
            mode="immediate"
            currentUserName={currentUser?.name || 'Użytkownik'}
            serverError={deliverablesError}
            onClearServerError={() => setDeliverablesError(null)}
            onSaveList={
              onUpdateDeliverables
                ? async (nextList) => {
                    const res = await onUpdateDeliverables(project, nextList);
                    if (res && typeof res === 'object' && 'ok' in res && !res.ok) {
                      setDeliverablesError(res.error || 'Nie udało się zapisać elementów do odbioru.');
                    }
                    return res;
                  }
                : undefined
            }
            onQuickProgress={
              onQuickProgress
                ? async (deliverableId, doneCopies, subitemId) => {
                    const res = await onQuickProgress(project, deliverableId, doneCopies, subitemId);
                    if (res && typeof res === 'object' && 'ok' in res && !res.ok) {
                      setDeliverablesError(
                        res.error || 'Nie udało się zapisać postępu elementu do odbioru.'
                      );
                    }
                    return res;
                  }
                : undefined
            }
            listAriaLabel="Lista elementów do odbioru w szczegółach projektu"
          />
        </ScrollRegion>

        {/* Footer Actions */}
        <div className="p-4 px-6 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!canArchiveProject}
              onClick={() => {
                if (!canArchiveProject) return;
                handleArchiveClick();
              }}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors shadow-2xs disabled:opacity-50 disabled:cursor-not-allowed ${
                project.isArchived
                  ? 'bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border-sky-300 dark:border-sky-800 hover:bg-sky-100'
                  : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 border-amber-300 dark:border-amber-800 hover:bg-amber-100'
              }`}
              title={
                !canArchiveProject
                  ? 'Brak uprawnienia: projects.archive. Poproś administratora.'
                  : project.isArchived
                    ? 'Przywróć projekt do aktywnych'
                    : 'Przenieś projekt do archiwum'
              }
            >
              {project.isArchived ? (
                <>
                  <RotateCcw className="w-3.5 h-3.5 text-sky-600" />
                  <span>Przywróć z archiwum</span>
                </>
              ) : (
                <>
                  <Archive className="w-3.5 h-3.5 text-amber-600" />
                  <span>Zarchiwizuj projekt</span>
                </>
              )}
            </button>

            {onOpenFinancials && canViewProjectFinance && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenFinancials(project);
                }}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800 hover:bg-emerald-100 font-semibold text-xs transition-colors"
              >
                <DollarSign className="w-3.5 h-3.5" />
                <span>Bilans & Wyceny</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {onEditProject && (
              <button
                type="button"
                disabled={!canEditProject}
                title={
                  !canEditProject
                    ? 'Brak uprawnienia: projects.edit. Poproś administratora.'
                    : undefined
                }
                onClick={() => {
                  if (!canEditProject) return;
                  onClose();
                  onEditProject(project);
                }}
                className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:bg-slate-300 dark:disabled:bg-slate-800 text-white disabled:text-slate-600 dark:disabled:text-slate-400 disabled:cursor-not-allowed font-semibold text-xs shadow-xs transition-colors"
              >
                <Edit3 className="w-3.5 h-3.5" />
                <span>Edytuj dane projektu</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-1.5 rounded-lg bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 font-semibold text-xs transition-colors"
            >
              Zamknij
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
