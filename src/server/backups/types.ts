export const BACKUP_OPERATION_TIMEOUT_MS = 30_000;
export const BACKUP_MAX_FILE_BYTES = 500 * 1024 * 1024; // 500 MB
export const BACKUP_DEFAULT_LOCAL_MAX_COPIES = 14;
export const BACKUP_DEFAULT_LOCAL_MAX_AGE_DAYS = 30;
export const BACKUP_DEFAULT_LOCAL_MIN_KEEP = 7;
export const BACKUP_DEFAULT_REMOTE_RETENTION = 14;
export const BACKUP_MAX_TARGETS = 20;
export const BACKUP_RETRY_MAX_ATTEMPTS = 3;
export const BACKUP_RETRY_INTERVAL_MS = 5 * 60 * 1000;

export const BACKUP_TARGET_TYPES = ['directory', 'ftp', 'ftps', 'sftp', 'smb'] as const;
export type BackupTargetType = (typeof BACKUP_TARGET_TYPES)[number];

export type SmbProtocol = 'SMB2' | 'SMB3';

export interface BackupScheduleConfig {
  enabled: boolean;
  hour: number;
  minute: number;
  daysOfWeek: number[]; // 1 (poniedziałek) .. 7 (niedziela)
}

export interface BackupLocalRetentionConfig {
  maxCopies: number;
  maxAgeDays: number;
  minKeep: number;
}

export interface StoredBackupTarget {
  id: string;
  name: string;
  type: BackupTargetType;
  enabled: boolean;
  retention: number;
  // directory
  directoryPath?: string;
  // ftp / ftps / sftp / smb
  host?: string;
  port?: number;
  user?: string;
  passwordEncrypted?: string;
  // ftp / ftps / sftp
  remotePath?: string;
  // ftp / ftps
  passive?: boolean;
  allowSelfSigned?: boolean;
  // sftp
  privateKeyEncrypted?: string;
  privateKeyPassphraseEncrypted?: string;
  trustedHostKeyFingerprint?: string;
  pendingHostKeyFingerprint?: string;
  hostKeyChangedAt?: string;
  // smb
  share?: string;
  subdirectory?: string;
  domain?: string;
  smbProtocol?: SmbProtocol;
}

export interface StoredBackupsSettings {
  passphraseEncrypted?: string;
  targets?: StoredBackupTarget[];
  schedule?: Partial<BackupScheduleConfig>;
  localRetention?: Partial<BackupLocalRetentionConfig>;
}

export type TargetLastStatus = 'never' | 'success' | 'failed' | 'host_key_changed';

export interface TargetRuntimeStatus {
  targetId: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastStatus: TargetLastStatus;
  lastError: string | null;
  lastSizeBytes: number | null;
  consecutiveFailures: number;
  retryCount: number;
  nextRetryAt: string | null;
}

export interface PersistedBackupState {
  lastScheduledDate: string | null;
  lastRunAt: string | null;
  lastSnapshotFilename: string | null;
  lastSnapshotSizeBytes: number | null;
  lastSnapshotEncrypted: boolean;
  targets: Record<string, TargetRuntimeStatus>;
}

export interface PublicBackupTarget {
  id: string;
  name: string;
  type: BackupTargetType;
  enabled: boolean;
  retention: number;
  directoryPath?: string;
  host?: string;
  port?: number;
  user?: string;
  passwordSet: boolean;
  remotePath?: string;
  passive?: boolean;
  allowSelfSigned?: boolean;
  privateKeySet: boolean;
  privateKeyPassphraseSet: boolean;
  trustedHostKeyFingerprint?: string;
  pendingHostKeyFingerprint?: string;
  hostKeyChangedAt?: string;
  share?: string;
  subdirectory?: string;
  domain?: string;
  smbProtocol?: SmbProtocol;
  status: TargetRuntimeStatus;
}

export interface BackupConfigResponse {
  passphraseSet: boolean;
  schedule: BackupScheduleConfig;
  localRetention: BackupLocalRetentionConfig;
  targets: PublicBackupTarget[];
  state: {
    lastScheduledDate: string | null;
    lastRunAt: string | null;
    lastSnapshotFilename: string | null;
    lastSnapshotSizeBytes: number | null;
    lastSnapshotEncrypted: boolean;
  };
}

export interface DecryptedTargetConfig {
  id: string;
  name: string;
  type: BackupTargetType;
  enabled: boolean;
  retention: number;
  directoryPath?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  remotePath?: string;
  passive?: boolean;
  allowSelfSigned?: boolean;
  privateKey?: string;
  privateKeyPassphrase?: string;
  trustedHostKeyFingerprint?: string;
  pendingHostKeyFingerprint?: string;
  share?: string;
  subdirectory?: string;
  domain?: string;
  smbProtocol?: SmbProtocol;
}

export interface AdapterExecutionContext {
  timeoutMs: number;
  maxFileBytes: number;
}

export interface BackupAdapterTestResult {
  ok: boolean;
  durationMs: number;
  message: string;
  trustedHostKeyFingerprint?: string;
}

export interface BackupAdapterUploadResult {
  sizeBytes: number;
  durationMs: number;
  trustedHostKeyFingerprint?: string;
}

export interface BackupAdapter {
  test: (
    target: DecryptedTargetConfig,
    context: AdapterExecutionContext
  ) => Promise<BackupAdapterTestResult>;
  upload: (
    target: DecryptedTargetConfig,
    localFilePath: string,
    remoteFilename: string,
    context: AdapterExecutionContext
  ) => Promise<BackupAdapterUploadResult>;
  prune: (
    target: DecryptedTargetConfig,
    retentionCount: number,
    context: AdapterExecutionContext
  ) => Promise<number>;
}

export type BackupAdaptersOverride = Partial<Record<BackupTargetType, BackupAdapter>>;

export interface LocalBackupFileEntry {
  filename: string;
  sizeBytes: number;
  encrypted: boolean;
  createdAt: string;
}

export interface SnapshotResult {
  filename: string;
  filePath: string;
  sizeBytes: number;
  encrypted: boolean;
  createdAt: string;
  deletedLocalFiles: string[];
}

export interface BackupRunTargetResult {
  targetId: string;
  name: string;
  type: BackupTargetType;
  ok: boolean;
  skipped?: boolean;
  hostKeyChanged?: boolean;
  sizeBytes?: number;
  durationMs?: number;
  deletedRemoteCount?: number;
  error?: string;
}

export interface BackupRunReport {
  snapshot: {
    filename: string;
    sizeBytes: number;
    encrypted: boolean;
    createdAt: string;
    deletedLocalFiles: string[];
  };
  targets: BackupRunTargetResult[];
  allSucceeded: boolean;
}

export class HostKeyChangedError extends Error {
  readonly expectedFingerprint: string;
  readonly actualFingerprint: string;

  constructor(expectedFingerprint: string, actualFingerprint: string) {
    super(
      `Zmieniono klucz hosta SFTP (oczekiwano: ${expectedFingerprint}, otrzymano: ${actualFingerprint}). Wymagane potwierdzenie administratora.`
    );
    this.name = 'HostKeyChangedError';
    this.expectedFingerprint = expectedFingerprint;
    this.actualFingerprint = actualFingerprint;
  }
}

export const DEFAULT_BACKUP_SCHEDULE: BackupScheduleConfig = {
  enabled: true,
  hour: 3,
  minute: 0,
  daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
};

export const DEFAULT_LOCAL_RETENTION: BackupLocalRetentionConfig = {
  maxCopies: BACKUP_DEFAULT_LOCAL_MAX_COPIES,
  maxAgeDays: BACKUP_DEFAULT_LOCAL_MAX_AGE_DAYS,
  minKeep: BACKUP_DEFAULT_LOCAL_MIN_KEEP,
};
