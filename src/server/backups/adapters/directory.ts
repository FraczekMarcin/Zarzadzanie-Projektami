import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  AdapterExecutionContext,
  BackupAdapter,
  BackupAdapterTestResult,
  BackupAdapterUploadResult,
  DecryptedTargetConfig,
} from '../types.js';
import { isManagedBackupFilename } from '../validation.js';

function sanitizeIdFragment(id: string): string {
  return String(id || 'target').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          const err: any = new Error(`Przekroczono limit czasu (${Math.round(timeoutMs / 1000)} s): ${label}`);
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

export function createDirectoryAdapter(): BackupAdapter {
  const test = async (
    target: DecryptedTargetConfig,
    context: AdapterExecutionContext
  ): Promise<BackupAdapterTestResult> => {
    const start = Date.now();
    const dirPath = target.directoryPath;
    if (!dirPath) {
      throw new Error('Nie podano ścieżki katalogu docelowego.');
    }

    const run = async (): Promise<BackupAdapterTestResult> => {
      await fs.promises.mkdir(dirPath, { recursive: true });
      const testName = `.zp-write-test-${sanitizeIdFragment(target.id)}-${Date.now()}.tmp`;
      const testPath = path.join(dirPath, testName);
      const token = crypto.randomBytes(16).toString('hex');
      const payload = `zp-backup-test:${token}`;

      try {
        await fs.promises.writeFile(testPath, payload, { encoding: 'utf8', mode: 0o600 });
        const readBack = await fs.promises.readFile(testPath, 'utf8');
        if (readBack !== payload) {
          throw new Error('Weryfikacja odczytu pliku testowego nie powiodła się.');
        }
      } finally {
        await fs.promises.unlink(testPath).catch(() => {});
      }

      return {
        ok: true,
        durationMs: Date.now() - start,
        message: 'Pomyślnie przetestowano zapis i odczyt w katalogu docelowym.',
      };
    };

    return await withTimeout(run(), context.timeoutMs, 'test katalogu');
  };

  const upload = async (
    target: DecryptedTargetConfig,
    localFilePath: string,
    remoteFilename: string,
    context: AdapterExecutionContext
  ): Promise<BackupAdapterUploadResult> => {
    const start = Date.now();
    const dirPath = target.directoryPath;
    if (!dirPath) {
      throw new Error('Nie podano ścieżki katalogu docelowego.');
    }
    if (!isManagedBackupFilename(remoteFilename)) {
      throw new Error('Nieprawidłowa nazwa docelowego pliku kopii zapasowej.');
    }

    const st = await fs.promises.stat(localFilePath);
    if (st.size > context.maxFileBytes) {
      throw new Error(
        `Rozmiar pliku kopii przekracza dozwolony limit (${Math.round(context.maxFileBytes / (1024 * 1024))} MB).`
      );
    }

    const run = async (): Promise<BackupAdapterUploadResult> => {
      await fs.promises.mkdir(dirPath, { recursive: true });
      const tmpDest = path.join(dirPath, `.zp-tmp-${remoteFilename}.${process.pid}.${Date.now()}.tmp`);
      const finalDest = path.join(dirPath, remoteFilename);

      try {
        await fs.promises.copyFile(localFilePath, tmpDest);
        await fs.promises.chmod(tmpDest, 0o600).catch(() => {});
        const handle = await fs.promises.open(tmpDest, 'r+').catch(() => null);
        if (handle) {
          await handle.sync().catch(() => {});
          await handle.close().catch(() => {});
        }
        await fs.promises.rename(tmpDest, finalDest);
      } catch (err) {
        await fs.promises.unlink(tmpDest).catch(() => {});
        throw err;
      }

      const finalStat = await fs.promises.stat(finalDest);
      return {
        sizeBytes: finalStat.size,
        durationMs: Date.now() - start,
      };
    };

    return await withTimeout(run(), context.timeoutMs, 'zapis w katalogu');
  };

  const prune = async (
    target: DecryptedTargetConfig,
    retentionCount: number,
    context: AdapterExecutionContext
  ): Promise<number> => {
    const dirPath = target.directoryPath;
    if (!dirPath) return 0;

    const run = async (): Promise<number> => {
      const st = await fs.promises.stat(dirPath).catch(() => null);
      if (!st || !st.isDirectory()) return 0;

      const entries = await fs.promises.readdir(dirPath);
      const managed: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];

      for (const name of entries) {
        if (!isManagedBackupFilename(name)) continue;
        const fullPath = path.join(dirPath, name);
        const fileStat = await fs.promises.stat(fullPath).catch(() => null);
        if (!fileStat || !fileStat.isFile()) continue;
        managed.push({ name, fullPath, mtimeMs: fileStat.mtimeMs });
      }

      managed.sort((a, b) => {
        if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
        return b.name.localeCompare(a.name);
      });

      const keep = Math.max(1, retentionCount);
      let deleted = 0;
      for (let i = keep; i < managed.length; i++) {
        await fs.promises.unlink(managed[i].fullPath);
        deleted += 1;
      }
      return deleted;
    };

    return await withTimeout(run(), context.timeoutMs, 'retencja katalogu');
  };

  return { test, upload, prune };
}
