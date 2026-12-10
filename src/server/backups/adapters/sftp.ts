import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import SftpClient from 'ssh2-sftp-client';
import { formatSshHostKeyFingerprint } from '../crypto.js';
import {
  AdapterExecutionContext,
  BackupAdapter,
  BackupAdapterTestResult,
  BackupAdapterUploadResult,
  DecryptedTargetConfig,
  HostKeyChangedError,
} from '../types.js';
import { isManagedBackupFilename } from '../validation.js';

function sanitizeIdFragment(id: string): string {
  return String(id || 'target').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
}

function joinRemotePosix(baseDir: string, filename: string): string {
  const cleanDir = (!baseDir || baseDir === '.' || baseDir === '/') ? '' : baseDir.replace(/\/+$/, '');
  if (!cleanDir) {
    return baseDir === '/' ? `/${filename}` : filename;
  }
  return `${cleanDir}/${filename}`;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void
): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          try {
            onTimeout();
          } catch {}
          const err: any = new Error(
            `Przekroczono limit czasu połączenia (${Math.round(timeoutMs / 1000)} s).`
          );
          err.code = 'ETIMEDOUT';
          reject(err);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function ensureRemoteDir(sftp: SftpClient, remoteDir: string): Promise<void> {
  if (!remoteDir || remoteDir === '/' || remoteDir === '.') {
    return;
  }
  const exists = await sftp.exists(remoteDir);
  if (!exists) {
    await sftp.mkdir(remoteDir, true);
  } else if (exists !== 'd') {
    throw new Error(`Ścieżka zdalna "${remoteDir}" istnieje i nie jest katalogiem.`);
  }
}

async function connectWithTofu(
  sftp: SftpClient,
  target: DecryptedTargetConfig,
  timeoutMs: number
): Promise<{ newlyTrustedFingerprint?: string }> {
  let newlyTrustedFingerprint: string | undefined;
  let mismatch: { expected: string; actual: string } | null = null;

  const connectConfig: any = {
    host: target.host,
    port: target.port ?? 22,
    username: target.user,
    readyTimeout: timeoutMs,
    hostVerifier: (keyData: Buffer | string) => {
      const fingerprint = formatSshHostKeyFingerprint(keyData);
      if (target.trustedHostKeyFingerprint) {
        if (fingerprint === target.trustedHostKeyFingerprint) {
          return true;
        }
        mismatch = {
          expected: target.trustedHostKeyFingerprint,
          actual: fingerprint,
        };
        return false;
      }
      newlyTrustedFingerprint = fingerprint;
      return true;
    },
  };

  if (target.privateKey) {
    connectConfig.privateKey = target.privateKey;
    if (target.privateKeyPassphrase) {
      connectConfig.passphrase = target.privateKeyPassphrase;
    }
  }
  if (target.password) {
    connectConfig.password = target.password;
  }

  try {
    await sftp.connect(connectConfig);
  } catch (err) {
    if (mismatch) {
      const mm: { expected: string; actual: string } = mismatch;
      throw new HostKeyChangedError(mm.expected, mm.actual);
    }
    throw err;
  }

  if (mismatch) {
    const mm: { expected: string; actual: string } = mismatch;
    throw new HostKeyChangedError(mm.expected, mm.actual);
  }

  return { newlyTrustedFingerprint };
}

export function createSftpAdapter(): BackupAdapter {
  const test = async (
    target: DecryptedTargetConfig,
    context: AdapterExecutionContext
  ): Promise<BackupAdapterTestResult> => {
    const start = Date.now();
    const sftp = new SftpClient();

    const run = async (): Promise<BackupAdapterTestResult> => {
      try {
        const { newlyTrustedFingerprint } = await connectWithTofu(sftp, target, context.timeoutMs);
        const remoteDir = target.remotePath || '/';
        await ensureRemoteDir(sftp, remoteDir);

        const testName = `.zp-write-test-${sanitizeIdFragment(target.id)}-${Date.now()}.tmp`;
        const remoteTestPath = joinRemotePosix(remoteDir, testName);
        const token = crypto.randomBytes(16).toString('hex');
        const payload = Buffer.from(`zp-sftp-test:${token}`, 'utf8');

        try {
          await sftp.put(payload, remoteTestPath);
          const got = await sftp.get(remoteTestPath);
          const gotBuf = Buffer.isBuffer(got) ? got : Buffer.from(String(got));
          if (!gotBuf.equals(payload)) {
            throw new Error('Weryfikacja odczytu pliku testowego SFTP nie powiodła się.');
          }
        } finally {
          await sftp.delete(remoteTestPath, true).catch(() => {});
        }

        return {
          ok: true,
          durationMs: Date.now() - start,
          message: newlyTrustedFingerprint
            ? 'Pomyślnie przetestowano SFTP oraz zapisano odcisk klucza hosta (TOFU).'
            : 'Pomyślnie przetestowano połączenie SFTP (klucz hosta zweryfikowany) oraz zapis/odczyt pliku.',
          ...(newlyTrustedFingerprint ? { trustedHostKeyFingerprint: newlyTrustedFingerprint } : {}),
        };
      } finally {
        await sftp.end().catch(() => {});
      }
    };

    return await withTimeout(run(), context.timeoutMs, () => {
      void sftp.end().catch(() => {});
    });
  };

  const upload = async (
    target: DecryptedTargetConfig,
    localFilePath: string,
    remoteFilename: string,
    context: AdapterExecutionContext
  ): Promise<BackupAdapterUploadResult> => {
    const start = Date.now();
    if (!isManagedBackupFilename(remoteFilename)) {
      throw new Error('Nieprawidłowa nazwa docelowego pliku kopii zapasowej.');
    }

    const st = await fs.promises.stat(localFilePath);
    if (st.size > context.maxFileBytes) {
      throw new Error(
        `Rozmiar pliku kopii przekracza dozwolony limit (${Math.round(context.maxFileBytes / (1024 * 1024))} MB).`
      );
    }

    const sftp = new SftpClient();

    const run = async (): Promise<BackupAdapterUploadResult> => {
      try {
        const { newlyTrustedFingerprint } = await connectWithTofu(sftp, target, context.timeoutMs);
        const remoteDir = target.remotePath || '/';
        await ensureRemoteDir(sftp, remoteDir);

        const tmpName = `.zp-tmp-${path.basename(remoteFilename)}.${Date.now()}.tmp`;
        const remoteTmpPath = joinRemotePosix(remoteDir, tmpName);
        const remoteFinalPath = joinRemotePosix(remoteDir, remoteFilename);

        try {
          await sftp.fastPut(localFilePath, remoteTmpPath);
          await sftp.posixRename(remoteTmpPath, remoteFinalPath).catch(async () => {
            await sftp.rename(remoteTmpPath, remoteFinalPath);
          });
        } catch (err) {
          await sftp.delete(remoteTmpPath, true).catch(() => {});
          throw err;
        }

        return {
          sizeBytes: st.size,
          durationMs: Date.now() - start,
          ...(newlyTrustedFingerprint ? { trustedHostKeyFingerprint: newlyTrustedFingerprint } : {}),
        };
      } finally {
        await sftp.end().catch(() => {});
      }
    };

    return await withTimeout(run(), context.timeoutMs, () => {
      void sftp.end().catch(() => {});
    });
  };

  const prune = async (
    target: DecryptedTargetConfig,
    retentionCount: number,
    context: AdapterExecutionContext
  ): Promise<number> => {
    const sftp = new SftpClient();

    const run = async (): Promise<number> => {
      try {
        await connectWithTofu(sftp, target, context.timeoutMs);
        const remoteDir = target.remotePath || '/';
        const items = await sftp.list(remoteDir);
        const managed = items
          .filter((item) => item.type === '-' && isManagedBackupFilename(item.name))
          .map((item) => ({
            name: item.name,
            mtimeMs: typeof item.modifyTime === 'number' ? item.modifyTime : 0,
          }));

        managed.sort((a, b) => {
          if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
          return b.name.localeCompare(a.name);
        });

        const keep = Math.max(1, retentionCount);
        let deleted = 0;
        for (let i = keep; i < managed.length; i++) {
          const remoteFile = joinRemotePosix(remoteDir, managed[i].name);
          await sftp.delete(remoteFile, true);
          deleted += 1;
        }
        return deleted;
      } finally {
        await sftp.end().catch(() => {});
      }
    };

    return await withTimeout(run(), context.timeoutMs, () => {
      void sftp.end().catch(() => {});
    });
  };

  return { test, upload, prune };
}
