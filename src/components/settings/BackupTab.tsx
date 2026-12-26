import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  HardDrive,
  RefreshCw,
  Play,
  Plus,
  Edit3,
  Trash2,
  Save,
  Download,
  CheckCircle2,
  AlertTriangle,
  AlertCircle,
  Lock,
  Unlock,
  KeyRound,
  Terminal,
  Copy,
  Check,
  X,
  FileSpreadsheet,
  PlugZap,
} from 'lucide-react';
import type { User } from '../../types';
import {
  BackupConfigResponse,
  BackupRunReport,
  BackupTargetTestResponse,
  computeNextScheduledBackupLabel,
  DAYS_OF_WEEK_PL,
  ENCRYPTED_APP_BACKUP_RESTORE_TEST_CMD,
  formatBytes,
  formatTimestampPl,
  LocalBackupFileEntry,
  PublicBackupTarget,
  RESTORE_TEST_CMD,
  TARGET_TYPE_LABELS,
} from '../../utils/backupHelpers';
import { copyToClipboard } from '../../utils/clipboard';
import { normalizeSubmitError, parseApiErrorResponse, useFormSubmit } from '../../hooks/useFormSubmit';
import { FormError } from '../FormError';
import { useSettingsTabDirty } from './SettingsDirtyContext';
import { useFocusTrap } from '../../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../../hooks/useDismissOnOutsideClick';
import { BackupTargetModal } from './BackupTargetModal';
import { ScrollRegion } from '../ScrollRegion';

export interface BackupTabProps {
  isOpen: boolean;
  currentUser: User | null;
  appTimezone?: string;
  onClose: () => void;
  onOpenArchiveModal?: () => void;
  onRefreshBackupStatus?: () => void;
}

type PendingAction =
  | { kind: 'run' }
  | { kind: 'test'; target: PublicBackupTarget }
  | { kind: 'delete'; target: PublicBackupTarget }
  | { kind: 'approveHostKey'; target: PublicBackupTarget };

interface PasswordConfirmDialogProps {
  action: PendingAction | null;
  allTargets: PublicBackupTarget[];
  onClose: () => void;
  onRunCompleted: (report: BackupRunReport) => void;
  onTestCompleted: (result: BackupTargetTestResponse, targetName: string) => void;
  onTargetsUpdated: (config: BackupConfigResponse, message: string) => void;
}

function serializeTargetForDelete(t: PublicBackupTarget): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: t.id,
    name: t.name,
    type: t.type,
    enabled: t.enabled,
    retention: t.retention,
  };
  if (t.type === 'directory') {
    base.directoryPath = t.directoryPath || '';
  } else if (t.type === 'ftp' || t.type === 'ftps') {
    base.host = t.host || '';
    base.port = t.port ?? 21;
    base.user = t.user || '';
    base.remotePath = t.remotePath || '/';
    base.passive = t.passive !== false;
    base.allowSelfSigned = Boolean(t.allowSelfSigned);
  } else if (t.type === 'sftp') {
    base.host = t.host || '';
    base.port = t.port ?? 22;
    base.user = t.user || '';
    base.remotePath = t.remotePath || '/';
  } else if (t.type === 'smb') {
    base.host = t.host || '';
    base.share = t.share || '';
    base.subdirectory = t.subdirectory || '';
    base.user = t.user || '';
    base.domain = t.domain || '';
    base.smbProtocol = t.smbProtocol || 'SMB3';
  }
  return base;
}

const BackupActionConfirmDialog: React.FC<PasswordConfirmDialogProps> = ({
  action,
  allTargets,
  onClose,
  onRunCompleted,
  onTestCompleted,
  onTargetsUpdated,
}) => {
  const isOpen = action !== null;
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const [password, setPassword] = useState('');
  const actionSubmit = useFormSubmit();
  const errorId = 'backup-action-confirm-error';

  useEffect(() => {
    if (isOpen) {
      setPassword('');
      actionSubmit.clearError();
      window.requestAnimationFrame(() => inputRef.current?.focus());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, action]);

  const { backdropProps, flashClassName, requestClose } = useDismissOnOutsideClick({
    isOpen,
    mode: 'form',
    panelRef: dialogRef,
    onDismiss: onClose,
    disabled: actionSubmit.isSubmitting,
    isDirty: password.length > 0,
    cancelButtonRef,
  });

  useFocusTrap({
    isOpen,
    onClose: requestClose,
    containerRef: dialogRef,
    disableEscape: actionSubmit.isSubmitting,
  });

  if (!isOpen || !action) return null;

  let title = '';
  let description = '';
  let submitLabel = 'Potwierdź';
  let submitDanger = false;

  if (action.kind === 'run') {
    title = 'Wykonaj i wyślij kopię zapasową teraz';
    description =
      'Serwer utworzy nową migawkę pliku app_state.json i prześle ją na wszystkie włączone cele.';
    submitLabel = 'Wyślij teraz';
  } else if (action.kind === 'test') {
    title = `Testuj połączenie: ${action.target.name}`;
    description = `Serwer wykona rzeczywisty test połączenia, zapisu, odczytu i usunięcia pliku kontrolnego dla celu „${action.target.name}” (${TARGET_TYPE_LABELS[action.target.type]}).`;
    submitLabel = 'Testuj połączenie';
  } else if (action.kind === 'delete') {
    title = `Usuń cel: ${action.target.name}`;
    description = `Czy na pewno usunąć cel „${action.target.name}” z konfiguracji kopii zapasowych? Lokalne i zdalne pliki kopii nie zostaną usunięte.`;
    submitLabel = 'Usuń cel';
    submitDanger = true;
  } else if (action.kind === 'approveHostKey') {
    title = `Zatwierdź nowy klucz hosta SFTP: ${action.target.name}`;
    description = `Oczekujący odcisk klucza hosta: ${action.target.pendingHostKeyFingerprint || 'nieznany'}. Zatwierdź tylko wtedy, gdy zmiana klucza pochodzi z zaufanej przebudowy serwera.`;
    submitLabel = 'Zatwierdź klucz';
  }

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    actionSubmit.clearError();
    if (!password) {
      actionSubmit.setValidationError(
        'Podaj aktualne hasło administratora, aby wykonać operację.',
        'currentPassword'
      );
      return;
    }

    await actionSubmit.submit(
      async () => {
        if (action.kind === 'run') {
          const res = await fetch('/api/admin/backups/run', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ currentPassword: password }),
          });
          if (!res.ok) {
            const parsed = await parseApiErrorResponse(
              res,
              'Nie udało się wykonać kopii zapasowej.'
            );
            return { ok: false, status: res.status, ...parsed };
          }
          const json = (await res.json()) as BackupRunReport;
          onRunCompleted(json);
          return { ok: true };
        }

        if (action.kind === 'test') {
          const res = await fetch(
            `/api/admin/backups/targets/${encodeURIComponent(action.target.id)}/test`,
            {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ currentPassword: password }),
            }
          );
          if (!res.ok) {
            const parsed = await parseApiErrorResponse(
              res,
              'Nie udało się przetestować połączenia.'
            );
            return { ok: false, status: res.status, ...parsed };
          }
          const json = (await res.json()) as BackupTargetTestResponse;
          onTestCompleted(json, action.target.name);
          return { ok: true };
        }

        if (action.kind === 'delete') {
          const remaining = allTargets
            .filter((t) => t.id !== action.target.id)
            .map(serializeTargetForDelete);
          const res = await fetch('/api/admin/backups/config', {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              currentPassword: password,
              targets: remaining,
            }),
          });
          if (!res.ok) {
            const parsed = await parseApiErrorResponse(res, 'Nie udało się usunąć celu.');
            return { ok: false, status: res.status, ...parsed };
          }
          const json = await res.json();
          onTargetsUpdated(
            json.config as BackupConfigResponse,
            `Usunięto cel „${action.target.name}”.`
          );
          return { ok: true };
        }

        const res = await fetch(
          `/api/admin/backups/targets/${encodeURIComponent(action.target.id)}/approve-host-key`,
          {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ currentPassword: password }),
          }
        );
        if (!res.ok) {
          const parsed = await parseApiErrorResponse(
            res,
            'Nie udało się zatwierdzić klucza hosta SFTP.'
          );
          return { ok: false, status: res.status, ...parsed };
        }
        onTargetsUpdated(
          // zostanie przeładowane przez caller
          undefined as unknown as BackupConfigResponse,
          `Zatwierdzono nowy odcisk klucza hosta SFTP dla celu „${action.target.name}”.`
        );
        return { ok: true };
      },
      { fallbackError: 'Operacja nie powiodła się.' }
    );
  };

  return (
    <div
      {...backdropProps}
      className="fixed inset-0 z-60 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="backup-confirm-dialog-title"
        className={`bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full max-w-md overflow-hidden ${flashClassName}`}
      >
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/80 flex items-center justify-between">
          <h3 id="backup-confirm-dialog-title" className="text-sm font-bold text-slate-900 dark:text-white">
            {title}
          </h3>
          <button
            type="button"
            disabled={actionSubmit.isSubmitting}
            onClick={requestClose}
            aria-label="Zamknij okno potwierdzenia"
            className="p-1 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleConfirm} className="p-5 space-y-4">
          <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed break-words">
            {description}
          </p>

          <div>
            <label htmlFor="backup-confirm-password" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
              Aktualne hasło administratora
            </label>
            <input
              ref={inputRef}
              id="backup-confirm-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              placeholder="Wpisz aktualne hasło logowania"
              {...actionSubmit.getFieldA11yProps('currentPassword', errorId)}
              className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs"
            />
          </div>

          <FormError
            id={errorId}
            error={actionSubmit.submitError}
            alertRef={actionSubmit.alertRef}
            onDismiss={actionSubmit.clearError}
          />

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              ref={cancelButtonRef}
              type="button"
              disabled={actionSubmit.isSubmitting}
              onClick={requestClose}
              className="px-3.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 text-xs font-semibold disabled:opacity-50"
            >
              Anuluj
            </button>
            <button
              type="submit"
              disabled={actionSubmit.isSubmitting}
              className={`px-4 py-1.5 rounded-lg text-white text-xs font-semibold disabled:opacity-60 transition-colors ${
                submitDanger
                  ? 'bg-rose-700 hover:bg-rose-800'
                  : 'bg-sky-700 hover:bg-sky-800'
              }`}
            >
              {actionSubmit.isSubmitting ? 'Wykonywanie...' : submitLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export const BackupTab: React.FC<BackupTabProps> = ({
  isOpen,
  currentUser,
  appTimezone = 'Europe/Warsaw',
  onClose,
  onOpenArchiveModal,
  onRefreshBackupStatus,
}) => {
  const reportTabDirty = useSettingsTabDirty();
  const isAdmin = currentUser?.role === 'admin';

  const [config, setConfig] = useState<BackupConfigResponse | null>(null);
  const [backups, setBackups] = useState<LocalBackupFileEntry[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Harmonogram & Retencja & Szyfrowanie
  const [schedEnabled, setSchedEnabled] = useState(true);
  const [schedHour, setSchedHour] = useState(3);
  const [schedMinute, setSchedMinute] = useState(0);
  const [schedDays, setSchedDays] = useState<number[]>([1, 2, 3, 4, 5, 6, 7]);
  const [minKeep, setMinKeep] = useState('7');
  const [maxCopies, setMaxCopies] = useState('14');
  const [maxAgeDays, setMaxAgeDays] = useState('30');
  const [passphrase, setPassphrase] = useState('');
  const [clearPassphrase, setClearPassphrase] = useState(false);
  const [schedulePassword, setSchedulePassword] = useState('');

  const scheduleSubmit = useFormSubmit();
  const scheduleErrorId = 'backup-schedule-error';
  const [scheduleSuccess, setScheduleSuccess] = useState<string | null>(null);

  // Wyniki testów i ręcznego uruchomienia
  const [testResultsById, setTestResultsById] = useState<Record<string, BackupTargetTestResponse>>({});
  const [lastRunReport, setLastRunReport] = useState<BackupRunReport | null>(null);
  const [liveStatusMessage, setLiveStatusMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // Modale pomocnicze
  const [targetModalState, setTargetModalState] = useState<{
    isOpen: boolean;
    mode: 'create' | 'edit';
    target: PublicBackupTarget | null;
  }>({ isOpen: false, mode: 'create', target: null });
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [copiedHelpKey, setCopiedHelpKey] = useState<string | null>(null);

  const applyConfigToForm = useCallback((cfg: BackupConfigResponse) => {
    setConfig(cfg);
    setSchedEnabled(cfg.schedule.enabled);
    setSchedHour(cfg.schedule.hour);
    setSchedMinute(cfg.schedule.minute);
    setSchedDays([...cfg.schedule.daysOfWeek]);
    setMinKeep(String(cfg.localRetention.minKeep));
    setMaxCopies(String(cfg.localRetention.maxCopies));
    setMaxAgeDays(String(cfg.localRetention.maxAgeDays));
    setPassphrase('');
    setClearPassphrase(false);
  }, []);

  const fetchAll = useCallback(async () => {
    if (!isAdmin) return;
    setIsLoading(true);
    setLoadError(null);
    try {
      const [cfgRes, listRes] = await Promise.all([
        fetch('/api/admin/backups/config', { credentials: 'same-origin' }),
        fetch('/api/admin/backups', { credentials: 'same-origin' }),
      ]);
      if (!cfgRes.ok) {
        const parsed = await parseApiErrorResponse(
          cfgRes,
          'Nie udało się pobrać konfiguracji kopii zapasowych.'
        );
        setLoadError(parsed.error);
        return;
      }
      const cfgJson = (await cfgRes.json()) as BackupConfigResponse;
      applyConfigToForm(cfgJson);

      if (listRes.ok) {
        const listJson = await listRes.json().catch(() => null);
        if (listJson && Array.isArray(listJson.backups)) {
          setBackups(listJson.backups as LocalBackupFileEntry[]);
        }
      }
    } catch (err: unknown) {
      setLoadError(normalizeSubmitError(err, 'Błąd połączenia z serwerem.').error);
    } finally {
      setIsLoading(false);
    }
  }, [isAdmin, applyConfigToForm]);

  useEffect(() => {
    if (isOpen && isAdmin) {
      void fetchAll();
    }
  }, [isOpen, isAdmin, fetchAll]);

  const isDaysEqual = useMemo(() => {
    if (!config) return true;
    if (schedDays.length !== config.schedule.daysOfWeek.length) return false;
    const sortedCurr = [...schedDays].sort((a, b) => a - b);
    const sortedBase = [...config.schedule.daysOfWeek].sort((a, b) => a - b);
    return sortedCurr.every((d, i) => d === sortedBase[i]);
  }, [config, schedDays]);

  const isDirty = Boolean(
    isOpen &&
      config &&
      (schedEnabled !== config.schedule.enabled ||
        schedHour !== config.schedule.hour ||
        schedMinute !== config.schedule.minute ||
        !isDaysEqual ||
        minKeep !== String(config.localRetention.minKeep) ||
        maxCopies !== String(config.localRetention.maxCopies) ||
        maxAgeDays !== String(config.localRetention.maxAgeDays) ||
        passphrase.length > 0 ||
        clearPassphrase ||
        schedulePassword.length > 0)
  );

  useEffect(() => {
    reportTabDirty('backup', isDirty);
    return () => reportTabDirty('backup', false);
  }, [isDirty, reportTabDirty]);

  const toggleDayOfWeek = (dayVal: number) => {
    setSchedDays((prev) => {
      if (prev.includes(dayVal)) {
        if (prev.length === 1) return prev; // min 1 dzień wymagany
        return prev.filter((d) => d !== dayVal);
      }
      return [...prev, dayVal].sort((a, b) => a - b);
    });
  };

  const handleSaveSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!config) return;
    scheduleSubmit.clearError();
    setScheduleSuccess(null);

    if (schedDays.length === 0) {
      scheduleSubmit.setValidationError(
        'Wybierz co najmniej jeden dzień tygodnia w harmonogramie.',
        'schedule.daysOfWeek'
      );
      return;
    }

    const parsedMinKeep = Number(minKeep.trim());
    const parsedMaxCopies = Number(maxCopies.trim());
    const parsedMaxAge = Number(maxAgeDays.trim());

    if (!Number.isInteger(parsedMinKeep) || parsedMinKeep < 1 || parsedMinKeep > 365) {
      scheduleSubmit.setValidationError(
        'Minimalna liczba kopii lokalnych musi wynosić od 1 do 365.',
        'localRetention.minKeep'
      );
      return;
    }
    if (!Number.isInteger(parsedMaxCopies) || parsedMaxCopies < parsedMinKeep || parsedMaxCopies > 365) {
      scheduleSubmit.setValidationError(
        'Maksymalna liczba kopii lokalnych nie może być mniejsza niż minimalna (maks. 365).',
        'localRetention.maxCopies'
      );
      return;
    }
    if (!Number.isInteger(parsedMaxAge) || parsedMaxAge < 1 || parsedMaxAge > 3650) {
      scheduleSubmit.setValidationError(
        'Maksymalny wiek kopii lokalnych (w dniach) musi wynosić od 1 do 3650.',
        'localRetention.maxAgeDays'
      );
      return;
    }

    if (!schedulePassword) {
      scheduleSubmit.setValidationError(
        'Podaj aktualne hasło administratora, aby zapisać harmonogram i szyfrowanie.',
        'currentPassword'
      );
      return;
    }

    const payload: Record<string, unknown> = {
      currentPassword: schedulePassword,
      schedule: {
        enabled: schedEnabled,
        hour: schedHour,
        minute: schedMinute,
        daysOfWeek: schedDays,
      },
      localRetention: {
        minKeep: parsedMinKeep,
        maxCopies: parsedMaxCopies,
        maxAgeDays: parsedMaxAge,
      },
    };

    if (clearPassphrase) {
      payload.clearPassphrase = true;
    } else if (passphrase.length > 0) {
      payload.passphrase = passphrase;
    }

    await scheduleSubmit.submit(
      async () => {
        const res = await fetch('/api/admin/backups/config', {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const parsed = await parseApiErrorResponse(
            res,
            'Nie udało się zapisać ustawień harmonogramu i szyfrowania.'
          );
          return { ok: false, status: res.status, ...parsed };
        }
        const json = await res.json();
        if (json.config) {
          applyConfigToForm(json.config as BackupConfigResponse);
        }
        setSchedulePassword('');
        setScheduleSuccess(
          Array.isArray(json.changedFields) && json.changedFields.length > 0
            ? 'Ustawienia harmonogramu, retencji i szyfrowania zostały zapisane.'
            : 'Brak nowych zmian do zapisania.'
        );
        return { ok: true };
      },
      { fallbackError: 'Nie udało się zapisać ustawień harmonogramu i szyfrowania.' }
    );
  };

  const renderStatusBadge = (target: PublicBackupTarget) => {
    if (!target.enabled) {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700">
          <span>Wyłączony</span>
        </span>
      );
    }
    switch (target.status.lastStatus) {
      case 'success':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800">
            <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
            <span>Udana wysyłka</span>
          </span>
        );
      case 'host_key_changed':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-800">
            <AlertTriangle className="w-3 h-3" aria-hidden="true" />
            <span>Zmieniony klucz hosta</span>
          </span>
        );
      case 'failed':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 border border-rose-300 dark:border-rose-800">
            <AlertCircle className="w-3 h-3" aria-hidden="true" />
            <span>Błąd wysyłki</span>
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700">
            <span>Jeszcze nie wysyłano</span>
          </span>
        );
    }
  };

  const describeTargetEndpoint = (t: PublicBackupTarget): string => {
    if (t.type === 'directory') return t.directoryPath || '—';
    if (t.type === 'smb') {
      const sub = t.subdirectory ? `/${t.subdirectory}` : '';
      return `//${t.host || ''}/${t.share || ''}${sub} (${t.smbProtocol || 'SMB3'})`;
    }
    return `${t.user || ''}@${t.host || ''}:${t.port ?? (t.type === 'sftp' ? 22 : 21)}${t.remotePath || '/'}`;
  };

  const handleCopyCommand = async (cmd: string, key: string) => {
    const ok = await copyToClipboard(cmd);
    if (ok) {
      setCopiedHelpKey(key);
      setTimeout(() => setCopiedHelpKey(null), 2000);
    }
  };

  const timeString = `${String(schedHour).padStart(2, '0')}:${String(schedMinute).padStart(2, '0')}`;
  const nextScheduledText = config
    ? computeNextScheduledBackupLabel(config.schedule, config.state.lastScheduledDate, appTimezone)
    : '—';

  const decryptCmd =
    'openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -in app_state_RRRR-MM-DD_GGMMSS.json.gz.enc | gzip -dc > /tmp/restore_state.json';
  const plainDecompressCmd =
    'gzip -dc /opt/zarzadzanie-projektami/backups/app_state_RRRR-MM-DD_GGMMSS.json.gz > /tmp/restore_state.json';
  const restoreApplyCmd =
    'jq empty /tmp/restore_state.json && docker cp /tmp/restore_state.json zarzadzanie_app:/app/data/app_state.json && docker compose restart app';
  const restoreTestCmd = RESTORE_TEST_CMD;
  const encryptedAppRestoreTestCmd = ENCRYPTED_APP_BACKUP_RESTORE_TEST_CMD;

  if (!isAdmin) {
    return (
      <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-200">
        Konfiguracja kopii zapasowych serwera jest dostępna wyłącznie dla administratora.
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-4xl">
      {/* Nagłówek */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h4 className="font-bold text-slate-900 dark:text-white text-base flex items-center gap-2">
            <HardDrive className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
            <span>Kopie zapasowe serwera</span>
          </h4>
          <p className="text-slate-600 dark:text-slate-400 text-xs mt-0.5">
            Rzeczywiste migawki bazy <code className="font-mono">app_state.json</code> z opcjonalnym szyfrowaniem OpenSSL oraz wysyłką na katalog, FTP/FTPS, SFTP i SMB.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onOpenArchiveModal && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenArchiveModal();
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-semibold transition-colors"
            >
              <FileSpreadsheet className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
              <span>Eksport danych widocznych dla mnie (CSV/JSON)</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void fetchAll()}
            disabled={isLoading}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Odśwież</span>
          </button>
        </div>
      </div>

      {loadError && (
        <div role="alert" className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{loadError}</span>
        </div>
      )}

      {/* Region komunikatów na żywo */}
      <div aria-live="polite" className="space-y-2">
        {liveStatusMessage && (
          <div
            role={liveStatusMessage.type === 'error' ? 'alert' : 'status'}
            className={`p-3 rounded-xl border text-xs flex items-center justify-between gap-2 ${
              liveStatusMessage.type === 'error'
                ? 'bg-rose-50 dark:bg-rose-950/40 border-rose-300 dark:border-rose-800 text-rose-900 dark:text-rose-200'
                : 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
            }`}
          >
            <div className="flex items-center gap-2">
              {liveStatusMessage.type === 'error' ? (
                <AlertCircle className="w-4 h-4 shrink-0 text-rose-700 dark:text-rose-400" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
              )}
              <span>{liveStatusMessage.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setLiveStatusMessage(null)}
              aria-label="Zamknij komunikat statusu"
              className="p-1 rounded hover:bg-black/5 dark:hover:bg-white/10"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      {config && (
        <>
          {/* SEKCJA 1: STAN */}
          <section aria-labelledby="backup-sec-status" className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/30 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h5 id="backup-sec-status" className="text-sm font-bold text-slate-900 dark:text-white">
                Stan
              </h5>
              <button
                type="button"
                onClick={() => setPendingAction({ kind: 'run' })}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-sky-700 hover:bg-sky-800 text-white text-xs font-semibold shadow-xs transition-colors"
              >
                <Play className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Wyślij teraz</span>
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-1">
                <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                  Ostatnia kopia
                </div>
                <div className="text-xs font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                  {config.state.lastRunAt ? formatTimestampPl(config.state.lastRunAt, appTimezone) : 'Brak'}
                </div>
                <div className="text-[11px] font-mono text-slate-600 dark:text-slate-300 truncate" title={config.state.lastSnapshotFilename || undefined}>
                  {config.state.lastSnapshotFilename
                    ? `${config.state.lastSnapshotFilename} (${formatBytes(config.state.lastSnapshotSizeBytes)})`
                    : 'Nie utworzono jeszcze migawki'}
                </div>
                {config.state.lastSnapshotFilename && (
                  <div className="pt-0.5">
                    {config.state.lastSnapshotEncrypted ? (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                        <Lock className="w-3 h-3" aria-hidden="true" />
                        <span>Zaszyfrowana</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                        <Unlock className="w-3 h-3" aria-hidden="true" />
                        <span>Bez szyfrowania</span>
                      </span>
                    )}
                  </div>
                )}
              </div>

              <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-1">
                <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                  Następna zaplanowana
                </div>
                <div className="text-xs font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                  {nextScheduledText}
                </div>
                <div className="text-[11px] text-slate-600 dark:text-slate-400">
                  Retencja lokalna: min. {config.localRetention.minKeep}, maks. {config.localRetention.maxCopies} kopii / {config.localRetention.maxAgeDays} dni
                </div>
              </div>

              <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-1">
                <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                  Skonfigurowane cele
                </div>
                <div className="text-xs font-bold font-mono tabular-nums text-slate-900 dark:text-white">
                  {config.targets.filter((t) => t.enabled).length} aktywnych / {config.targets.length} łącznie
                </div>
                <div className="text-[11px] text-slate-600 dark:text-slate-400">
                  {config.passphraseSet
                    ? 'Szyfrowanie migawek: włączone (AES-256)'
                    : 'Szyfrowanie migawek: wyłączone'}
                </div>
              </div>
            </div>

            {config.targets.length > 0 && (
              <ScrollRegion
                label="Tabela statusu celów kopii zapasowych"
                className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto bg-white dark:bg-slate-900"
              >
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] uppercase tracking-wider border-b border-slate-200 dark:border-slate-700">
                    <tr>
                      <th scope="col" className="py-2 px-3">Cel</th>
                      <th scope="col" className="py-2 px-3">Rodzaj</th>
                      <th scope="col" className="py-2 px-3">Status</th>
                      <th scope="col" className="py-2 px-3">Ostatnia udana wysyłka</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {config.targets.map((t) => (
                      <tr key={t.id}>
                        <td className="py-2 px-3 font-semibold text-slate-900 dark:text-white">
                          {t.name}
                        </td>
                        <td className="py-2 px-3 font-mono text-slate-700 dark:text-slate-300">
                          {TARGET_TYPE_LABELS[t.type]}
                        </td>
                        <td className="py-2 px-3">{renderStatusBadge(t)}</td>
                        <td className="py-2 px-3 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {t.status.lastSuccessAt
                            ? formatTimestampPl(t.status.lastSuccessAt, appTimezone)
                            : 'Brak'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            )}
          </section>

          {/* SEKCJA 2: HARMONOGRAM I SZYFROWANIE */}
          <section aria-labelledby="backup-sec-schedule" className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/30 space-y-4">
            <h5 id="backup-sec-schedule" className="text-sm font-bold text-slate-900 dark:text-white">
              Harmonogram
            </h5>

            <form onSubmit={handleSaveSchedule} className="space-y-4">
              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  id="backup-schedule-enabled"
                  type="checkbox"
                  checked={schedEnabled}
                  onChange={(e) => setSchedEnabled(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                />
                <span>
                  <span className="block text-xs font-semibold text-slate-900 dark:text-white">
                    Włącz automatyczne kopie zapasowe na serwerze
                  </span>
                  <span className="block text-[11px] text-slate-600 dark:text-slate-400">
                    Harmonogram działa według strefy czasowej serwera ({appTimezone}).
                  </span>
                </span>
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="backup-schedule-time" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Godzina wykonania (HH:MM)
                  </label>
                  <input
                    id="backup-schedule-time"
                    type="time"
                    value={timeString}
                    onChange={(e) => {
                      const [hStr, mStr] = (e.target.value || '03:00').split(':');
                      const h = Number.parseInt(hStr, 10);
                      const m = Number.parseInt(mStr, 10);
                      if (Number.isInteger(h) && h >= 0 && h <= 23) setSchedHour(h);
                      if (Number.isInteger(m) && m >= 0 && m <= 59) setSchedMinute(m);
                    }}
                    className="w-full sm:w-40 px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono tabular-nums"
                  />
                </div>

                <div>
                  <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                    Dni tygodnia
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {DAYS_OF_WEEK_PL.map((d) => {
                      const checked = schedDays.includes(d.value);
                      return (
                        <label
                          key={d.value}
                          className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer select-none transition-colors ${
                            checked
                              ? 'bg-sky-700 text-white border-sky-700'
                              : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleDayOfWeek(d.value)}
                            aria-label={d.label}
                            className="sr-only"
                          />
                          <span>{d.shortLabel}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label htmlFor="backup-ret-min" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Retencja lokalna: min. kopii
                  </label>
                  <input
                    id="backup-ret-min"
                    type="number"
                    min={1}
                    max={365}
                    value={minKeep}
                    onChange={(e) => setMinKeep(e.target.value)}
                    {...scheduleSubmit.getFieldA11yProps('localRetention.minKeep', scheduleErrorId)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono tabular-nums"
                  />
                </div>
                <div>
                  <label htmlFor="backup-ret-max" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Maks. kopii lokalnych
                  </label>
                  <input
                    id="backup-ret-max"
                    type="number"
                    min={1}
                    max={365}
                    value={maxCopies}
                    onChange={(e) => setMaxCopies(e.target.value)}
                    {...scheduleSubmit.getFieldA11yProps('localRetention.maxCopies', scheduleErrorId)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono tabular-nums"
                  />
                </div>
                <div>
                  <label htmlFor="backup-ret-days" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Maks. wiek lokalny (dni)
                  </label>
                  <input
                    id="backup-ret-days"
                    type="number"
                    min={1}
                    max={3650}
                    value={maxAgeDays}
                    onChange={(e) => setMaxAgeDays(e.target.value)}
                    {...scheduleSubmit.getFieldA11yProps('localRetention.maxAgeDays', scheduleErrorId)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono tabular-nums"
                  />
                </div>
              </div>

              {/* Fraza szyfrowania */}
              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label htmlFor="backup-passphrase-input" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Fraza szyfrowania kopii (AES-256-CBC / PBKDF2)
                  </label>
                  <div className="flex items-center gap-2">
                    {config.passphraseSet && !clearPassphrase && (
                      <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                        Fraza: zapisana
                      </span>
                    )}
                    {clearPassphrase && (
                      <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-rose-100 dark:bg-rose-950 text-rose-800 dark:text-rose-300 border border-rose-200 dark:border-rose-800">
                        Zostanie usunięta po zapisaniu
                      </span>
                    )}
                    {config.passphraseSet && (
                      <button
                        type="button"
                        onClick={() => {
                          setClearPassphrase((v) => !v);
                          setPassphrase('');
                        }}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800"
                      >
                        <Trash2 className="w-3 h-3" aria-hidden="true" />
                        <span>{clearPassphrase ? 'Cofnij usunięcie' : 'Usuń frazę'}</span>
                      </button>
                    )}
                  </div>
                </div>

                <input
                  id="backup-passphrase-input"
                  type="password"
                  value={passphrase}
                  disabled={clearPassphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  autoComplete="new-password"
                  placeholder={
                    config.passphraseSet
                      ? 'Pozostaw puste, aby zachować zapisaną frazę szyfrowania'
                      : 'Wpisz frazę szyfrowania (puste = nieszyfrowane .json.gz)'
                  }
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs disabled:opacity-60"
                />

                <div
                  role="note"
                  className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-amber-950 dark:text-amber-100 text-[11px] flex items-start gap-2"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-700 dark:text-amber-400" aria-hidden="true" />
                  <span>
                    Bez zapisanej frazy szyfrowania nie odtworzysz zaszyfrowanych kopii (.json.gz.enc). Przechowuj ją także poza serwerem (np. w menedżerze haseł pracowni).
                  </span>
                </div>
              </div>

              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-3">
                <div>
                  <label htmlFor="backup-schedule-password" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Aktualne hasło administratora (wymagane do zapisu zmian)
                  </label>
                  <input
                    id="backup-schedule-password"
                    type="password"
                    value={schedulePassword}
                    onChange={(e) => setSchedulePassword(e.target.value)}
                    autoComplete="current-password"
                    placeholder="Wpisz aktualne hasło logowania"
                    {...scheduleSubmit.getFieldA11yProps('currentPassword', scheduleErrorId)}
                    className="w-full sm:max-w-sm px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs"
                  />
                </div>

                <FormError
                  id={scheduleErrorId}
                  error={scheduleSubmit.submitError}
                  alertRef={scheduleSubmit.alertRef}
                  onDismiss={scheduleSubmit.clearError}
                />

                {scheduleSuccess && (
                  <div role="status" className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-xs flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>{scheduleSuccess}</span>
                  </div>
                )}

                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={scheduleSubmit.isSubmitting}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:opacity-60 text-white text-xs font-semibold shadow-xs transition-colors"
                  >
                    <Save className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{scheduleSubmit.isSubmitting ? 'Zapisywanie...' : 'Zapisz harmonogram'}</span>
                  </button>
                </div>
              </div>
            </form>
          </section>

          {/* SEKCJA 3: CELE */}
          <section aria-labelledby="backup-sec-targets" className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/30 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h5 id="backup-sec-targets" className="text-sm font-bold text-slate-900 dark:text-white">
                  Cele
                </h5>
                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  Zewnętrzne lokalizacje (Katalog, FTP/FTPS, SFTP, SMB), do których serwer wysyła gotowe migawki.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setTargetModalState({ isOpen: true, mode: 'create', target: null })}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 text-white text-xs font-semibold shadow-xs transition-colors"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Dodaj cel</span>
              </button>
            </div>

            {config.targets.length === 0 ? (
              <div className="p-6 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-center space-y-2">
                <p className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                  Nie skonfigurowano jeszcze żadnego celu kopii zapasowych.
                </p>
                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  Dodaj katalog zamontowany na serwerze lub serwer FTP/FTPS, SFTP albo udział SMB.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {config.targets.map((target) => {
                  const testResult = testResultsById[target.id];
                  const secretLabels: string[] = [];
                  if (target.passwordSet) secretLabels.push('Hasło: zapisane');
                  if (target.privateKeySet) secretLabels.push('Klucz SSH: zapisany');
                  if (target.privateKeyPassphraseSet) secretLabels.push('Hasło klucza: zapisane');

                  return (
                    <div
                      key={target.id}
                      className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-bold text-xs text-slate-900 dark:text-white">
                              {target.name}
                            </span>
                            <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-[10px] font-mono font-semibold">
                              {TARGET_TYPE_LABELS[target.type]}
                            </span>
                            {renderStatusBadge(target)}
                          </div>
                          <div className="text-[11px] font-mono text-slate-700 dark:text-slate-300 break-all">
                            {describeTargetEndpoint(target)}
                          </div>
                          <div className="text-[11px] text-slate-600 dark:text-slate-400 flex flex-wrap gap-x-3 gap-y-1">
                            <span>Retencja zdalna: {target.retention} kopii</span>
                            {secretLabels.map((lbl) => (
                              <span key={lbl} className="text-emerald-700 dark:text-emerald-400 font-semibold">
                                {lbl}
                              </span>
                            ))}
                            {target.status.lastSuccessAt && (
                              <span>
                                Ostatnia udana wysyłka: {formatTimestampPl(target.status.lastSuccessAt, appTimezone)}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => setPendingAction({ kind: 'test', target })}
                            aria-label={`Testuj połączenie dla ${target.name}`}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-semibold transition-colors"
                          >
                            <PlugZap className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                            <span>Testuj połączenie</span>
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setTargetModalState({ isOpen: true, mode: 'edit', target })
                            }
                            aria-label={`Edytuj cel ${target.name}`}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 text-xs font-semibold transition-colors"
                          >
                            <Edit3 className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Edytuj</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setPendingAction({ kind: 'delete', target })}
                            aria-label={`Usuń cel ${target.name}`}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-200 dark:border-rose-800 bg-white dark:bg-slate-900 hover:bg-rose-50 dark:hover:bg-rose-950/60 text-rose-700 dark:text-rose-300 text-xs font-semibold transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Usuń</span>
                          </button>
                        </div>
                      </div>

                      {/* Odcisk SFTP TOFU / zmiana klucza */}
                      {target.type === 'sftp' && (target.trustedHostKeyFingerprint || target.pendingHostKeyFingerprint) && (
                        <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-[11px] space-y-1.5">
                          {target.trustedHostKeyFingerprint && (
                            <div className="text-slate-700 dark:text-slate-300 font-mono break-all">
                              <span className="font-sans font-semibold">Zaufany odcisk klucza hosta: </span>
                              {target.trustedHostKeyFingerprint}
                            </div>
                          )}
                          {target.pendingHostKeyFingerprint && (
                            <div role="alert" className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-800 text-amber-950 dark:text-amber-100 flex flex-wrap items-center justify-between gap-2">
                              <div className="space-y-0.5 break-all">
                                <div className="font-bold flex items-center gap-1.5">
                                  <KeyRound className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400" aria-hidden="true" />
                                  <span>Wykryto zmianę klucza hosta SFTP — wysyłka wstrzymana</span>
                                </div>
                                <div className="font-mono text-[11px]">
                                  Nowy odcisk: {target.pendingHostKeyFingerprint}
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() => setPendingAction({ kind: 'approveHostKey', target })}
                                className="px-2.5 py-1 rounded bg-amber-700 hover:bg-amber-800 text-white text-xs font-semibold shrink-0"
                              >
                                Zatwierdź nowy klucz hosta
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {target.status.lastError && !testResult && (
                        <div role="alert" className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-[11px]">
                          Ostatni błąd: {target.status.lastError}
                        </div>
                      )}

                      {testResult && (
                        <div
                          role={testResult.ok ? 'status' : 'alert'}
                          className={`p-2.5 rounded-lg border text-xs flex flex-wrap items-center justify-between gap-2 ${
                            testResult.ok
                              ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
                              : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-900 dark:text-rose-200'
                          }`}
                        >
                          <div className="flex items-start gap-2">
                            {testResult.ok ? (
                              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
                            ) : (
                              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-700 dark:text-rose-400" aria-hidden="true" />
                            )}
                            <span>{testResult.ok ? testResult.message : testResult.error}</span>
                          </div>
                          <span className="font-mono tabular-nums text-[11px] font-semibold">
                            Czas: {testResult.durationMs} ms
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* SEKCJA 4: HISTORIA */}
          <section aria-labelledby="backup-sec-history" className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/30 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h5 id="backup-sec-history" className="text-sm font-bold text-slate-900 dark:text-white">
                Historia
              </h5>
              <span className="font-mono tabular-nums text-[11px] text-slate-600 dark:text-slate-300">
                Lokalnych migawek: {backups.length}
              </span>
            </div>

            {lastRunReport && (
              <div className="p-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 space-y-2">
                <div className="text-xs font-bold text-slate-900 dark:text-white">
                  Wynik ostatniego uruchomienia ({lastRunReport.snapshot.filename} — {formatBytes(lastRunReport.snapshot.sizeBytes)})
                </div>
                {lastRunReport.targets.length === 0 ? (
                  <p className="text-[11px] text-slate-600 dark:text-slate-400">
                    Zapisano lokalną migawkę na serwerze (brak aktywnych celów zdalnych).
                  </p>
                ) : (
                  <ul className="space-y-1 text-[11px]">
                    {lastRunReport.targets.map((tr) => (
                      <li
                        key={tr.targetId}
                        className={`flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded border ${
                          tr.ok
                            ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
                            : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-900 dark:text-rose-200'
                        }`}
                      >
                        <span className="font-semibold">
                          {tr.name} ({TARGET_TYPE_LABELS[tr.type]}): {tr.ok ? 'Wysłano pomyślnie' : tr.error}
                        </span>
                        {typeof tr.durationMs === 'number' && (
                          <span className="font-mono tabular-nums">{tr.durationMs} ms</span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <ScrollRegion
              label="Lista lokalnych migawek kopii zapasowych"
              className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-x-auto bg-white dark:bg-slate-900"
            >
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] uppercase tracking-wider border-b border-slate-200 dark:border-slate-700">
                  <tr>
                    <th scope="col" className="py-2.5 px-3">Data utworzenia</th>
                    <th scope="col" className="py-2.5 px-3">Nazwa pliku</th>
                    <th scope="col" className="py-2.5 px-3">Szyfrowanie</th>
                    <th scope="col" className="py-2.5 px-3 text-right">Rozmiar</th>
                    <th scope="col" className="py-2.5 px-3 text-right">Pobieranie</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {backups.length > 0 ? (
                    backups.map((b) => (
                      <tr key={b.filename} className="hover:bg-slate-50 dark:hover:bg-slate-800/60">
                        <td className="py-2.5 px-3 font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {formatTimestampPl(b.createdAt, appTimezone)}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-sky-700 dark:text-sky-400 break-all">
                          {b.filename}
                        </td>
                        <td className="py-2.5 px-3">
                          {b.encrypted ? (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                              <Lock className="w-3 h-3" aria-hidden="true" />
                              <span>AES-256</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                              <span>gzip</span>
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-200">
                          {formatBytes(b.sizeBytes)}
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          <a
                            href={`/api/admin/backups/${encodeURIComponent(b.filename)}/download`}
                            download={b.filename}
                            aria-label={`Pobierz plik ${b.filename}`}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-[11px] font-semibold border border-slate-300 dark:border-slate-700 transition-colors"
                          >
                            <Download className="w-3 h-3" aria-hidden="true" />
                            <span>Pobierz</span>
                          </a>
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-slate-600 dark:text-slate-300">
                        Brak lokalnych migawek w katalogu kopii serwera. Kliknij „Wyślij teraz”, aby utworzyć pierwszą migawkę.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </ScrollRegion>
          </section>

          {/* SEKCJA 5: JAK ODTWORZYĆ KOPIĘ */}
          <section aria-labelledby="backup-sec-restore" className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/30 space-y-3">
            <h5 id="backup-sec-restore" className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Terminal className="w-4 h-4 text-sky-700 dark:text-sky-400" aria-hidden="true" />
              <span>Jak odtworzyć kopię</span>
            </h5>
            <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
              Kopie tworzone w tym module są archiwami stanu serwera (<code className="font-mono">app_state.json</code>). Odtworzenie wykonuje się po stronie hosta Docker. Wymagany pakiet na hoście: <code className="font-mono">jq</code> (<code className="font-mono">sudo apt install jq</code>).
            </p>

            <div className="space-y-2.5 text-[11px]">
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">
                    1a. Rozpakowanie kopii zaszyfrowanej (.json.gz.enc):
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopyCommand(decryptCmd, 'decrypt')}
                    className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline font-semibold"
                  >
                    {copiedHelpKey === 'decrypt' ? <Check className="w-3 h-3" aria-hidden="true" /> : <Copy className="w-3 h-3" aria-hidden="true" />}
                    <span>{copiedHelpKey === 'decrypt' ? 'Skopiowano' : 'Kopiuj'}</span>
                  </button>
                </div>
                <ScrollRegion label="Polecenie rozpakowania zaszyfrowanej kopii" className="p-2.5 rounded-lg bg-slate-900 overflow-x-auto">
                  <pre className="text-emerald-300 font-mono whitespace-pre">{decryptCmd}</pre>
                </ScrollRegion>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">
                    1b. Rozpakowanie kopii bez szyfrowania (.json.gz):
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopyCommand(plainDecompressCmd, 'plain')}
                    className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline font-semibold"
                  >
                    {copiedHelpKey === 'plain' ? <Check className="w-3 h-3" aria-hidden="true" /> : <Copy className="w-3 h-3" aria-hidden="true" />}
                    <span>{copiedHelpKey === 'plain' ? 'Skopiowano' : 'Kopiuj'}</span>
                  </button>
                </div>
                <ScrollRegion label="Polecenie rozpakowania niezaszyfrowanej kopii" className="p-2.5 rounded-lg bg-slate-900 overflow-x-auto">
                  <pre className="text-emerald-300 font-mono whitespace-pre">{plainDecompressCmd}</pre>
                </ScrollRegion>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">
                    2. Weryfikacja JSON i wgranie do kontenera Docker (z zachowaniem <code className="font-mono">APP_SECRET</code> w <code className="font-mono">.env</code>):
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopyCommand(restoreApplyCmd, 'apply')}
                    className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline font-semibold"
                  >
                    {copiedHelpKey === 'apply' ? <Check className="w-3 h-3" aria-hidden="true" /> : <Copy className="w-3 h-3" aria-hidden="true" />}
                    <span>{copiedHelpKey === 'apply' ? 'Skopiowano' : 'Kopiuj'}</span>
                  </button>
                </div>
                <ScrollRegion label="Polecenie weryfikacji i wgrania pliku app_state.json" className="p-2.5 rounded-lg bg-slate-900 overflow-x-auto">
                  <pre className="text-emerald-300 font-mono whitespace-pre">{restoreApplyCmd}</pre>
                </ScrollRegion>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">
                    3. Okresowy test odtwarzania w izolowanym kontenerze (zalecane raz w miesiącu, wymaga <code className="font-mono">jq</code>):
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopyCommand(restoreTestCmd, 'test')}
                    className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline font-semibold"
                  >
                    {copiedHelpKey === 'test' ? <Check className="w-3 h-3" aria-hidden="true" /> : <Copy className="w-3 h-3" aria-hidden="true" />}
                    <span>{copiedHelpKey === 'test' ? 'Skopiowano' : 'Kopiuj'}</span>
                  </button>
                </div>
                <ScrollRegion label="Polecenie okresowego testu odtwarzania" className="p-2.5 rounded-lg bg-slate-900 overflow-x-auto">
                  <pre className="text-emerald-300 font-mono whitespace-pre">{restoreTestCmd}</pre>
                </ScrollRegion>
              </div>

              <div className="space-y-1.5 pt-1" data-testid="backup-restore-step-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">
                    4. Test zaszyfrowanej kopii z harmonogramu aplikacji (fraza z Ustawień)
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopyCommand(encryptedAppRestoreTestCmd, 'testEncryptedApp')}
                    aria-label="Kopiuj polecenie testu zaszyfrowanej kopii z harmonogramu aplikacji"
                    className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-400 hover:underline font-semibold shrink-0"
                  >
                    {copiedHelpKey === 'testEncryptedApp' ? <Check className="w-3 h-3" aria-hidden="true" /> : <Copy className="w-3 h-3" aria-hidden="true" />}
                    <span>{copiedHelpKey === 'testEncryptedApp' ? 'Skopiowano' : 'Kopiuj'}</span>
                  </button>
                </div>
                <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
                  Kopie tworzone przez harmonogram aplikacji są zapisywane w kontenerze w <code className="font-mono">/app/data/backups</code> i różnią się od kopii tworzonych przez <code className="font-mono">backup.sh</code> na hoście (<code className="font-mono">/opt/zarzadzanie-projektami/backups</code>). Wklej poniższy blok jako <code className="font-mono">root</code>; fraza nie jest pobierana z serwera ani zapisywana na dysku po zakończeniu testu:
                </p>
                <ScrollRegion label="Polecenie testu zaszyfrowanej kopii z harmonogramu aplikacji" className="p-2.5 rounded-lg bg-slate-900 overflow-x-auto">
                  <pre className="text-emerald-300 font-mono whitespace-pre">{encryptedAppRestoreTestCmd}</pre>
                </ScrollRegion>
              </div>
            </div>
          </section>
        </>
      )}

      {/* Modal Dodaj/Edytuj Cel */}
      <BackupTargetModal
        isOpen={targetModalState.isOpen}
        mode={targetModalState.mode}
        initialTarget={targetModalState.target}
        allTargets={config?.targets || []}
        onClose={() => setTargetModalState({ isOpen: false, mode: 'create', target: null })}
        onSaved={(updatedCfg, message) => {
          applyConfigToForm(updatedCfg);
          setTargetModalState({ isOpen: false, mode: 'create', target: null });
          setLiveStatusMessage({ type: 'success', text: message });
          onRefreshBackupStatus?.();
        }}
      />

      {/* Modal potwierdzenia hasłem dla Testuj / Wyślij teraz / Usuń / Zatwierdź klucz */}
      <BackupActionConfirmDialog
        action={pendingAction}
        allTargets={config?.targets || []}
        onClose={() => setPendingAction(null)}
        onRunCompleted={(report) => {
          setPendingAction(null);
          setLastRunReport(report);
          const msg = report.targets.length === 0
            ? `Utworzono migawkę ${report.snapshot.filename} (${formatBytes(report.snapshot.sizeBytes)}).`
            : report.allSucceeded
            ? `Utworzono migawkę ${report.snapshot.filename} i wysłano pomyślnie na wszystkie aktywne cele (${report.targets.length}).`
            : `Utworzono migawkę ${report.snapshot.filename}, ale część celów zgłosiła błędy wysyłki.`;
          setLiveStatusMessage({
            type: report.targets.length > 0 && !report.allSucceeded ? 'error' : 'success',
            text: msg,
          });
          void fetchAll();
          onRefreshBackupStatus?.();
        }}
        onTestCompleted={(result, targetName) => {
          setPendingAction(null);
          setTestResultsById((prev) => ({ ...prev, [result.targetId]: result }));
          setLiveStatusMessage({
            type: result.ok ? 'success' : 'error',
            text: result.ok
              ? `Test celu „${targetName}” zakończony sukcesem (${result.durationMs} ms).`
              : `Test celu „${targetName}” nie powiódł się (${result.durationMs} ms): ${result.error || 'błąd połączenia'}.`,
          });
          void fetchAll();
        }}
        onTargetsUpdated={(updatedCfg, message) => {
          setPendingAction(null);
          if (updatedCfg) {
            applyConfigToForm(updatedCfg);
          } else {
            void fetchAll();
          }
          setLiveStatusMessage({ type: 'success', text: message });
          onRefreshBackupStatus?.();
        }}
      />
    </div>
  );
};

export default BackupTab;
