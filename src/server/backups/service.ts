import fs from 'fs';
import { decryptSecret } from '../../utils/secretBox.js';
import { localDateString } from '../../utils/reminders.js';
import { ServerConfig } from '../config.js';
import { logger } from '../logger.js';
import { SettingsService } from '../settings.js';
import { StateStore } from '../state.js';
import { createDirectoryAdapter } from './adapters/directory.js';
import { createFtpAdapter } from './adapters/ftp.js';
import { createSftpAdapter } from './adapters/sftp.js';
import { createSmbAdapter } from './adapters/smb.js';
import { createSnapshot, listLocalBackups, resolveLocalBackupDownloadPath } from './snapshot.js';
import {
  AdapterExecutionContext,
  BACKUP_MAX_FILE_BYTES,
  BACKUP_OPERATION_TIMEOUT_MS,
  BACKUP_RETRY_INTERVAL_MS,
  BACKUP_RETRY_MAX_ATTEMPTS,
  BackupAdapter,
  BackupAdaptersOverride,
  BackupConfigResponse,
  BackupLocalRetentionConfig,
  BackupRunReport,
  BackupRunTargetResult,
  BackupScheduleConfig,
  BackupTargetType,
  DecryptedTargetConfig,
  HostKeyChangedError,
  LocalBackupFileEntry,
  PersistedBackupState,
  PublicBackupTarget,
  StoredBackupsSettings,
  StoredBackupTarget,
  TargetRuntimeStatus,
} from './types.js';
import {
  normalizeLocalRetentionConfig,
  normalizeScheduleConfig,
  toFriendlyBackupErrorPolish,
  validateAndBuildBackupsConfigUpdate,
} from './validation.js';

export interface BackupAuditContext {
  userId?: string;
  ip?: string;
  userAgent?: string;
}

export interface BackupTargetTestResponse {
  ok: boolean;
  targetId: string;
  durationMs: number;
  message?: string;
  error?: string;
  hostKeyChanged?: boolean;
  trustedHostKeyFingerprint?: string;
  pendingHostKeyFingerprint?: string;
}

export interface BackupTargetHealthSummary {
  id: string;
  name: string;
  type: BackupTargetType;
  enabled: boolean;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastStatus: TargetRuntimeStatus['lastStatus'];
  lastError: string | null;
  lastSizeBytes: number | null;
  consecutiveFailures: number;
}

export interface BackupService {
  getConfig: () => BackupConfigResponse;
  updateConfig: (
    input: unknown,
    audit?: BackupAuditContext
  ) => Promise<{ ok: true; config: BackupConfigResponse; changedFields: string[] } | { ok: false; errors: string[] }>;
  listBackups: () => Promise<{ backups: LocalBackupFileEntry[]; targets: PublicBackupTarget[] }>;
  resolveDownloadPath: (filename: string) => string | null;
  runBackupNow: (
    audit?: BackupAuditContext,
    options?: { isScheduled?: boolean; dateKey?: string; scheduleRetries?: boolean }
  ) => Promise<BackupRunReport>;
  testTarget: (targetId: string, audit?: BackupAuditContext) => Promise<BackupTargetTestResponse | null>;
  approveHostKey: (
    targetId: string,
    audit?: BackupAuditContext
  ) => Promise<{ ok: true; target: PublicBackupTarget } | { ok: false; status: number; error: string }>;
  tick: () => Promise<BackupRunReport | null>;
  getTargetHealthSummaries: () => BackupTargetHealthSummary[];
  stop: () => void;
}

const WEEKDAY_SHORT_TO_ISO: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

function getLocalClockParts(
  nowMs: number,
  timezone: string
): { dateStr: string; isoWeekday: number; hour: number; minute: number } {
  const dateStr = localDateString(nowMs, timezone);
  const d = new Date(nowMs);
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(d);
  } catch {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(d);
  }

  const wkStr = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
  const isoWeekday = WEEKDAY_SHORT_TO_ISO[wkStr] ?? 1;
  const hourRaw = parseInt(parts.find((p) => p.type === 'hour')?.value ?? '0', 10);
  const minRaw = parseInt(parts.find((p) => p.type === 'minute')?.value ?? '0', 10);

  return {
    dateStr,
    isoWeekday,
    hour: Number.isFinite(hourRaw) ? ((hourRaw % 24) + 24) % 24 : 0,
    minute: Number.isFinite(minRaw) ? ((minRaw % 60) + 60) % 60 : 0,
  };
}

export function getOrInitBackupState(appState: any): PersistedBackupState {
  const raw =
    appState && appState.backupState && typeof appState.backupState === 'object'
      ? appState.backupState
      : {};

  const targets: Record<string, TargetRuntimeStatus> = {};
  if (raw.targets && typeof raw.targets === 'object') {
    for (const [id, st] of Object.entries<any>(raw.targets)) {
      if (!st || typeof st !== 'object') continue;
      targets[id] = {
        targetId: id,
        lastAttemptAt: typeof st.lastAttemptAt === 'string' ? st.lastAttemptAt : null,
        lastSuccessAt: typeof st.lastSuccessAt === 'string' ? st.lastSuccessAt : null,
        lastStatus:
          st.lastStatus === 'success' ||
          st.lastStatus === 'failed' ||
          st.lastStatus === 'host_key_changed'
            ? st.lastStatus
            : 'never',
        lastError: typeof st.lastError === 'string' ? st.lastError : null,
        lastSizeBytes: typeof st.lastSizeBytes === 'number' ? st.lastSizeBytes : null,
        consecutiveFailures:
          typeof st.consecutiveFailures === 'number' && st.consecutiveFailures >= 0
            ? st.consecutiveFailures
            : 0,
        retryCount:
          typeof st.retryCount === 'number' && st.retryCount >= 0 ? st.retryCount : 0,
        nextRetryAt: typeof st.nextRetryAt === 'string' ? st.nextRetryAt : null,
      };
    }
  }

  return {
    lastScheduledDate: typeof raw.lastScheduledDate === 'string' ? raw.lastScheduledDate : null,
    lastRunAt: typeof raw.lastRunAt === 'string' ? raw.lastRunAt : null,
    lastSnapshotFilename:
      typeof raw.lastSnapshotFilename === 'string' ? raw.lastSnapshotFilename : null,
    lastSnapshotSizeBytes:
      typeof raw.lastSnapshotSizeBytes === 'number' ? raw.lastSnapshotSizeBytes : null,
    lastSnapshotEncrypted: Boolean(raw.lastSnapshotEncrypted),
    targets,
  };
}

function defaultTargetStatus(targetId: string): TargetRuntimeStatus {
  return {
    targetId,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastStatus: 'never',
    lastError: null,
    lastSizeBytes: null,
    consecutiveFailures: 0,
    retryCount: 0,
    nextRetryAt: null,
  };
}

export function createBackupService(deps: {
  config: ServerConfig;
  stateStore: StateStore;
  settingsService: SettingsService;
  adaptersOverride?: BackupAdaptersOverride;
  disableTimers?: boolean;
  now?: () => number;
  retryIntervalMs?: number;
  timeoutMs?: number;
  maxFileBytes?: number;
  onBackupCompleted?: () => void;
}): BackupService {
  const {
    config,
    stateStore,
    settingsService,
    disableTimers = false,
    onBackupCompleted,
  } = deps;
  const now = deps.now ?? (() => Date.now());
  const retryIntervalMs = deps.retryIntervalMs ?? BACKUP_RETRY_INTERVAL_MS;
  const execContext: AdapterExecutionContext = {
    timeoutMs: deps.timeoutMs ?? BACKUP_OPERATION_TIMEOUT_MS,
    maxFileBytes: deps.maxFileBytes ?? BACKUP_MAX_FILE_BYTES,
  };

  const adapters: Record<BackupTargetType, BackupAdapter> = {
    directory: deps.adaptersOverride?.directory ?? createDirectoryAdapter(),
    ftp: deps.adaptersOverride?.ftp ?? createFtpAdapter(),
    ftps: deps.adaptersOverride?.ftps ?? createFtpAdapter(),
    sftp: deps.adaptersOverride?.sftp ?? createSftpAdapter(),
    smb: deps.adaptersOverride?.smb ?? createSmbAdapter(),
  };

  let stopped = false;
  let activeRunPromise: Promise<BackupRunReport> | null = null;
  const retryTimers = new Map<string, NodeJS.Timeout>();

  function cancelRetryTimer(targetId: string): void {
    const existing = retryTimers.get(targetId);
    if (existing) {
      clearTimeout(existing);
      retryTimers.delete(targetId);
    }
  }

  function getStoredSettings(): StoredBackupsSettings {
    const appState = stateStore.ensureStateStructure();
    const raw = appState.serverSettings?.backups;
    return raw && typeof raw === 'object' ? (raw as StoredBackupsSettings) : {};
  }

  function ensureTargetStatus(state: PersistedBackupState, targetId: string): TargetRuntimeStatus {
    if (!state.targets[targetId]) {
      state.targets[targetId] = defaultTargetStatus(targetId);
    }
    return state.targets[targetId];
  }

  function toPublicTarget(t: StoredBackupTarget, status?: TargetRuntimeStatus): PublicBackupTarget {
    return {
      id: t.id,
      name: t.name,
      type: t.type,
      enabled: t.enabled,
      retention: t.retention,
      ...(t.directoryPath !== undefined ? { directoryPath: t.directoryPath } : {}),
      ...(t.host !== undefined ? { host: t.host } : {}),
      ...(t.port !== undefined ? { port: t.port } : {}),
      ...(t.user !== undefined ? { user: t.user } : {}),
      passwordSet: Boolean(t.passwordEncrypted),
      ...(t.remotePath !== undefined ? { remotePath: t.remotePath } : {}),
      ...(t.passive !== undefined ? { passive: t.passive } : {}),
      ...(t.allowSelfSigned !== undefined ? { allowSelfSigned: t.allowSelfSigned } : {}),
      privateKeySet: Boolean(t.privateKeyEncrypted),
      privateKeyPassphraseSet: Boolean(t.privateKeyPassphraseEncrypted),
      ...(t.trustedHostKeyFingerprint ? { trustedHostKeyFingerprint: t.trustedHostKeyFingerprint } : {}),
      ...(t.pendingHostKeyFingerprint ? { pendingHostKeyFingerprint: t.pendingHostKeyFingerprint } : {}),
      ...(t.hostKeyChangedAt ? { hostKeyChangedAt: t.hostKeyChangedAt } : {}),
      ...(t.share !== undefined ? { share: t.share } : {}),
      ...(t.subdirectory !== undefined ? { subdirectory: t.subdirectory } : {}),
      ...(t.domain !== undefined ? { domain: t.domain } : {}),
      ...(t.smbProtocol !== undefined ? { smbProtocol: t.smbProtocol } : {}),
      status: status ? { ...status } : defaultTargetStatus(t.id),
    };
  }

  function tryDecryptSecret(cipher?: string, label: string = 'sekret'): string | undefined {
    if (!cipher) return undefined;
    try {
      return decryptSecret(cipher, config.effectiveAppSecret);
    } catch {
      logger.warn(`[Backups] Nie udało się odszyfrować pola (${label}) przy użyciu aktualnego APP_SECRET.`);
      return undefined;
    }
  }

  function decryptTargetConfig(t: StoredBackupTarget): DecryptedTargetConfig {
    const password = tryDecryptSecret(t.passwordEncrypted, `${t.id}.password`);
    const privateKey = tryDecryptSecret(t.privateKeyEncrypted, `${t.id}.privateKey`);
    const privateKeyPassphrase = tryDecryptSecret(
      t.privateKeyPassphraseEncrypted,
      `${t.id}.privateKeyPassphrase`
    );

    return {
      id: t.id,
      name: t.name,
      type: t.type,
      enabled: t.enabled,
      retention: t.retention,
      directoryPath: t.directoryPath,
      host: t.host,
      port: t.port,
      user: t.user,
      password,
      remotePath: t.remotePath,
      passive: t.passive,
      allowSelfSigned: t.allowSelfSigned,
      privateKey,
      privateKeyPassphrase,
      trustedHostKeyFingerprint: t.trustedHostKeyFingerprint,
      pendingHostKeyFingerprint: t.pendingHostKeyFingerprint,
      share: t.share,
      subdirectory: t.subdirectory,
      domain: t.domain,
      smbProtocol: t.smbProtocol,
    };
  }

  function collectTargetSecrets(dec: DecryptedTargetConfig): string[] {
    return [dec.password, dec.privateKeyPassphrase].filter(
      (s): s is string => typeof s === 'string' && s.length > 0
    );
  }

  async function saveBackupStateAndSettings(
    nextBackupState: PersistedBackupState,
    mutator?: (stored: StoredBackupsSettings) => StoredBackupsSettings
  ): Promise<void> {
    const appState = stateStore.ensureStateStructure();
    if (mutator) {
      if (!appState.serverSettings || typeof appState.serverSettings !== 'object') {
        appState.serverSettings = {};
      }
      const prev =
        appState.serverSettings.backups && typeof appState.serverSettings.backups === 'object'
          ? appState.serverSettings.backups
          : {};
      appState.serverSettings.backups = mutator(prev);
    }
    appState.backupState = nextBackupState;
    stateStore.setAppState(appState);
    await stateStore.saveStateAtomicAsync();
  }

  function getConfig(): BackupConfigResponse {
    const stored = getStoredSettings();
    const appState = stateStore.ensureStateStructure();
    const persisted = getOrInitBackupState(appState);
    const schedule: BackupScheduleConfig = normalizeScheduleConfig(stored.schedule);
    const localRetention: BackupLocalRetentionConfig = normalizeLocalRetentionConfig(stored.localRetention);
    const targets = (stored.targets || []).map((t) =>
      toPublicTarget(t, persisted.targets[t.id])
    );

    return {
      passphraseSet: Boolean(stored.passphraseEncrypted),
      schedule,
      localRetention,
      targets,
      state: {
        lastScheduledDate: persisted.lastScheduledDate,
        lastRunAt: persisted.lastRunAt,
        lastSnapshotFilename: persisted.lastSnapshotFilename,
        lastSnapshotSizeBytes: persisted.lastSnapshotSizeBytes,
        lastSnapshotEncrypted: persisted.lastSnapshotEncrypted,
      },
    };
  }

  async function updateConfig(
    input: unknown,
    audit?: BackupAuditContext
  ): Promise<
    | { ok: true; config: BackupConfigResponse; changedFields: string[] }
    | { ok: false; errors: string[] }
  > {
    const currentStored = getStoredSettings();
    const validation = validateAndBuildBackupsConfigUpdate(
      input,
      currentStored,
      config.effectiveAppSecret
    );
    if (!validation.ok || !validation.nextSettings) {
      return { ok: false, errors: validation.errors };
    }

    const appState = stateStore.ensureStateStructure();
    const persisted = getOrInitBackupState(appState);
    const nextTargets = validation.nextSettings.targets || [];
    const nextIds = new Set(nextTargets.map((t) => t.id));

    for (const oldId of Object.keys(persisted.targets)) {
      const stillExists = nextIds.has(oldId);
      const stillEnabled = nextTargets.some((t) => t.id === oldId && t.enabled);
      if (!stillExists) {
        delete persisted.targets[oldId];
        cancelRetryTimer(oldId);
      } else if (!stillEnabled) {
        cancelRetryTimer(oldId);
        persisted.targets[oldId].retryCount = 0;
        persisted.targets[oldId].nextRetryAt = null;
      }
    }

    await saveBackupStateAndSettings(persisted, () => validation.nextSettings!);

    if (validation.changedFields.length > 0) {
      await stateStore.securityLogger
        .record('backup_target_changed', {
          userId: audit?.userId,
          ip: audit?.ip,
          userAgent: audit?.userAgent,
          details: {
            changedFields: validation.changedFields,
            targetCount: nextTargets.length,
          },
        })
        .catch(() => {});
      logger.info(
        `[Backups] Administrator zmienił konfigurację kopii zapasowych (${validation.changedFields.join(', ')}).`
      );
    }

    return {
      ok: true,
      config: getConfig(),
      changedFields: validation.changedFields,
    };
  }

  async function listBackups(): Promise<{
    backups: LocalBackupFileEntry[];
    targets: PublicBackupTarget[];
  }> {
    const backups = await listLocalBackups(config.dataDir);
    return {
      backups,
      targets: getConfig().targets,
    };
  }

  function resolveDownloadPath(filename: string): string | null {
    return resolveLocalBackupDownloadPath(config.dataDir, filename);
  }

  async function uploadToSingleTarget(
    storedTarget: StoredBackupTarget,
    snapshotFilePath: string,
    snapshotFilename: string,
    attemptNumber: number,
    options: { scheduleRetryOnFailure: boolean; audit?: BackupAuditContext }
  ): Promise<BackupRunTargetResult> {
    const appState = stateStore.ensureStateStructure();
    const persisted = getOrInitBackupState(appState);
    const status = ensureTargetStatus(persisted, storedTarget.id);
    const currentMs = now();
    const currentIso = new Date(currentMs).toISOString();

    if (storedTarget.type === 'sftp' && storedTarget.pendingHostKeyFingerprint) {
      const msg =
        'Zmieniono klucz hosta SFTP — przesyłanie wstrzymane do czasu zatwierdzenia nowego odcisku przez administratora.';
      status.lastAttemptAt = currentIso;
      status.lastStatus = 'host_key_changed';
      status.lastError = msg;
      status.retryCount = 0;
      status.nextRetryAt = null;
      await saveBackupStateAndSettings(persisted);
      return {
        targetId: storedTarget.id,
        name: storedTarget.name,
        type: storedTarget.type,
        ok: false,
        hostKeyChanged: true,
        error: msg,
      };
    }

    const adapter = adapters[storedTarget.type];
    const decrypted = decryptTargetConfig(storedTarget);
    const secrets = collectTargetSecrets(decrypted);

    try {
      const uploadRes = await adapter.upload(decrypted, snapshotFilePath, snapshotFilename, execContext);

      let deletedRemoteCount = 0;
      try {
        deletedRemoteCount = await adapter.prune(decrypted, storedTarget.retention, execContext);
      } catch (pruneErr) {
        logger.warn(
          `[Backups] Ostrzeżenie podczas retencji zdalnej dla celu "${storedTarget.name}": ${toFriendlyBackupErrorPolish(
            pruneErr,
            secrets
          )}`
        );
      }

      cancelRetryTimer(storedTarget.id);
      status.lastAttemptAt = currentIso;
      status.lastSuccessAt = currentIso;
      status.lastStatus = 'success';
      status.lastError = null;
      status.lastSizeBytes = uploadRes.sizeBytes;
      status.consecutiveFailures = 0;
      status.retryCount = 0;
      status.nextRetryAt = null;

      await saveBackupStateAndSettings(persisted, (stored) => {
        if (!uploadRes.trustedHostKeyFingerprint || storedTarget.type !== 'sftp') {
          return stored;
        }
        const nextTargets = (stored.targets || []).map((t) =>
          t.id === storedTarget.id
            ? { ...t, trustedHostKeyFingerprint: uploadRes.trustedHostKeyFingerprint }
            : t
        );
        return { ...stored, targets: nextTargets };
      });

      await stateStore.securityLogger
        .record('backup_upload_succeeded', {
          userId: options.audit?.userId,
          ip: options.audit?.ip,
          userAgent: options.audit?.userAgent,
          details: {
            targetId: storedTarget.id,
            targetName: storedTarget.name,
            targetType: storedTarget.type,
            filename: snapshotFilename,
            sizeBytes: uploadRes.sizeBytes,
            durationMs: uploadRes.durationMs,
            deletedRemoteCount,
          },
        })
        .catch(() => {});

      onBackupCompleted?.();

      return {
        targetId: storedTarget.id,
        name: storedTarget.name,
        type: storedTarget.type,
        ok: true,
        sizeBytes: uploadRes.sizeBytes,
        durationMs: uploadRes.durationMs,
        deletedRemoteCount,
      };
    } catch (err: any) {
      if (err instanceof HostKeyChangedError) {
        cancelRetryTimer(storedTarget.id);
        status.lastAttemptAt = currentIso;
        status.lastStatus = 'host_key_changed';
        status.lastError = err.message;
        status.consecutiveFailures += 1;
        status.retryCount = 0;
        status.nextRetryAt = null;

        await saveBackupStateAndSettings(persisted, (stored) => {
          const nextTargets = (stored.targets || []).map((t) =>
            t.id === storedTarget.id
              ? {
                  ...t,
                  pendingHostKeyFingerprint: err.actualFingerprint,
                  hostKeyChangedAt: currentIso,
                }
              : t
          );
          return { ...stored, targets: nextTargets };
        });

        await stateStore.securityLogger
          .record('backup_host_key_changed', {
            userId: options.audit?.userId,
            ip: options.audit?.ip,
            userAgent: options.audit?.userAgent,
            details: {
              targetId: storedTarget.id,
              targetName: storedTarget.name,
              targetType: storedTarget.type,
              expectedFingerprint: err.expectedFingerprint,
              actualFingerprint: err.actualFingerprint,
            },
          })
          .catch(() => {});

        logger.warn(
          `[Backups] Wykryto zmianę klucza hosta SFTP dla celu "${storedTarget.name}" (${storedTarget.id}). Przesyłanie zablokowane.`
        );

        onBackupCompleted?.();

        return {
          targetId: storedTarget.id,
          name: storedTarget.name,
          type: storedTarget.type,
          ok: false,
          hostKeyChanged: true,
          error: err.message,
        };
      }

      const friendlyError = toFriendlyBackupErrorPolish(err, secrets);
      status.lastAttemptAt = currentIso;
      status.lastStatus = 'failed';
      status.lastError = friendlyError;
      status.consecutiveFailures += 1;

      const shouldScheduleRetry =
        options.scheduleRetryOnFailure &&
        !disableTimers &&
        !stopped &&
        attemptNumber < BACKUP_RETRY_MAX_ATTEMPTS;

      if (shouldScheduleRetry) {
        const nextRetryNum = attemptNumber + 1;
        status.retryCount = nextRetryNum;
        status.nextRetryAt = new Date(currentMs + retryIntervalMs).toISOString();
      } else {
        status.retryCount = attemptNumber;
        status.nextRetryAt = null;
      }

      await saveBackupStateAndSettings(persisted);

      if (shouldScheduleRetry) {
        scheduleRetryTimer(storedTarget.id, snapshotFilePath, snapshotFilename, attemptNumber + 1);
      }

      await stateStore.securityLogger
        .record('backup_upload_failed', {
          userId: options.audit?.userId,
          ip: options.audit?.ip,
          userAgent: options.audit?.userAgent,
          details: {
            targetId: storedTarget.id,
            targetName: storedTarget.name,
            targetType: storedTarget.type,
            filename: snapshotFilename,
            attempt: attemptNumber,
            reason: friendlyError,
          },
        })
        .catch(() => {});

      logger.warn(
        `[Backups] Błąd wysyłki kopii do celu "${storedTarget.name}" (${storedTarget.type}): ${friendlyError}`
      );

      onBackupCompleted?.();

      return {
        targetId: storedTarget.id,
        name: storedTarget.name,
        type: storedTarget.type,
        ok: false,
        error: friendlyError,
      };
    }
  }

  function scheduleRetryTimer(
    targetId: string,
    snapshotFilePath: string,
    snapshotFilename: string,
    retryAttempt: number
  ): void {
    if (stopped || disableTimers) return;
    cancelRetryTimer(targetId);

    const timer = setTimeout(() => {
      retryTimers.delete(targetId);
      if (stopped) return;
      void (async () => {
        const currentStored = getStoredSettings();
        const latestTarget = (currentStored.targets || []).find((t) => t.id === targetId && t.enabled);
        if (!latestTarget) return;

        let filePathToUse = snapshotFilePath;
        let filenameToUse = snapshotFilename;
        if (!fs.existsSync(filePathToUse)) {
          const passphrase = tryDecryptSecret(currentStored.passphraseEncrypted, 'backup.passphrase');
          const snap = await createSnapshot({
            dataDir: config.dataDir,
            appSecret: config.effectiveAppSecret,
            stateStore,
            passphrase,
            timezone: settingsService.getEffectiveReminderSettings().timezone,
            nowMs: now(),
            localRetention: normalizeLocalRetentionConfig(currentStored.localRetention),
            maxFileBytes: execContext.maxFileBytes,
          });
          filePathToUse = snap.filePath;
          filenameToUse = snap.filename;
        }

        await uploadToSingleTarget(latestTarget, filePathToUse, filenameToUse, retryAttempt, {
          scheduleRetryOnFailure: true,
        });
      })().catch((err) => {
        logger.warn(`[Backups] Błąd ponownej próby wysyłki dla celu (${targetId}):`, err);
      });
    }, retryIntervalMs);

    timer.unref?.();
    retryTimers.set(targetId, timer);
  }

  async function runBackupNow(
    audit?: BackupAuditContext,
    options?: { isScheduled?: boolean; dateKey?: string; scheduleRetries?: boolean }
  ): Promise<BackupRunReport> {
    if (activeRunPromise) {
      return await activeRunPromise;
    }

    const promise = (async (): Promise<BackupRunReport> => {
      const stored = getStoredSettings();
      const passphrase = tryDecryptSecret(stored.passphraseEncrypted, 'backup.passphrase');
      const timezone = settingsService.getEffectiveReminderSettings().timezone;
      const localRetention = normalizeLocalRetentionConfig(stored.localRetention);
      const currentMs = now();

      const snapshot = await createSnapshot({
        dataDir: config.dataDir,
        appSecret: config.effectiveAppSecret,
        stateStore,
        passphrase,
        timezone,
        nowMs: currentMs,
        localRetention,
        maxFileBytes: execContext.maxFileBytes,
      });

      const appState = stateStore.ensureStateStructure();
      const persisted = getOrInitBackupState(appState);
      persisted.lastRunAt = snapshot.createdAt;
      persisted.lastSnapshotFilename = snapshot.filename;
      persisted.lastSnapshotSizeBytes = snapshot.sizeBytes;
      persisted.lastSnapshotEncrypted = snapshot.encrypted;
      if (options?.isScheduled && options?.dateKey) {
        persisted.lastScheduledDate = options.dateKey;
      }
      await saveBackupStateAndSettings(persisted);

      await stateStore.securityLogger
        .record('backup_created', {
          userId: audit?.userId,
          ip: audit?.ip,
          userAgent: audit?.userAgent,
          details: {
            filename: snapshot.filename,
            sizeBytes: snapshot.sizeBytes,
            encrypted: snapshot.encrypted,
            scheduled: Boolean(options?.isScheduled),
            deletedLocalCount: snapshot.deletedLocalFiles.length,
          },
        })
        .catch(() => {});

      const targetResults: BackupRunTargetResult[] = [];
      const enabledTargets = (stored.targets || []).filter((t) => t.enabled);

      for (const t of enabledTargets) {
        if (stopped) break;
        const result = await uploadToSingleTarget(t, snapshot.filePath, snapshot.filename, 0, {
          scheduleRetryOnFailure: options?.scheduleRetries ?? Boolean(options?.isScheduled),
          audit,
        });
        targetResults.push(result);
      }

      onBackupCompleted?.();

      return {
        snapshot: {
          filename: snapshot.filename,
          sizeBytes: snapshot.sizeBytes,
          encrypted: snapshot.encrypted,
          createdAt: snapshot.createdAt,
          deletedLocalFiles: snapshot.deletedLocalFiles,
        },
        targets: targetResults,
        allSucceeded: targetResults.every((r) => r.ok),
      };
    })();

    activeRunPromise = promise;
    try {
      return await promise;
    } finally {
      if (activeRunPromise === promise) {
        activeRunPromise = null;
      }
    }
  }

  async function testTarget(
    targetId: string,
    audit?: BackupAuditContext
  ): Promise<BackupTargetTestResponse | null> {
    const stored = getStoredSettings();
    const target = (stored.targets || []).find((t) => t.id === targetId);
    if (!target) {
      return null;
    }

    const start = Date.now();
    const adapter = adapters[target.type];
    const decrypted = decryptTargetConfig(target);
    const secrets = collectTargetSecrets(decrypted);

    try {
      const res = await adapter.test(decrypted, execContext);
      if (res.trustedHostKeyFingerprint && target.type === 'sftp') {
        const appState = stateStore.ensureStateStructure();
        const persisted = getOrInitBackupState(appState);
        await saveBackupStateAndSettings(persisted, (s) => ({
          ...s,
          targets: (s.targets || []).map((t) => {
            if (t.id !== target.id) return t;
            const updated: StoredBackupTarget = {
              ...t,
              trustedHostKeyFingerprint: res.trustedHostKeyFingerprint,
            };
            delete updated.pendingHostKeyFingerprint;
            delete updated.hostKeyChangedAt;
            return updated;
          }),
        }));
      }

      return {
        ok: true,
        targetId: target.id,
        durationMs: res.durationMs,
        message: res.message,
        ...(res.trustedHostKeyFingerprint
          ? { trustedHostKeyFingerprint: res.trustedHostKeyFingerprint }
          : {}),
      };
    } catch (err: any) {
      const durationMs = Date.now() - start;
      if (err instanceof HostKeyChangedError) {
        const currentIso = new Date(now()).toISOString();
        const appState = stateStore.ensureStateStructure();
        const persisted = getOrInitBackupState(appState);
        const st = ensureTargetStatus(persisted, target.id);
        st.lastAttemptAt = currentIso;
        st.lastStatus = 'host_key_changed';
        st.lastError = err.message;

        await saveBackupStateAndSettings(persisted, (s) => ({
          ...s,
          targets: (s.targets || []).map((t) =>
            t.id === target.id
              ? {
                  ...t,
                  pendingHostKeyFingerprint: err.actualFingerprint,
                  hostKeyChangedAt: currentIso,
                }
              : t
          ),
        }));

        await stateStore.securityLogger
          .record('backup_host_key_changed', {
            userId: audit?.userId,
            ip: audit?.ip,
            userAgent: audit?.userAgent,
            details: {
              targetId: target.id,
              targetName: target.name,
              targetType: target.type,
              expectedFingerprint: err.expectedFingerprint,
              actualFingerprint: err.actualFingerprint,
            },
          })
          .catch(() => {});

        return {
          ok: false,
          targetId: target.id,
          durationMs,
          error: err.message,
          hostKeyChanged: true,
          pendingHostKeyFingerprint: err.actualFingerprint,
        };
      }

      return {
        ok: false,
        targetId: target.id,
        durationMs,
        error: toFriendlyBackupErrorPolish(err, secrets),
      };
    }
  }

  async function approveHostKey(
    targetId: string,
    audit?: BackupAuditContext
  ): Promise<
    | { ok: true; target: PublicBackupTarget }
    | { ok: false; status: number; error: string }
  > {
    const stored = getStoredSettings();
    const target = (stored.targets || []).find((t) => t.id === targetId);
    if (!target) {
      return { ok: false, status: 404, error: 'Nie znaleziono wskazanego celu kopii zapasowej.' };
    }
    if (target.type !== 'sftp') {
      return { ok: false, status: 400, error: 'Zatwierdzanie klucza hosta dotyczy wyłącznie celów SFTP.' };
    }
    if (!target.pendingHostKeyFingerprint) {
      return {
        ok: false,
        status: 400,
        error: 'Brak nowego odcisku klucza hosta oczekującego na zatwierdzenie.',
      };
    }

    const approvedFingerprint = target.pendingHostKeyFingerprint;
    const appState = stateStore.ensureStateStructure();
    const persisted = getOrInitBackupState(appState);
    const st = ensureTargetStatus(persisted, target.id);
    if (st.lastStatus === 'host_key_changed') {
      st.lastStatus = 'never';
      st.lastError = null;
      st.consecutiveFailures = 0;
    }

    await saveBackupStateAndSettings(persisted, (s) => ({
      ...s,
      targets: (s.targets || []).map((t) => {
        if (t.id !== target.id) return t;
        const next: StoredBackupTarget = {
          ...t,
          trustedHostKeyFingerprint: approvedFingerprint,
        };
        delete next.pendingHostKeyFingerprint;
        delete next.hostKeyChangedAt;
        return next;
      }),
    }));

    await stateStore.securityLogger
      .record('backup_target_changed', {
        userId: audit?.userId,
        ip: audit?.ip,
        userAgent: audit?.userAgent,
        details: {
          action: 'approve_host_key',
          targetId: target.id,
          targetName: target.name,
          fingerprint: approvedFingerprint,
        },
      })
      .catch(() => {});

    const updated = getConfig().targets.find((t) => t.id === target.id)!;
    return { ok: true, target: updated };
  }

  async function tick(): Promise<BackupRunReport | null> {
    if (stopped) return null;
    const appState = stateStore.getAppState();
    if (!appState || appState.initialized !== true) {
      return null;
    }

    const stored = getStoredSettings();
    const schedule = normalizeScheduleConfig(stored.schedule);
    if (!schedule.enabled) {
      return null;
    }

    const persisted = getOrInitBackupState(appState);
    const timezone = settingsService.getEffectiveReminderSettings().timezone;
    const clock = getLocalClockParts(now(), timezone);

    if (persisted.lastScheduledDate && persisted.lastScheduledDate >= clock.dateStr) {
      return null;
    }
    if (!schedule.daysOfWeek.includes(clock.isoWeekday)) {
      return null;
    }

    const currentMinutes = clock.hour * 60 + clock.minute;
    const scheduledMinutes = schedule.hour * 60 + schedule.minute;
    if (currentMinutes < scheduledMinutes) {
      return null;
    }

    return await runBackupNow(undefined, {
      isScheduled: true,
      dateKey: clock.dateStr,
      scheduleRetries: !disableTimers,
    });
  }

  function getTargetHealthSummaries(): BackupTargetHealthSummary[] {
    const appState = stateStore.getAppState();
    if (!appState) return [];
    const stored =
      appState.serverSettings?.backups && typeof appState.serverSettings.backups === 'object'
        ? (appState.serverSettings.backups as StoredBackupsSettings)
        : {};
    const persisted = getOrInitBackupState(appState);

    return (stored.targets || []).map((t) => {
      const st = persisted.targets[t.id] || defaultTargetStatus(t.id);
      return {
        id: t.id,
        name: t.name,
        type: t.type,
        enabled: t.enabled,
        lastAttemptAt: st.lastAttemptAt,
        lastSuccessAt: st.lastSuccessAt,
        lastStatus: st.lastStatus,
        lastError: st.lastError,
        lastSizeBytes: st.lastSizeBytes,
        consecutiveFailures: st.consecutiveFailures,
      };
    });
  }

  function stop(): void {
    stopped = true;
    for (const timer of retryTimers.values()) {
      clearTimeout(timer);
    }
    retryTimers.clear();
  }

  return {
    getConfig,
    updateConfig,
    listBackups,
    resolveDownloadPath,
    runBackupNow,
    testTarget,
    approveHostKey,
    tick,
    getTargetHealthSummaries,
    stop,
  };
}
