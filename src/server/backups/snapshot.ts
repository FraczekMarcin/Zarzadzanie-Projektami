import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import zlib from 'zlib';
import { serializeStateForDisk } from '../../utils/stateStore.js';
import { StateStore } from '../state.js';
import { logger } from '../logger.js';
import { encryptBufferOpenSslAes256Cbc } from './crypto.js';
import {
  BACKUP_DEFAULT_LOCAL_MAX_AGE_DAYS,
  BACKUP_DEFAULT_LOCAL_MAX_COPIES,
  BACKUP_DEFAULT_LOCAL_MIN_KEEP,
  BACKUP_MAX_FILE_BYTES,
  BackupLocalRetentionConfig,
  LocalBackupFileEntry,
  SnapshotResult,
} from './types.js';
import { isManagedBackupFilename } from './validation.js';

const gzipAsync = promisify(zlib.gzip);
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function resolveLocalBackupDir(dataDir: string): string {
  return path.join(dataDir, 'backups');
}

export function formatBackupTimestamp(dateMs: number, timezone: string = 'Europe/Warsaw'): string {
  const d = new Date(dateMs);
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(d);
  } catch {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(d);
  }

  const getPart = (type: Intl.DateTimeFormatPartTypes, fallback: string) =>
    parts.find((p) => p.type === type)?.value ?? fallback;

  const year = getPart('year', '1970');
  const month = getPart('month', '01');
  const day = getPart('day', '01');
  const hour = getPart('hour', '00');
  const minute = getPart('minute', '00');
  const second = getPart('second', '00');
  return `${year}-${month}-${day}_${hour}${minute}${second}`;
}

export async function listLocalBackups(dataDir: string): Promise<LocalBackupFileEntry[]> {
  const backupDir = resolveLocalBackupDir(dataDir);
  const dirStat = await fs.promises.stat(backupDir).catch(() => null);
  if (!dirStat || !dirStat.isDirectory()) {
    return [];
  }

  const entries = await fs.promises.readdir(backupDir);
  const files: Array<LocalBackupFileEntry & { mtimeMs: number }> = [];

  for (const name of entries) {
    if (!isManagedBackupFilename(name)) continue;
    const fullPath = path.join(backupDir, name);
    const st = await fs.promises.stat(fullPath).catch(() => null);
    if (!st || !st.isFile()) continue;
    files.push({
      filename: name,
      sizeBytes: st.size,
      encrypted: name.endsWith('.json.gz.enc'),
      createdAt: st.mtime.toISOString(),
      mtimeMs: st.mtimeMs,
    });
  }

  files.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.filename.localeCompare(a.filename);
  });

  return files.map(({ filename, sizeBytes, encrypted, createdAt }) => ({
    filename,
    sizeBytes,
    encrypted,
    createdAt,
  }));
}

export async function enforceLocalRetention(
  backupDir: string,
  options: Partial<BackupLocalRetentionConfig> & { nowMs?: number } = {}
): Promise<string[]> {
  const minKeep = Math.max(1, options.minKeep ?? BACKUP_DEFAULT_LOCAL_MIN_KEEP);
  const maxCopies = Math.max(minKeep, options.maxCopies ?? BACKUP_DEFAULT_LOCAL_MAX_COPIES);
  const maxAgeDays = Math.max(1, options.maxAgeDays ?? BACKUP_DEFAULT_LOCAL_MAX_AGE_DAYS);
  const nowMs = options.nowMs ?? Date.now();

  const dirStat = await fs.promises.stat(backupDir).catch(() => null);
  if (!dirStat || !dirStat.isDirectory()) {
    return [];
  }

  const names = await fs.promises.readdir(backupDir);
  const managed: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];

  for (const name of names) {
    if (!isManagedBackupFilename(name)) continue;
    const fullPath = path.join(backupDir, name);
    const st = await fs.promises.stat(fullPath).catch(() => null);
    if (!st || !st.isFile()) continue;
    managed.push({ name, fullPath, mtimeMs: st.mtimeMs });
  }

  // Sortujemy od najnowszej do najstarszej
  managed.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.name.localeCompare(a.name);
  });

  const deleted: string[] = [];
  for (let i = 0; i < managed.length; i++) {
    if (i < minKeep) {
      continue;
    }
    const item = managed[i];
    const ageDays = (nowMs - item.mtimeMs) / MS_PER_DAY;
    if (i >= maxCopies || ageDays > maxAgeDays) {
      await fs.promises.unlink(item.fullPath).catch((err) => {
        logger.warn(`[Backup] Nie udało się usunąć starej kopii lokalnej (${item.name}):`, err);
      });
      deleted.push(item.name);
    }
  }

  return deleted;
}

export function resolveLocalBackupDownloadPath(
  dataDir: string,
  requestedFilename: string
): string | null {
  if (!isManagedBackupFilename(requestedFilename)) {
    return null;
  }
  const backupDir = path.resolve(resolveLocalBackupDir(dataDir));
  const candidate = path.resolve(backupDir, requestedFilename);
  if (!candidate.startsWith(backupDir + path.sep)) {
    return null;
  }
  return candidate;
}

export async function createSnapshot(options: {
  dataDir: string;
  appSecret: string;
  stateStore: StateStore;
  passphrase?: string;
  timezone?: string;
  nowMs?: number;
  localRetention?: Partial<BackupLocalRetentionConfig>;
  maxFileBytes?: number;
}): Promise<SnapshotResult> {
  const {
    dataDir,
    appSecret,
    stateStore,
    passphrase,
    timezone = 'Europe/Warsaw',
    nowMs = Date.now(),
    localRetention,
    maxFileBytes = BACKUP_MAX_FILE_BYTES,
  } = options;

  await stateStore.flushPendingStateSave();
  const appState = stateStore.ensureStateStructure();
  const serialized = serializeStateForDisk(appState, appSecret);
  const jsonBuf = Buffer.from(serialized, 'utf8');
  const gzBuffer = await gzipAsync(jsonBuf, { level: 6 });

  if (gzBuffer.length > maxFileBytes) {
    throw new Error(
      `Rozmiar archiwum kopii (${Math.round(gzBuffer.length / (1024 * 1024))} MB) przekracza limit ${Math.round(
        maxFileBytes / (1024 * 1024)
      )} MB.`
    );
  }

  const useEncryption = Boolean(passphrase && passphrase.length > 0);
  const finalBuffer = useEncryption
    ? encryptBufferOpenSslAes256Cbc(gzBuffer, passphrase!)
    : gzBuffer;

  if (finalBuffer.length > maxFileBytes) {
    throw new Error(
      `Rozmiar zaszyfrowanej kopii (${Math.round(finalBuffer.length / (1024 * 1024))} MB) przekracza limit ${Math.round(
        maxFileBytes / (1024 * 1024)
      )} MB.`
    );
  }

  const backupDir = resolveLocalBackupDir(dataDir);
  await fs.promises.mkdir(backupDir, { recursive: true });

  const baseStamp = formatBackupTimestamp(nowMs, timezone);
  const ext = useEncryption ? '.json.gz.enc' : '.json.gz';
  let filename = `app_state_${baseStamp}${ext}`;
  let targetPath = path.join(backupDir, filename);

  // Jeśli w tej samej sekundzie powstała już kopia, nadaj bezpieczny sufiks
  for (let seq = 1; seq <= 99 && fs.existsSync(targetPath); seq++) {
    const suffix = String(seq).padStart(2, '0');
    filename = `app_state_${baseStamp}_${suffix}${ext}`;
    targetPath = path.join(backupDir, filename);
  }

  const tmpPath = path.join(backupDir, `.${filename}.${process.pid}.${Date.now()}.tmp`);
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(tmpPath, 'w', 0o600);
    await handle.writeFile(finalBuffer);
    await handle.chmod(0o600);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.promises.rename(tmpPath, targetPath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }

  const deletedLocalFiles = await enforceLocalRetention(backupDir, {
    ...localRetention,
    nowMs,
  });

  return {
    filename,
    filePath: targetPath,
    sizeBytes: finalBuffer.length,
    encrypted: useEncryption,
    createdAt: new Date(nowMs).toISOString(),
    deletedLocalFiles,
  };
}
