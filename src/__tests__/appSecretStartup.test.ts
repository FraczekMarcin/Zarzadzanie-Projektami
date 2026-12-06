import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { resolveServerConfig } from '../server/config.js';
import { createApp } from '../../server.js';
import { logger } from '../server/logger.js';

const HEALTH_TIMEOUT_MS = 30_000;
const HEALTH_POLL_INTERVAL_MS = 200;
const EXPECT_EXIT_TIMEOUT_MS = 30_000;
const PROCESS_TEST_TIMEOUT_MS = 60_000;
const SIGKILL_GRACE_MS = 2_000;

async function terminateChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(hardTimer);
      resolve();
    };

    child.once('exit', finish);
    child.once('close', finish);

    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }

    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          finish();
        }
      }
    }, SIGKILL_GRACE_MS);

    const hardTimer = setTimeout(finish, SIGKILL_GRACE_MS + 1_000);
  });
}

const VALID_APP_SECRET = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const REPO_ROOT = process.cwd();
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const SERVER_TS = path.join(REPO_ROOT, 'server.ts');

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Nie udało się przydzielić wolnego portu')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

describe('P89: wymóg APP_SECRET w produkcji i obsługa .dev_app_secret', () => {
  const tempDirs: string[] = [];
  const activeChildren = new Set<ChildProcess>();
  const origAppSecret = process.env.APP_SECRET;
  const origNodeEnv = process.env.NODE_ENV;

  function mkTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function spawnTrackedServer(
    env: NodeJS.ProcessEnv,
    cwd: string
  ): { child: ChildProcess; getOutput: () => string } {
    const child = spawn(process.execPath, [TSX_CLI, SERVER_TS], {
      cwd, // pusty katalog bez .env, aby dotenv/config nie nadpisał APP_SECRET
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChildren.add(child);
    child.once('exit', () => {
      activeChildren.delete(child);
    });

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    const getOutput = () => {
      const parts: string[] = [];
      if (stdout.trim()) parts.push(`[stdout]\n${stdout}`);
      if (stderr.trim()) parts.push(`[stderr]\n${stderr}`);
      return parts.length > 0 ? parts.join('\n') : '(brak wyjścia procesu)';
    };

    return { child, getOutput };
  }

  function runServerExpectExit(
    envOverrides: Record<string, string | undefined>,
    dataDir: string
  ): Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }> {
    return new Promise((resolve, reject) => {
      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      delete childEnv.APP_SECRET;
      childEnv.NODE_ENV = 'production';
      childEnv.DATA_DIR = dataDir;
      childEnv.HOST = '127.0.0.1';
      childEnv.PORT = '0';
      for (const [k, v] of Object.entries(envOverrides)) {
        if (v === undefined) delete childEnv[k];
        else childEnv[k] = v;
      }

      const { child, getOutput } = spawnTrackedServer(childEnv, dataDir);
      const startedAt = Date.now();

      const timer = setTimeout(() => {
        void terminateChildProcess(child).finally(() => {
          reject(
            new Error(
              `Serwer nie zakończył się w czasie ${EXPECT_EXIT_TIMEOUT_MS} ms (upłynęło ${Date.now() - startedAt} ms).\nPełny log procesu:\n${getOutput()}`
            )
          );
        });
      }, EXPECT_EXIT_TIMEOUT_MS);

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(
          new Error(
            `Błąd uruchomienia procesu serwera: ${err.message}\nPełny log procesu:\n${getOutput()}`
          )
        );
      });
      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, output: getOutput() });
      });
    });
  }

  afterEach(async () => {
    const childrenToStop = Array.from(activeChildren);
    await Promise.all(childrenToStop.map((child) => terminateChildProcess(child)));
    activeChildren.clear();

    vi.restoreAllMocks();
    if (origAppSecret === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = origAppSecret;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolveServerConfig odrzuca brak, pusty i zbyt krótki APP_SECRET w produkcji (także przy isDirectRun: true) i nie tworzy .dev_app_secret', () => {
    const dir = mkTempDir('zp-p89-cfg-');
    delete process.env.APP_SECRET;
    process.env.NODE_ENV = 'production';
    const errSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

    expect(() =>
      resolveServerConfig({ dataDir: dir, isProduction: true, isDirectRun: true })
    ).toThrow(/Niepoprawna wartość APP_SECRET: Brak klucza APP_SECRET/);

    expect(() =>
      resolveServerConfig({ dataDir: dir, isProduction: true, isDirectRun: true, appSecret: '' })
    ).toThrow(/Niepoprawna wartość APP_SECRET: Klucz APP_SECRET nie może być pusty/);

    expect(() =>
      resolveServerConfig({ dataDir: dir, isProduction: true, isDirectRun: true, appSecret: '   ' })
    ).toThrow(/Niepoprawna wartość APP_SECRET: Klucz APP_SECRET nie może być pusty/);

    expect(() =>
      resolveServerConfig({ dataDir: dir, isProduction: true, isDirectRun: true, appSecret: 'abc' })
    ).toThrow(/Niepoprawna wartość APP_SECRET: Klucz APP_SECRET jest zbyt krótki/);

    expect(() =>
      resolveServerConfig({
        dataDir: dir,
        isProduction: true,
        isDirectRun: true,
        appSecret: 'changeme_0123456789abcdef0123456789abcdef',
      })
    ).toThrow(/wartością przykładową/);

    expect(errSpy).toHaveBeenCalled();
    expect(fs.existsSync(path.join(dir, '.dev_app_secret'))).toBe(false);
  });

  it('w produkcji z poprawnym APP_SECRET i istniejącym .dev_app_secret używa wyłącznie APP_SECRET, nie usuwa pliku i loguje ostrzeżenie', async () => {
    const dir = mkTempDir('zp-p89-warn-');
    const devFile = path.join(dir, '.dev_app_secret');
    const oldDevSecret = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
    fs.writeFileSync(devFile, `${oldDevSecret}\n`, { encoding: 'utf8', mode: 0o600 });

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const cfg = resolveServerConfig({
      dataDir: dir,
      isProduction: true,
      isDirectRun: true,
      appSecret: VALID_APP_SECRET,
    });
    expect(cfg.effectiveAppSecret).toBe(VALID_APP_SECRET);
    expect(cfg.appSecretSource).toBe('option');
    expect(cfg.devAppSecretNeedsPersist).toBe(false);
    expect(fs.existsSync(devFile)).toBe(true);
    expect(fs.readFileSync(devFile, 'utf8').trim()).toBe(oldDevSecret);

    const warnMessages = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(
      warnMessages.some(
        (m) =>
          m.includes('.dev_app_secret') &&
          m.includes('można usunąć') &&
          m.includes('szyfrowane')
      )
    ).toBe(true);

    // Pełny createApp również uruchamia się poprawnie i nie nadpisuje / nie usuwa .dev_app_secret
    const instance = await createApp({
      dataDir: dir,
      isProduction: true,
      appSecret: VALID_APP_SECRET,
      port: 0,
      enableVite: false,
      googleSyncDisableTimers: true,
      backupWatchDisableTimers: true,
      diskWatchDisableTimers: true,
      trashCleanupDisableTimers: true,
      remindersDisableTimers: true,
      weeklySummaryDisableTimers: true,
      tenderRemindersDisableTimers: true,
      contractorRemindersDisableTimers: true,
      trustedDevicesDisableTimers: true,
    });
    await instance.close();
    expect(fs.existsSync(devFile)).toBe(true);
    expect(fs.readFileSync(devFile, 'utf8').trim()).toBe(oldDevSecret);
  });

  it('w trybie deweloperskim (NODE_ENV !== production) nadal generuje i utrwala .dev_app_secret', async () => {
    const dir = mkTempDir('zp-p89-dev-');
    delete process.env.APP_SECRET;
    process.env.NODE_ENV = 'development';

    const instance = await createApp({
      dataDir: dir,
      isProduction: false,
      isDirectRun: true,
      port: 0,
      enableVite: false,
      googleSyncDisableTimers: true,
      backupWatchDisableTimers: true,
      diskWatchDisableTimers: true,
      trashCleanupDisableTimers: true,
      remindersDisableTimers: true,
      weeklySummaryDisableTimers: true,
      tenderRemindersDisableTimers: true,
      contractorRemindersDisableTimers: true,
      trustedDevicesDisableTimers: true,
    });
    await instance.close();

    const devFile = path.join(dir, '.dev_app_secret');
    expect(fs.existsSync(devFile)).toBe(true);
    const saved = fs.readFileSync(devFile, 'utf8').trim();
    expect(saved).toMatch(/^[0-9a-f]{64}$/);
  });

  it(
    'start bez APP_SECRET w produkcji: proces kończy się kodem 1 dla braku, pustej wartości i "abc", bez tworzenia .dev_app_secret',
    async () => {
      for (const [label, secretVal] of [
        ['brak', undefined],
        ['puste', ''],
        ['krotkie', 'abc'],
      ] as const) {
        const dir = mkTempDir(`zp-p89-proc-${label}-`);
        const res = await runServerExpectExit({ APP_SECRET: secretVal }, dir);
        expect(
          res.code,
          `Przypadek "${label}" powinien zakończyć się kodem 1 (signal=${String(res.signal)}).\nPełny log procesu:\n${res.output}`
        ).toBe(1);
        expect(res.output, `Brak komunikatu APP_SECRET dla "${label}".\nPełny log procesu:\n${res.output}`).toContain(
          'APP_SECRET'
        );
        expect(
          res.output,
          `Brak polskiego komunikatu błędu dla "${label}".\nPełny log procesu:\n${res.output}`
        ).toMatch(/Niepoprawna wartość APP_SECRET/);
        expect(fs.existsSync(path.join(dir, '.dev_app_secret'))).toBe(false);
      }
    },
    PROCESS_TEST_TIMEOUT_MS
  );

  it(
    'start z poprawnym APP_SECRET w produkcji: proces startuje, odpowiada na /api/health i ostrzega o pozostawionym .dev_app_secret',
    async () => {
      const dir = mkTempDir('zp-p89-proc-ok-');
      const devFile = path.join(dir, '.dev_app_secret');
      fs.writeFileSync(
        devFile,
        'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\n',
        { encoding: 'utf8', mode: 0o600 }
      );
      const port = await getFreePort();

      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: 'production',
        DATA_DIR: dir,
        APP_SECRET: VALID_APP_SECRET,
        HOST: '127.0.0.1',
        PORT: String(port),
      };

      const { child, getOutput } = spawnTrackedServer(childEnv, dir);
      const startedAt = Date.now();
      let lastFetchError = '';

      try {
        const deadline = startedAt + HEALTH_TIMEOUT_MS;
        let healthy = false;
        while (Date.now() < deadline) {
          if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error(
              `Serwer niespodziewanie zakończył się (code=${String(child.exitCode)}, signal=${String(child.signalCode)}) po ${Date.now() - startedAt} ms.\nPełny log procesu:\n${getOutput()}`
            );
          }
          try {
            const r = await fetch(`http://127.0.0.1:${port}/api/health`);
            if (r.ok) {
              healthy = true;
              break;
            }
            lastFetchError = `HTTP ${r.status}`;
          } catch (err) {
            lastFetchError = err instanceof Error ? err.message : String(err);
          }
          await new Promise((r) => setTimeout(r, HEALTH_POLL_INTERVAL_MS));
        }

        const fullLog = getOutput();
        expect(
          healthy,
          `Brak odpowiedzi /api/health w ciągu ${HEALTH_TIMEOUT_MS} ms (ostatni błąd: ${lastFetchError || 'brak'}).\nPełny log procesu:\n${fullLog}`
        ).toBe(true);
        expect(fullLog, `Brak wzmianki o .dev_app_secret w logu.\nPełny log procesu:\n${fullLog}`).toContain(
          '.dev_app_secret'
        );
        expect(fullLog, `Brak ostrzeżenia „można usunąć” w logu.\nPełny log procesu:\n${fullLog}`).toContain(
          'można usunąć'
        );
        expect(fs.existsSync(devFile)).toBe(true);
      } finally {
        await terminateChildProcess(child);
      }
    },
    PROCESS_TEST_TIMEOUT_MS
  );
});
