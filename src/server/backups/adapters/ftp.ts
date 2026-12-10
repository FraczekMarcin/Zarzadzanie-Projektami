import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { Readable, Writable } from 'stream';
import { Client as BasicFtpClient } from 'basic-ftp';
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

async function connectFtpClient(
  client: BasicFtpClient,
  target: DecryptedTargetConfig
): Promise<void> {
  const host = target.host || '';
  const isFtps = target.type === 'ftps';

  await client.access({
    host,
    port: target.port ?? 21,
    user: target.user || 'anonymous',
    password: target.password || '',
    secure: isFtps,
    ...(isFtps
      ? {
          secureOptions: {
            rejectUnauthorized: !target.allowSelfSigned,
            ...(net.isIP(host) === 0 ? { servername: host } : {}),
          },
        }
      : {}),
  });

  if (target.remotePath && target.remotePath !== '/' && target.remotePath !== '.') {
    await client.ensureDir(target.remotePath);
  }
}

export function createFtpAdapter(): BackupAdapter {
  const test = async (
    target: DecryptedTargetConfig,
    context: AdapterExecutionContext
  ): Promise<BackupAdapterTestResult> => {
    const start = Date.now();
    const client = new BasicFtpClient(context.timeoutMs);

    const run = async (): Promise<BackupAdapterTestResult> => {
      try {
        await connectFtpClient(client, target);
        const testName = `.zp-write-test-${sanitizeIdFragment(target.id)}-${Date.now()}.tmp`;
        const token = crypto.randomBytes(16).toString('hex');
        const payload = Buffer.from(`zp-ftp-test:${token}`, 'utf8');

        try {
          await client.uploadFrom(Readable.from(payload), testName);
          const chunks: Buffer[] = [];
          const sink = new Writable({
            write(chunk, _enc, cb) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
              cb();
            },
          });
          await client.downloadTo(sink, testName);
          const received = Buffer.concat(chunks);
          if (!received.equals(payload)) {
            throw new Error('Weryfikacja odczytu pliku testowego FTP/FTPS nie powiodła się.');
          }
        } finally {
          await client.remove(testName, true).catch(() => {});
        }

        return {
          ok: true,
          durationMs: Date.now() - start,
          message:
            target.type === 'ftps'
              ? 'Pomyślnie przetestowano połączenie FTPS (TLS) oraz zapis i odczyt pliku.'
              : 'Pomyślnie przetestowano połączenie FTP oraz zapis i odczyt pliku.',
        };
      } finally {
        client.close();
      }
    };

    return await withTimeout(run(), context.timeoutMs, () => client.close());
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

    const client = new BasicFtpClient(context.timeoutMs);

    const run = async (): Promise<BackupAdapterUploadResult> => {
      try {
        await connectFtpClient(client, target);
        const tmpName = `.zp-tmp-${path.basename(remoteFilename)}.${Date.now()}.tmp`;
        try {
          await client.uploadFrom(localFilePath, tmpName);
          await client.rename(tmpName, remoteFilename);
        } catch (err) {
          await client.remove(tmpName, true).catch(() => {});
          throw err;
        }

        return {
          sizeBytes: st.size,
          durationMs: Date.now() - start,
        };
      } finally {
        client.close();
      }
    };

    return await withTimeout(run(), context.timeoutMs, () => client.close());
  };

  const prune = async (
    target: DecryptedTargetConfig,
    retentionCount: number,
    context: AdapterExecutionContext
  ): Promise<number> => {
    const client = new BasicFtpClient(context.timeoutMs);

    const run = async (): Promise<number> => {
      try {
        await connectFtpClient(client, target);
        const list = await client.list();
        const managed = list
          .filter((item) => item.isFile && isManagedBackupFilename(item.name))
          .map((item) => ({
            name: item.name,
            mtimeMs: item.modifiedAt ? item.modifiedAt.getTime() : 0,
          }));

        managed.sort((a, b) => {
          if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
          return b.name.localeCompare(a.name);
        });

        const keep = Math.max(1, retentionCount);
        let deleted = 0;
        for (let i = keep; i < managed.length; i++) {
          await client.remove(managed[i].name);
          deleted += 1;
        }
        return deleted;
      } finally {
        client.close();
      }
    };

    return await withTimeout(run(), context.timeoutMs, () => client.close());
  };

  return { test, upload, prune };
}
