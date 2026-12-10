import React, { useEffect, useRef, useState } from 'react';
import {
  X,
  Save,
  Folder,
  Server,
  KeyRound,
  HardDrive,
  Trash2,
  ShieldAlert,
} from 'lucide-react';
import {
  BackupConfigResponse,
  BackupTargetType,
  PublicBackupTarget,
  SmbProtocol,
  TARGET_TYPE_LABELS,
} from '../../utils/backupHelpers';
import { parseApiErrorResponse, useFormSubmit } from '../../hooks/useFormSubmit';
import { useFocusTrap } from '../../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../../hooks/useDismissOnOutsideClick';
import { DiscardChangesModal } from '../DiscardChangesModal';
import { FormError } from '../FormError';
import { ScrollRegion } from '../ScrollRegion';

export interface BackupTargetModalProps {
  isOpen: boolean;
  mode: 'create' | 'edit';
  initialTarget: PublicBackupTarget | null;
  allTargets: PublicBackupTarget[];
  onClose: () => void;
  onSaved: (config: BackupConfigResponse, message: string) => void;
}

function defaultPortForType(t: BackupTargetType): string {
  if (t === 'sftp') return '22';
  if (t === 'ftp' || t === 'ftps') return '21';
  return '';
}

function serializeExistingTargetForConfig(t: PublicBackupTarget): Record<string, unknown> {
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

export const BackupTargetModal: React.FC<BackupTargetModalProps> = ({
  isOpen,
  mode,
  initialTarget,
  allTargets,
  onClose,
  onSaved,
}) => {
  const modalRef = useRef<HTMLDivElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const formSubmit = useFormSubmit();
  const errorId = 'backup-target-form-error';

  const [name, setName] = useState('');
  const [type, setType] = useState<BackupTargetType>('directory');
  const [enabled, setEnabled] = useState(true);
  const [retention, setRetention] = useState('14');

  // directory
  const [directoryPath, setDirectoryPath] = useState('');

  // ftp / ftps / sftp / smb
  const [host, setHost] = useState('');
  const [port, setPort] = useState('21');
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);

  // ftp / ftps / sftp
  const [remotePath, setRemotePath] = useState('/');
  const [passive, setPassive] = useState(true);
  const [allowSelfSigned, setAllowSelfSigned] = useState(false);

  // sftp
  const [privateKey, setPrivateKey] = useState('');
  const [clearPrivateKey, setClearPrivateKey] = useState(false);
  const [privateKeyPassphrase, setPrivateKeyPassphrase] = useState('');
  const [clearPrivateKeyPassphrase, setClearPrivateKeyPassphrase] = useState(false);

  // smb
  const [share, setShare] = useState('');
  const [subdirectory, setSubdirectory] = useState('');
  const [domain, setDomain] = useState('');
  const [smbProtocol, setSmbProtocol] = useState<SmbProtocol>('SMB3');

  // potwierdzenie hasłem administratora
  const [currentPassword, setCurrentPassword] = useState('');
  const [baselineSnapshot, setBaselineSnapshot] = useState('');

  useEffect(() => {
    if (!isOpen) return;
    formSubmit.clearError();
    setCurrentPassword('');
    setPassword('');
    setClearPassword(false);
    setPrivateKey('');
    setClearPrivateKey(false);
    setPrivateKeyPassphrase('');
    setClearPrivateKeyPassphrase(false);

    if (mode === 'edit' && initialTarget) {
      setName(initialTarget.name);
      setType(initialTarget.type);
      setEnabled(initialTarget.enabled);
      setRetention(String(initialTarget.retention));
      setDirectoryPath(initialTarget.directoryPath || '');
      setHost(initialTarget.host || '');
      setPort(String(initialTarget.port ?? (initialTarget.type === 'sftp' ? 22 : 21)));
      setUser(initialTarget.user || '');
      setRemotePath(initialTarget.remotePath || '/');
      setPassive(initialTarget.passive !== false);
      setAllowSelfSigned(Boolean(initialTarget.allowSelfSigned));
      setShare(initialTarget.share || '');
      setSubdirectory(initialTarget.subdirectory || '');
      setDomain(initialTarget.domain || '');
      setSmbProtocol(initialTarget.smbProtocol || 'SMB3');

      setBaselineSnapshot(
        JSON.stringify({
          name: initialTarget.name,
          type: initialTarget.type,
          enabled: initialTarget.enabled,
          retention: String(initialTarget.retention),
          directoryPath: initialTarget.directoryPath || '',
          host: initialTarget.host || '',
          port: String(initialTarget.port ?? (initialTarget.type === 'sftp' ? 22 : 21)),
          user: initialTarget.user || '',
          remotePath: initialTarget.remotePath || '/',
          passive: initialTarget.passive !== false,
          allowSelfSigned: Boolean(initialTarget.allowSelfSigned),
          share: initialTarget.share || '',
          subdirectory: initialTarget.subdirectory || '',
          domain: initialTarget.domain || '',
          smbProtocol: initialTarget.smbProtocol || 'SMB3',
        })
      );
    } else {
      setName('');
      setType('directory');
      setEnabled(true);
      setRetention('14');
      setDirectoryPath('');
      setHost('');
      setPort('21');
      setUser('');
      setRemotePath('/');
      setPassive(true);
      setAllowSelfSigned(false);
      setShare('');
      setSubdirectory('');
      setDomain('');
      setSmbProtocol('SMB3');

      setBaselineSnapshot(
        JSON.stringify({
          name: '',
          type: 'directory',
          enabled: true,
          retention: '14',
          directoryPath: '',
          host: '',
          port: '21',
          user: '',
          remotePath: '/',
          passive: true,
          allowSelfSigned: false,
          share: '',
          subdirectory: '',
          domain: '',
          smbProtocol: 'SMB3',
        })
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, mode, initialTarget]);

  const currentSnapshot = JSON.stringify({
    name,
    type,
    enabled,
    retention,
    directoryPath,
    host,
    port,
    user,
    remotePath,
    passive,
    allowSelfSigned,
    share,
    subdirectory,
    domain,
    smbProtocol,
  });

  const isDirty = Boolean(
    isOpen &&
      baselineSnapshot !== '' &&
      (currentSnapshot !== baselineSnapshot ||
        password.length > 0 ||
        clearPassword ||
        privateKey.length > 0 ||
        clearPrivateKey ||
        privateKeyPassphrase.length > 0 ||
        clearPrivateKeyPassphrase ||
        currentPassword.length > 0)
  );

  const {
    backdropProps,
    flashClassName,
    requestClose,
    isDiscardModalOpen,
    confirmDiscard,
    cancelDiscard,
  } = useDismissOnOutsideClick({
    isOpen,
    mode: 'conditional',
    panelRef: modalRef,
    onDismiss: onClose,
    disabled: formSubmit.isSubmitting,
    isDirty,
    cancelButtonRef,
  });

  useFocusTrap({
    isOpen,
    onClose: requestClose,
    containerRef: modalRef,
    disableEscape: formSubmit.isSubmitting,
  });

  if (!isOpen) return null;

  const handleTypeChange = (nextType: BackupTargetType) => {
    setType(nextType);
    const defaultPort = defaultPortForType(nextType);
    if (defaultPort) {
      setPort(defaultPort);
    }
    setPassword('');
    setClearPassword(false);
    setPrivateKey('');
    setClearPrivateKey(false);
    setPrivateKeyPassphrase('');
    setClearPrivateKeyPassphrase(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    formSubmit.clearError();

    const trimmedName = name.trim();
    if (!trimmedName) {
      formSubmit.setValidationError('Podaj nazwę celu kopii zapasowej.', 'target.name');
      return;
    }

    const parsedRetention = Number(retention.trim());
    if (!Number.isInteger(parsedRetention) || parsedRetention < 1 || parsedRetention > 365) {
      formSubmit.setValidationError('Retencja zdalna musi być liczbą całkowitą od 1 do 365.', 'target.retention');
      return;
    }

    if (!currentPassword) {
      formSubmit.setValidationError(
        'Podaj aktualne hasło administratora, aby zapisać cel.',
        'currentPassword'
      );
      return;
    }

    const targetPayload: Record<string, unknown> = {
      ...(mode === 'edit' && initialTarget ? { id: initialTarget.id } : {}),
      name: trimmedName,
      type,
      enabled,
      retention: parsedRetention,
    };

    if (type === 'directory') {
      if (!directoryPath.trim()) {
        formSubmit.setValidationError('Podaj bezwzględną ścieżkę katalogu na serwerze.', 'target.directoryPath');
        return;
      }
      targetPayload.directoryPath = directoryPath.trim();
    } else if (type === 'ftp' || type === 'ftps') {
      if (!host.trim()) {
        formSubmit.setValidationError('Podaj adres serwera (host).', 'target.host');
        return;
      }
      const parsedPort = Number(port.trim());
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        formSubmit.setValidationError('Port musi być liczbą całkowitą od 1 do 65535.', 'target.port');
        return;
      }
      if (!user.trim()) {
        formSubmit.setValidationError('Podaj nazwę użytkownika.', 'target.user');
        return;
      }
      targetPayload.host = host.trim();
      targetPayload.port = parsedPort;
      targetPayload.user = user.trim();
      targetPayload.remotePath = remotePath.trim() || '/';
      targetPayload.passive = passive;
      targetPayload.allowSelfSigned = type === 'ftps' ? allowSelfSigned : false;
      if (clearPassword) targetPayload.clearPassword = true;
      else if (password.length > 0) targetPayload.password = password;
    } else if (type === 'sftp') {
      if (!host.trim()) {
        formSubmit.setValidationError('Podaj adres serwera (host).', 'target.host');
        return;
      }
      const parsedPort = Number(port.trim());
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        formSubmit.setValidationError('Port musi być liczbą całkowitą od 1 do 65535.', 'target.port');
        return;
      }
      if (!user.trim()) {
        formSubmit.setValidationError('Podaj nazwę użytkownika.', 'target.user');
        return;
      }
      const willHavePass =
        (!clearPassword && password.length > 0) ||
        (mode === 'edit' && Boolean(initialTarget?.passwordSet) && !clearPassword);
      const willHaveKey =
        (!clearPrivateKey && privateKey.trim().length > 0) ||
        (mode === 'edit' && Boolean(initialTarget?.privateKeySet) && !clearPrivateKey);

      if (!willHavePass && !willHaveKey) {
        formSubmit.setValidationError(
          'Cel SFTP wymaga podania hasła lub klucza prywatnego SSH.',
          'target.password'
        );
        return;
      }

      targetPayload.host = host.trim();
      targetPayload.port = parsedPort;
      targetPayload.user = user.trim();
      targetPayload.remotePath = remotePath.trim() || '/';
      if (clearPassword) targetPayload.clearPassword = true;
      else if (password.length > 0) targetPayload.password = password;
      if (clearPrivateKey) targetPayload.clearPrivateKey = true;
      else if (privateKey.trim().length > 0) targetPayload.privateKey = privateKey.trim();
      if (clearPrivateKeyPassphrase) targetPayload.clearPrivateKeyPassphrase = true;
      else if (privateKeyPassphrase.length > 0) targetPayload.privateKeyPassphrase = privateKeyPassphrase;
    } else if (type === 'smb') {
      if (!host.trim()) {
        formSubmit.setValidationError('Podaj adres serwera SMB (host).', 'target.host');
        return;
      }
      if (!share.trim()) {
        formSubmit.setValidationError('Podaj nazwę udziału SMB.', 'target.share');
        return;
      }
      if (!user.trim()) {
        formSubmit.setValidationError('Podaj nazwę użytkownika SMB.', 'target.user');
        return;
      }
      const willHavePass =
        (!clearPassword && password.length > 0) ||
        (mode === 'edit' && Boolean(initialTarget?.passwordSet) && !clearPassword);
      if (!willHavePass) {
        formSubmit.setValidationError('Cel SMB wymaga podania hasła użytkownika.', 'target.password');
        return;
      }

      targetPayload.host = host.trim();
      targetPayload.share = share.trim();
      targetPayload.subdirectory = subdirectory.trim();
      targetPayload.user = user.trim();
      targetPayload.domain = domain.trim();
      targetPayload.smbProtocol = smbProtocol;
      if (clearPassword) targetPayload.clearPassword = true;
      else if (password.length > 0) targetPayload.password = password;
    }

    const nextTargets =
      mode === 'edit' && initialTarget
        ? allTargets.map((t) =>
            t.id === initialTarget.id ? targetPayload : serializeExistingTargetForConfig(t)
          )
        : [...allTargets.map(serializeExistingTargetForConfig), targetPayload];

    await formSubmit.submit(
      async () => {
        const res = await fetch('/api/admin/backups/config', {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            currentPassword,
            targets: nextTargets,
          }),
        });
        if (!res.ok) {
          const parsed = await parseApiErrorResponse(
            res,
            'Nie udało się zapisać celu kopii zapasowej.'
          );
          return { ok: false, status: res.status, ...parsed };
        }
        const json = await res.json();
        onSaved(
          json.config as BackupConfigResponse,
          mode === 'edit'
            ? `Zaktualizowano cel „${trimmedName}”.`
            : `Dodano nowy cel kopii zapasowej „${trimmedName}”.`
        );
        return { ok: true };
      },
      { fallbackError: 'Nie udało się zapisać celu kopii zapasowej.' }
    );
  };

  const hasSavedPassword = mode === 'edit' && initialTarget?.type === type && initialTarget?.passwordSet;
  const hasSavedPrivateKey = mode === 'edit' && initialTarget?.type === 'sftp' && initialTarget?.privateKeySet;
  const hasSavedKeyPassphrase =
    mode === 'edit' && initialTarget?.type === 'sftp' && initialTarget?.privateKeyPassphraseSet;

  return (
    <div
      {...backdropProps}
      className="fixed inset-0 z-60 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4"
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="backup-target-modal-title"
        className={`bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden ${flashClassName}`}
      >
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/80 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-lg bg-sky-100 dark:bg-sky-950/70 text-sky-700 dark:text-sky-400 border border-sky-200 dark:border-sky-800">
              {type === 'directory' ? (
                <Folder className="w-4 h-4" aria-hidden="true" />
              ) : type === 'sftp' ? (
                <KeyRound className="w-4 h-4" aria-hidden="true" />
              ) : type === 'smb' ? (
                <HardDrive className="w-4 h-4" aria-hidden="true" />
              ) : (
                <Server className="w-4 h-4" aria-hidden="true" />
              )}
            </div>
            <div>
              <h3 id="backup-target-modal-title" className="text-sm font-bold text-slate-900 dark:text-white">
                {mode === 'edit' ? 'Edytuj cel kopii zapasowej' : 'Dodaj cel kopii zapasowej'}
              </h3>
              <p className="text-[11px] text-slate-600 dark:text-slate-400">
                Połączenia i retencja realizowane są bezpośrednio przez serwer aplikacji.
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={formSubmit.isSubmitting}
            onClick={requestClose}
            aria-label="Zamknij okno konfiguracji celu"
            className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors disabled:opacity-50"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0">
          <ScrollRegion
            label="Parametry celu kopii zapasowej"
            className="p-6 overflow-y-auto space-y-4 flex-1"
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor="target-name-input" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Nazwa celu
                </label>
                <input
                  id="target-name-input"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={80}
                  placeholder="np. NAS Pracownia lub SFTP Biuro"
                  {...formSubmit.getFieldA11yProps('target.name', errorId)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs"
                />
              </div>

              <div>
                <label htmlFor="target-type-select" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Rodzaj celu
                </label>
                <select
                  id="target-type-select"
                  value={type}
                  onChange={(e) => handleTypeChange(e.target.value as BackupTargetType)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs"
                >
                  <option value="directory">{TARGET_TYPE_LABELS.directory} (ścieżka w kontenerze/montowaniu)</option>
                  <option value="ftp">{TARGET_TYPE_LABELS.ftp}</option>
                  <option value="ftps">{TARGET_TYPE_LABELS.ftps} (FTP przez TLS)</option>
                  <option value="sftp">{TARGET_TYPE_LABELS.sftp} (SSH)</option>
                  <option value="smb">{TARGET_TYPE_LABELS.smb} (udział sieciowy Windows/NAS)</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-center">
              <div>
                <label htmlFor="target-retention-input" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Retencja zdalna (maks. liczba kopii)
                </label>
                <input
                  id="target-retention-input"
                  type="number"
                  min={1}
                  max={365}
                  value={retention}
                  onChange={(e) => setRetention(e.target.value)}
                  {...formSubmit.getFieldA11yProps('target.retention', errorId)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono tabular-nums"
                />
              </div>

              <div className="pt-4">
                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <input
                    id="target-enabled-checkbox"
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => setEnabled(e.target.checked)}
                    className="rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                  />
                  <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Cel aktywny (wysyłaj kopie automatyczne i ręczne)
                  </span>
                </label>
              </div>
            </div>

            {/* DIRECTORY */}
            {type === 'directory' && (
              <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/30 space-y-2">
                <label htmlFor="target-directory-path" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Ścieżka katalogu docelowego na serwerze (POSIX)
                </label>
                <input
                  id="target-directory-path"
                  type="text"
                  value={directoryPath}
                  onChange={(e) => setDirectoryPath(e.target.value)}
                  placeholder="/mnt/nas/zarzadzanie-kopie"
                  {...formSubmit.getFieldA11yProps('target.directoryPath', errorId)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono"
                />
                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  Podaj bezwzględną ścieżkę dostępną z poziomu procesu serwera (np. zamontowany udział NAS w kontenerze Docker).
                </p>
              </div>
            )}

            {/* FTP / FTPS */}
            {(type === 'ftp' || type === 'ftps') && (
              <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/30 space-y-3">
                {type === 'ftp' && (
                  <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-[11px] flex items-start gap-2">
                    <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-700 dark:text-amber-400" aria-hidden="true" />
                    <span>Protokół FTP przesyła hasło bez szyfrowania transportu. Jeśli serwer na to pozwala, wybierz FTPS lub SFTP.</span>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2">
                    <label htmlFor="target-host-input" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Host serwera
                    </label>
                    <input
                      id="target-host-input"
                      type="text"
                      value={host}
                      onChange={(e) => setHost(e.target.value)}
                      placeholder="np. ftp.twojadomena.pl"
                      {...formSubmit.getFieldA11yProps('target.host', errorId)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label htmlFor="target-port-input" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Port
                    </label>
                    <input
                      id="target-port-input"
                      type="number"
                      min={1}
                      max={65535}
                      value={port}
                      onChange={(e) => setPort(e.target.value)}
                      {...formSubmit.getFieldA11yProps('target.port', errorId)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono tabular-nums"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="target-user-input" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Użytkownik
                    </label>
                    <input
                      id="target-user-input"
                      type="text"
                      value={user}
                      onChange={(e) => setUser(e.target.value)}
                      autoComplete="off"
                      {...formSubmit.getFieldA11yProps('target.user', errorId)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label htmlFor="target-remote-path-input" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Ścieżka zdalna
                    </label>
                    <input
                      id="target-remote-path-input"
                      type="text"
                      value={remotePath}
                      onChange={(e) => setRemotePath(e.target.value)}
                      placeholder="/kopie"
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono"
                    />
                  </div>
                </div>

                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                    <label htmlFor="target-password-input" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Hasło
                    </label>
                    <div className="flex items-center gap-2">
                      {hasSavedPassword && !clearPassword && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                          Hasło: zapisane
                        </span>
                      )}
                      {clearPassword && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-rose-100 dark:bg-rose-950 text-rose-800 dark:text-rose-300 border border-rose-200 dark:border-rose-800">
                          Zostanie usunięte po zapisaniu
                        </span>
                      )}
                      {hasSavedPassword && (
                        <button
                          type="button"
                          onClick={() => {
                            setClearPassword((v) => !v);
                            setPassword('');
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800 hover:bg-rose-50 dark:hover:bg-rose-950/60"
                        >
                          <Trash2 className="w-3 h-3" aria-hidden="true" />
                          <span>{clearPassword ? 'Cofnij usunięcie' : 'Usuń hasło'}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <input
                    id="target-password-input"
                    type="password"
                    value={password}
                    disabled={clearPassword}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="new-password"
                    placeholder={hasSavedPassword ? 'Pozostaw puste, aby zachować zapisane hasło' : 'Wpisz hasło FTP'}
                    {...formSubmit.getFieldA11yProps('target.password', errorId)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs disabled:opacity-60"
                  />
                </div>

                <div className="flex flex-col gap-2 pt-1">
                  <label className="flex items-center gap-2 cursor-pointer select-none">
                    <input
                      id="target-passive-checkbox"
                      type="checkbox"
                      checked={passive}
                      onChange={(e) => setPassive(e.target.checked)}
                      className="rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                    />
                    <span className="text-xs text-slate-700 dark:text-slate-300">
                      Tryb pasywny (PASV — zalecany za NAT/firewallem)
                    </span>
                  </label>

                  {type === 'ftps' && (
                    <label className="flex items-center gap-2 cursor-pointer select-none">
                      <input
                        id="target-self-signed-checkbox"
                        type="checkbox"
                        checked={allowSelfSigned}
                        onChange={(e) => setAllowSelfSigned(e.target.checked)}
                        className="rounded border-slate-300 dark:border-slate-700 text-sky-700 focus:ring-sky-600"
                      />
                      <span className="text-xs text-slate-700 dark:text-slate-300">
                        Zezwalaj na samopodpisane certyfikaty TLS
                      </span>
                    </label>
                  )}
                </div>
              </div>
            )}

            {/* SFTP */}
            {type === 'sftp' && (
              <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/30 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2">
                    <label htmlFor="target-sftp-host" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Host serwera SFTP
                    </label>
                    <input
                      id="target-sftp-host"
                      type="text"
                      value={host}
                      onChange={(e) => setHost(e.target.value)}
                      placeholder="np. backup.twojafirma.pl"
                      {...formSubmit.getFieldA11yProps('target.host', errorId)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label htmlFor="target-sftp-port" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Port
                    </label>
                    <input
                      id="target-sftp-port"
                      type="number"
                      min={1}
                      max={65535}
                      value={port}
                      onChange={(e) => setPort(e.target.value)}
                      {...formSubmit.getFieldA11yProps('target.port', errorId)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono tabular-nums"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="target-sftp-user" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Użytkownik SSH
                    </label>
                    <input
                      id="target-sftp-user"
                      type="text"
                      value={user}
                      onChange={(e) => setUser(e.target.value)}
                      autoComplete="off"
                      {...formSubmit.getFieldA11yProps('target.user', errorId)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label htmlFor="target-sftp-remote-path" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Ścieżka zdalna
                    </label>
                    <input
                      id="target-sftp-remote-path"
                      type="text"
                      value={remotePath}
                      onChange={(e) => setRemotePath(e.target.value)}
                      placeholder="/backups/projekty"
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono"
                    />
                  </div>
                </div>

                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                    <label htmlFor="target-sftp-password" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Hasło SFTP (opcjonalne, jeśli używasz klucza SSH)
                    </label>
                    <div className="flex items-center gap-2">
                      {hasSavedPassword && !clearPassword && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                          Hasło: zapisane
                        </span>
                      )}
                      {hasSavedPassword && (
                        <button
                          type="button"
                          onClick={() => {
                            setClearPassword((v) => !v);
                            setPassword('');
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800"
                        >
                          <Trash2 className="w-3 h-3" aria-hidden="true" />
                          <span>{clearPassword ? 'Cofnij usunięcie' : 'Usuń hasło'}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <input
                    id="target-sftp-password"
                    type="password"
                    value={password}
                    disabled={clearPassword}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="new-password"
                    placeholder={hasSavedPassword ? 'Pozostaw puste, aby zachować zapisane hasło' : 'Wpisz hasło SFTP'}
                    {...formSubmit.getFieldA11yProps('target.password', errorId)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs disabled:opacity-60"
                  />
                </div>

                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                    <label htmlFor="target-sftp-key" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Klucz prywatny SSH (opcjonalny, jeśli używasz hasła)
                    </label>
                    <div className="flex items-center gap-2">
                      {hasSavedPrivateKey && !clearPrivateKey && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                          Klucz: zapisany
                        </span>
                      )}
                      {hasSavedPrivateKey && (
                        <button
                          type="button"
                          onClick={() => {
                            setClearPrivateKey((v) => !v);
                            setPrivateKey('');
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800"
                        >
                          <Trash2 className="w-3 h-3" aria-hidden="true" />
                          <span>{clearPrivateKey ? 'Cofnij usunięcie' : 'Usuń klucz'}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <textarea
                    id="target-sftp-key"
                    rows={3}
                    value={privateKey}
                    disabled={clearPrivateKey}
                    onChange={(e) => setPrivateKey(e.target.value)}
                    placeholder={
                      hasSavedPrivateKey
                        ? 'Pozostaw puste, aby zachować zapisany klucz SSH'
                        : '-----BEGIN OPENSSH PRIVATE KEY----- ...'
                    }
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-[11px] font-mono disabled:opacity-60"
                  />
                </div>

                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                    <label htmlFor="target-sftp-key-passphrase" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Hasło klucza prywatnego (jeśli klucz jest zaszyfrowany)
                    </label>
                    <div className="flex items-center gap-2">
                      {hasSavedKeyPassphrase && !clearPrivateKeyPassphrase && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                          Hasło klucza: zapisane
                        </span>
                      )}
                      {hasSavedKeyPassphrase && (
                        <button
                          type="button"
                          onClick={() => {
                            setClearPrivateKeyPassphrase((v) => !v);
                            setPrivateKeyPassphrase('');
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800"
                        >
                          <Trash2 className="w-3 h-3" aria-hidden="true" />
                          <span>{clearPrivateKeyPassphrase ? 'Cofnij usunięcie' : 'Usuń hasło klucza'}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <input
                    id="target-sftp-key-passphrase"
                    type="password"
                    value={privateKeyPassphrase}
                    disabled={clearPrivateKeyPassphrase}
                    onChange={(e) => setPrivateKeyPassphrase(e.target.value)}
                    autoComplete="new-password"
                    placeholder={
                      hasSavedKeyPassphrase
                        ? 'Pozostaw puste, aby zachować zapisane hasło klucza'
                        : 'Opcjonalne hasło klucza SSH'
                    }
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs disabled:opacity-60"
                  />
                </div>
              </div>
            )}

            {/* SMB */}
            {type === 'smb' && (
              <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/30 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="target-smb-host" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Host / IP serwera SMB (NAS)
                    </label>
                    <input
                      id="target-smb-host"
                      type="text"
                      value={host}
                      onChange={(e) => setHost(e.target.value)}
                      placeholder="np. 192.168.1.10 lub nas.local"
                      {...formSubmit.getFieldA11yProps('target.host', errorId)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label htmlFor="target-smb-share" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Nazwa udziału (Share)
                    </label>
                    <input
                      id="target-smb-share"
                      type="text"
                      value={share}
                      onChange={(e) => setShare(e.target.value)}
                      placeholder="np. Backups"
                      {...formSubmit.getFieldA11yProps('target.share', errorId)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="target-smb-subdir" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Podkatalog w udziale (opcjonalny)
                    </label>
                    <input
                      id="target-smb-subdir"
                      type="text"
                      value={subdirectory}
                      onChange={(e) => setSubdirectory(e.target.value)}
                      placeholder="np. zarzadzanie/kopie"
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label htmlFor="target-smb-protocol" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Wersja protokołu SMB
                    </label>
                    <select
                      id="target-smb-protocol"
                      value={smbProtocol}
                      onChange={(e) => setSmbProtocol(e.target.value as SmbProtocol)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono"
                    >
                      <option value="SMB3">SMB3 (zalecane)</option>
                      <option value="SMB2">SMB2</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="target-smb-user" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Użytkownik SMB
                    </label>
                    <input
                      id="target-smb-user"
                      type="text"
                      value={user}
                      onChange={(e) => setUser(e.target.value)}
                      autoComplete="off"
                      {...formSubmit.getFieldA11yProps('target.user', errorId)}
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label htmlFor="target-smb-domain" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Domena / WORKGROUP (opcjonalnie)
                    </label>
                    <input
                      id="target-smb-domain"
                      type="text"
                      value={domain}
                      onChange={(e) => setDomain(e.target.value)}
                      placeholder="WORKGROUP"
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs font-mono"
                    />
                  </div>
                </div>

                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                    <label htmlFor="target-smb-password" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Hasło SMB
                    </label>
                    {hasSavedPassword && (
                      <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                        Hasło: zapisane
                      </span>
                    )}
                  </div>
                  <input
                    id="target-smb-password"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="new-password"
                    placeholder={hasSavedPassword ? 'Pozostaw puste, aby zachować zapisane hasło' : 'Wpisz hasło udziału SMB'}
                    {...formSubmit.getFieldA11yProps('target.password', errorId)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs"
                  />
                </div>
              </div>
            )}

            {/* Potwierdzenie hasłem admina */}
            <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
              <label htmlFor="target-admin-current-password" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Aktualne hasło administratora (wymagane do zapisu)
              </label>
              <input
                id="target-admin-current-password"
                type="password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                autoComplete="current-password"
                placeholder="Wpisz aktualne hasło logowania"
                {...formSubmit.getFieldA11yProps('currentPassword', errorId)}
                className="w-full sm:max-w-sm px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white text-xs"
              />
            </div>

            <FormError
              id={errorId}
              error={formSubmit.submitError}
              alertRef={formSubmit.alertRef}
              onDismiss={formSubmit.clearError}
            />
          </ScrollRegion>

          <div className="px-6 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/80 flex items-center justify-end gap-2 shrink-0">
            <button
              ref={cancelButtonRef}
              type="button"
              disabled={formSubmit.isSubmitting}
              onClick={requestClose}
              className="px-4 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 text-xs font-semibold transition-colors disabled:opacity-50"
            >
              Anuluj
            </button>
            <button
              type="submit"
              disabled={formSubmit.isSubmitting}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 disabled:opacity-60 text-white text-xs font-semibold shadow-xs transition-colors"
            >
              <Save className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{formSubmit.isSubmitting ? 'Zapisywanie...' : 'Zapisz'}</span>
            </button>
          </div>
        </form>
      </div>
      <DiscardChangesModal
        isOpen={isDiscardModalOpen}
        onCancel={cancelDiscard}
        onConfirm={confirmDiscard}
      />
    </div>
  );
};
