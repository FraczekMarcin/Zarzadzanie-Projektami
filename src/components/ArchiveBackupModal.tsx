import React, { useRef, useState } from 'react';
import {
  X,
  Download,
  FileText,
  FileSpreadsheet,
  AlertTriangle,
  CheckCircle2,
} from 'lucide-react';
import { Project, Task, User, Comment } from '../types';
import { CURRENT_APP_VERSION } from '../data/dockerConfig';
import { sanitizeUsersForBackup } from '../utils/authSecurity';
import { buildVisibleProjectsCsv, buildVisibleTasksCsv } from '../utils/backupHelpers';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { ScrollRegion } from './ScrollRegion';

interface ArchiveBackupModalProps {
  isOpen: boolean;
  onClose: () => void;
  projects: Project[];
  tasks: Task[];
  users: User[];
  comments: Comment[];
}

export const ArchiveBackupModal: React.FC<ArchiveBackupModalProps> = ({
  isOpen,
  onClose,
  projects,
  tasks,
  users,
  comments,
}) => {
  const modalRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [exportMessage, setExportMessage] = useState<string | null>(null);

  const { backdropProps, flashClassName, requestClose } = useDismissOnOutsideClick({
    isOpen,
    mode: 'dismiss',
    panelRef: modalRef,
    onDismiss: onClose,
  });

  useFocusTrap({
    isOpen,
    onClose: requestClose,
    containerRef: modalRef,
  });

  if (!isOpen) return null;

  const triggerDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const todaySlug = new Date().toISOString().slice(0, 10);

  const handleDownloadJson = () => {
    const payload = {
      isSystemBackup: false,
      scope: 'visible-user-data',
      version: CURRENT_APP_VERSION,
      exportedAt: new Date().toISOString(),
      projects,
      tasks,
      users: sanitizeUsersForBackup(users),
      comments,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const filename = `eksport-danych-widocznych-${todaySlug}.json`;
    triggerDownload(blob, filename);
    setExportMessage(`Pobrano plik JSON z danymi widocznymi dla Twojego konta: ${filename}`);
  };

  const handleDownloadProjectsCsv = () => {
    const csv = buildVisibleProjectsCsv(projects);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const filename = `eksport-projekty-${todaySlug}.csv`;
    triggerDownload(blob, filename);
    setExportMessage(`Pobrano plik CSV projektów (${projects.length}): ${filename}`);
  };

  const handleDownloadTasksCsv = () => {
    const csv = buildVisibleTasksCsv(tasks, projects, users);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const filename = `eksport-zadania-${todaySlug}.csv`;
    triggerDownload(blob, filename);
    setExportMessage(`Pobrano plik CSV zadań (${tasks.length}): ${filename}`);
  };

  return (
    <div
      {...backdropProps}
      className="fixed inset-0 z-50 bg-slate-900/50 dark:bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in"
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="visible-export-modal-title"
        className={`bg-white dark:bg-slate-900 rounded-xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden animate-in zoom-in-95 ${flashClassName}`}
      >
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-sky-700 text-white flex items-center justify-center font-bold shadow-xs">
              <Download className="w-4 h-4" aria-hidden="true" />
            </div>
            <div>
              <h2
                id="visible-export-modal-title"
                className="text-base font-bold text-slate-900 dark:text-white"
              >
                Eksport danych widocznych dla mnie (CSV/JSON)
              </h2>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Pobranie lokalnego zestawienia z przeglądarki ({projects.length} projektów, {tasks.length} zadań).
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={requestClose}
            aria-label="Zamknij okno eksportu danych"
            className="text-slate-600 dark:text-slate-300 hover:text-slate-800 dark:hover:text-white p-1.5 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        <ScrollRegion
          label="Opcje eksportu danych widocznych dla użytkownika"
          className="p-6 overflow-y-auto space-y-5 flex-1"
        >
          <div
            role="note"
            className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-amber-950 dark:text-amber-100 text-xs flex items-start gap-3"
          >
            <AlertTriangle className="w-5 h-5 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1 leading-relaxed">
              <p className="font-bold">To NIE jest kopia zapasowa systemu.</p>
              <p>
                Eksport obejmuje wyłącznie dane widoczne dla Twojego konta zgodnie z nadanymi uprawnieniami i nie zawiera sekretów serwera, sesji ani danych spoza Twojego dostępu. Pełne kopie zapasowe całego systemu wykonuje wyłącznie serwer (administrator: Ustawienia &gt; Kopie zapasowe).
              </p>
            </div>
          </div>

          {exportMessage && (
            <div
              role="status"
              aria-live="polite"
              className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200 text-xs flex items-center gap-2"
            >
              <CheckCircle2 className="w-4 h-4 text-emerald-700 dark:text-emerald-400 shrink-0" aria-hidden="true" />
              <span>{exportMessage}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 flex flex-col justify-between space-y-3">
              <div>
                <h3 className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <FileSpreadsheet className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                  <span>Arkusze CSV (Excel / Calc)</span>
                </h3>
                <p className="text-xs text-slate-600 dark:text-slate-300 mt-1 leading-relaxed">
                  Kodowanie UTF-8 z BOM oraz zabezpieczeniem przed interpretacją formuł.
                </p>
              </div>
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={handleDownloadProjectsCsv}
                  className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-sky-700 hover:bg-sky-800 text-white text-xs font-semibold transition-colors"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Pobierz CSV projektów</span>
                </button>
                <button
                  type="button"
                  onClick={handleDownloadTasksCsv}
                  className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 text-xs font-semibold transition-colors"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Pobierz CSV zadań</span>
                </button>
              </div>
            </div>

            <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40 flex flex-col justify-between space-y-3">
              <div>
                <h3 className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <FileText className="w-4 h-4 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
                  <span>Zrzut roboczy JSON</span>
                </h3>
                <p className="text-xs text-slate-600 dark:text-slate-300 mt-1 leading-relaxed">
                  Eksportuje widoczne projekty, zadania i komentarze do pliku JSON (bez haseł i tokenów).
                </p>
              </div>
              <button
                type="button"
                onClick={handleDownloadJson}
                className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold transition-colors"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Pobierz JSON widocznych danych</span>
              </button>
            </div>
          </div>
        </ScrollRegion>

        <div className="px-6 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 flex items-center justify-end">
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-600 text-white text-xs font-semibold rounded-lg transition-colors"
          >
            Zamknij
          </button>
        </div>
      </div>
    </div>
  );
};
