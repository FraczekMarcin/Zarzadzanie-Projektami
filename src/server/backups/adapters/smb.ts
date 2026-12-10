import { spawn, SpawnOptions } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  AdapterExecutionContext,
  BackupAdapter,
  BackupAdapterTestResult,
  BackupAdapterUploadResult,
  DecryptedTargetConfig,
  SmbProtocol,
} from '../types.js';
import { isManagedBackupFilename, scrubSecretsFromText } from '../validation.js';

export const SAMBA_RUNTIME_DIR = '/tmp/samba';

function sanitizeIdFragment(id: string): string {
  return String(id || 'target').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
}

export interface SmbSpawnRequest {
  args: string[];
  command: string;
  timeoutMs: number;
  secrets: string[];
}

export interface SmbExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type SmbSpawnRunner = (
  binary: string,
  args: string[],
  options: SpawnOptions,
  timeoutMs: number,
  secrets: string[]
) => Promise<SmbExecResult>;

export function buildSmbClientArgs(options: {
  host: string;
  share: string;
  smbProtocol?: SmbProtocol;
  authFilePath: string;
  subdirectory?: string;
  smbCommand: string;
  runtimeDir?: string;
}): string[] {
  const runtimeDir = options.runtimeDir || SAMBA_RUNTIME_DIR;
  const protocol = options.smbProtocol === 'SMB2' ? 'SMB2' : 'SMB3';
  const args: string[] = [
    `//${options.host}/${options.share}`,
    '-s',
    '/dev/null',
    `--option=lock directory=${runtimeDir}`,
    `--option=state directory=${runtimeDir}`,
    `--option=cache directory=${runtimeDir}`,
    `--option=private dir=${runtimeDir}`,
    '-m',
    protocol,
    '-A',
    options.authFilePath,
  ];

  const subdir = (options.subdirectory || '').trim().replace(/^\/+|\/+$/g, '');
  if (subdir) {
    args.push('-D', subdir);
  }

  args.push('-c', options.smbCommand);
  return args;
}

export function buildSmbAuthFileContent(target: DecryptedTargetConfig): string {
  const lines = [`username = ${target.user || ''}`, `password = ${target.password || ''}`];
  if (target.domain && target.domain.trim()) {
    lines.push(`domain = ${target.domain.trim()}`);
  }
  return lines.join('\n') + '\n';
}

export function parseSmbLsManagedFiles(
  stdout: string
): Array<{ name: string; mtimeMs: number }> {
  const results: Array<{ name: string; mtimeMs: number }> = [];
  const lines = String(stdout || '').split(/\r?\n/);

  for (const line of lines) {
    // Format wiersza smbclient ls: "  app_state_2026-12-10_030000.json.gz      A   12345  Thu Dec 10 03:00:00 2026"
    const match = line.match(/^\s+(app_state_[^\s]+\.json\.gz(?:\.enc)?)\s+[A-Z]*\s+\d+\s+(.+?)\s*$/);
    if (!match) continue;
    const filename = match[1];
    if (!isManagedBackupFilename(filename)) continue;
    const parsedTime = Date.parse(match[2]);
    results.push({
      name: filename,
      mtimeMs: Number.isFinite(parsedTime) ? parsedTime : 0,
    });
  }

  return results;
}

async function defaultSpawnRunner(
  binary: string,
  args: string[],
  options: SpawnOptions,
  timeoutMs: number,
  secrets: string[]
): Promise<SmbExecResult> {
  return await new Promise<SmbExecResult>((resolve, reject) => {
    const child = spawn(binary, args, {
      ...options,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        const err: any = new Error(
          `Przekroczono limit czasu połączenia (${Math.round(timeoutMs / 1000)} s) z udziałem SMB.`
        );
        err.code = 'ETIMEDOUT';
        finishError(err);
      }, timeoutMs);
      timer.unref?.();
    }

    child.stdout?.on('data', (chunk) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on('data', (chunk) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    child.on('error', (err) => {
      finishError(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const stdout = scrubSecretsFromText(Buffer.concat(stdoutChunks).toString('utf8'), secrets);
      const stderr = scrubSecretsFromText(Buffer.concat(stderrChunks).toString('utf8'), secrets);
      resolve({ exitCode: code, stdout, stderr });
    });
  });
}

export function createSmbAdapter(options?: {
  spawnRunner?: SmbSpawnRunner;
  runtimeDir?: string;
}): BackupAdapter {
  const spawnRunner = options?.spawnRunner ?? defaultSpawnRunner;
  const runtimeDir = options?.runtimeDir ?? SAMBA_RUNTIME_DIR;

  async function runSmbCommand(
    target: DecryptedTargetConfig,
    smbCommand: string,
    timeoutMs: number
  ): Promise<SmbExecResult> {
    if (!target.host || !target.share) {
      throw new Error('Brak konfiguracji hosta lub udziału SMB.');
    }

    await fs.promises.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const tmpBase = os.tmpdir();
    const authFilePath = path.join(
      tmpBase,
      `.zp-smb-auth-${sanitizeIdFragment(target.id)}-${process.pid}-${Date.now()}-${crypto
        .randomBytes(4)
        .toString('hex')}`
    );

    const secrets = [target.password || ''].filter(Boolean);
    const authContent = buildSmbAuthFileContent(target);

    let handle: fs.promises.FileHandle | null = null;
    try {
      handle = await fs.promises.open(authFilePath, 'w', 0o600);
      await handle.writeFile(authContent, 'utf8');
      await handle.chmod(0o600);
      await handle.close();
      handle = null;

      const args = buildSmbClientArgs({
        host: target.host,
        share: target.share,
        smbProtocol: target.smbProtocol,
        authFilePath,
        subdirectory: target.subdirectory,
        smbCommand,
        runtimeDir,
      });

      const res = await spawnRunner(
        'smbclient',
        args,
        {
          shell: false,
          env: {
            ...process.env,
            HOME: runtimeDir,
            TMPDIR: tmpBase,
          },
        },
        timeoutMs,
        secrets
      );

      if (res.exitCode !== 0) {
        const combined = scrubSecretsFromText(`${res.stderr}\n${res.stdout}`, secrets);
        throw new Error(combined || `Polecenie smbclient zakończyło się kodem błędu ${res.exitCode}.`);
      }

      return res;
    } finally {
      if (handle) {
        await handle.close().catch(() => {});
      }
      await fs.promises.unlink(authFilePath).catch(() => {});
    }
  }

  const test = async (
    target: DecryptedTargetConfig,
    context: AdapterExecutionContext
  ): Promise<BackupAdapterTestResult> => {
    const start = Date.now();
    const tmpBase = os.tmpdir();
    const unique = `${sanitizeIdFragment(target.id)}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const remoteTestName = `.zp-write-test-${unique}.tmp`;
    const localSrc = path.join(tmpBase, `.zp-smb-src-${unique}.tmp`);
    const localVerify = path.join(tmpBase, `.zp-smb-ver-${unique}.tmp`);
    const payload = `zp-smb-test:${crypto.randomBytes(16).toString('hex')}`;

    try {
      await fs.promises.writeFile(localSrc, payload, { encoding: 'utf8', mode: 0o600 });
      const smbCmd = `put "${localSrc}" "${remoteTestName}"; get "${remoteTestName}" "${localVerify}"; del "${remoteTestName}"`;
      await runSmbCommand(target, smbCmd, context.timeoutMs);

      const verifyText = await fs.promises.readFile(localVerify, 'utf8');
      if (verifyText !== payload) {
        throw new Error('Weryfikacja odczytu pliku testowego z udziału SMB nie powiodła się.');
      }

      return {
        ok: true,
        durationMs: Date.now() - start,
        message: 'Pomyślnie przetestowano połączenie SMB (Samba) oraz zapis i odczyt pliku.',
      };
    } catch (err) {
      // Spróbuj posprzątać zdalny plik testowy na wypadek błędu pomiędzy put a del
      await runSmbCommand(target, `del "${remoteTestName}"`, Math.min(context.timeoutMs, 5000)).catch(
        () => {}
      );
      throw err;
    } finally {
      await fs.promises.unlink(localSrc).catch(() => {});
      await fs.promises.unlink(localVerify).catch(() => {});
    }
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

    const tmpRemoteName = `.zp-tmp-${path.basename(remoteFilename)}.${Date.now()}.tmp`;
    try {
      const cmd = `put "${localFilePath}" "${tmpRemoteName}"; rename "${tmpRemoteName}" "${remoteFilename}"`;
      await runSmbCommand(target, cmd, context.timeoutMs);
    } catch (err) {
      await runSmbCommand(
        target,
        `del "${tmpRemoteName}"`,
        Math.min(context.timeoutMs, 5000)
      ).catch(() => {});
      throw err;
    }

    return {
      sizeBytes: st.size,
      durationMs: Date.now() - start,
    };
  };

  const prune = async (
    target: DecryptedTargetConfig,
    retentionCount: number,
    context: AdapterExecutionContext
  ): Promise<number> => {
    const lsRes = await runSmbCommand(target, 'ls', context.timeoutMs);
    const managed = parseSmbLsManagedFiles(lsRes.stdout);

    managed.sort((a, b) => {
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return b.name.localeCompare(a.name);
    });

    const keep = Math.max(1, retentionCount);
    const toDelete = managed.slice(keep);
    if (toDelete.length === 0) return 0;

    // Usuwamy w bezpiecznych partiach po 20 plików
    let deleted = 0;
    for (let i = 0; i < toDelete.length; i += 20) {
      const chunk = toDelete.slice(i, i + 20);
      const delCmd = chunk.map((f) => `del "${f.name}"`).join('; ');
      await runSmbCommand(target, delCmd, context.timeoutMs);
      deleted += chunk.length;
    }
    return deleted;
  };

  return { test, upload, prune };
}
