import React, { useEffect, useId, useRef, useState } from 'react';
import type { Project, ProjectDeliverable, User } from '../../types';
import type { FormSubmitResult } from '../../hooks/useFormSubmit';
import { can } from '../../utils/permissions';
import { getDeliverablesSummary } from '../../utils/deliverables';
import { getProjectDisplayName } from '../../utils/projectMeta';
import { useFocusTrap } from '../../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../../hooks/useDismissOnOutsideClick';
import { ScrollRegion } from '../ScrollRegion';
import { DeliverablesEditor } from './DeliverablesEditor';
import { PackageCheck, X } from 'lucide-react';

const EMPTY_DELIVERABLES: ProjectDeliverable[] = [];

export interface ProjectDeliverablesModalProps {
  project: Project | null;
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
}

export const ProjectDeliverablesModal: React.FC<ProjectDeliverablesModalProps> = ({
  project,
  currentUser,
  isOpen,
  onClose,
  onUpdateDeliverables,
  onQuickProgress,
}) => {
  const modalRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setServerError(null);
    }
  }, [isOpen, project?.id]);

  const { backdropProps, requestClose } = useDismissOnOutsideClick({
    isOpen: Boolean(isOpen && project),
    mode: 'dismiss',
    panelRef: modalRef,
    onDismiss: onClose,
  });

  useFocusTrap({
    isOpen: Boolean(isOpen && project),
    onClose: requestClose,
    containerRef: modalRef,
  });

  if (!isOpen || !project) return null;

  const displayName = getProjectDisplayName(project);
  const canEditDeliverables = Boolean(
    can(currentUser, 'projects.edit', project) && (onQuickProgress || onUpdateDeliverables)
  );
  const deliverables = Array.isArray(project.deliverables) ? project.deliverables : EMPTY_DELIVERABLES;
  const summary = getDeliverablesSummary(deliverables);

  return (
    <div
      className="fixed inset-0 bg-slate-950/75 backdrop-blur-xs z-[60] flex items-center justify-center p-4"
      {...backdropProps}
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-3xl max-h-[88vh] flex flex-col rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-2xl overflow-hidden text-xs"
      >
        {/* Nagłówek (Grupa A — zamykanie tłem, Esc i przyciskiem Zamknij) */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/70 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 rounded-lg bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 shrink-0">
              <PackageCheck className="w-4 h-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h3 id={titleId} className="text-sm font-bold text-slate-900 dark:text-white truncate">
                Elementy do odbioru – {project.key} {displayName}
              </h3>
              <p className="text-[11px] text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                Wykonano {summary.copiesDone} z {summary.copiesTotal} egz. · {summary.done} z {summary.total} pozycji ({summary.percent}%)
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={requestClose}
            aria-label="Zamknij okno elementów do odbioru"
            className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Treść z przewijanym obszarem */}
        <ScrollRegion
          label="Lista i postęp elementów do odbioru"
          className="flex-1 overflow-y-auto p-5 space-y-3"
        >
          <DeliverablesEditor
            deliverables={deliverables}
            paymentTranches={project.paymentTranches}
            canEdit={canEditDeliverables}
            mode="immediate"
            currentUserName={currentUser?.name}
            serverError={serverError}
            onClearServerError={() => setServerError(null)}
            onSaveList={
              onUpdateDeliverables
                ? async (nextList) => {
                    const res = await onUpdateDeliverables(project, nextList);
                    if (res && typeof res === 'object' && 'ok' in res && !res.ok) {
                      setServerError(res.error || 'Nie udało się zapisać elementów do odbioru.');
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
                      setServerError(
                        res.error || 'Nie udało się zaktualizować postępu elementu do odbioru.'
                      );
                    }
                    return res;
                  }
                : undefined
            }
            listAriaLabel="Lista elementów do odbioru projektu"
          />
        </ScrollRegion>

        {/* Stopka (Grupa A — wyłącznie przycisk Zamknij) */}
        <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/70 flex items-center justify-between gap-3 shrink-0">
          <span className="text-[11px] text-slate-600 dark:text-slate-400">
            {canEditDeliverables
              ? 'Zmiany wykonania zapisują się natychmiast na serwerze.'
              : 'Tryb tylko do odczytu (brak uprawnienia do edycji projektu).'}
          </span>
          <button
            type="button"
            onClick={requestClose}
            className="px-4 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 font-semibold transition-colors"
          >
            Zamknij
          </button>
        </div>
      </div>
    </div>
  );
};
