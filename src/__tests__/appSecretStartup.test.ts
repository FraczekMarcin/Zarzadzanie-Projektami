import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { resolveServerConfig } from '../server/config.js';
import { createApp } from '../../server.js';
import { logger } from '../server/logger.js';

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

    const child = spawn(process.execPath, [TSX_CLI, SERVER_TS], {
      cwd: dataDir, // pusty katalog bez .env, aby dotenv/config nie nadpisał APP_SECRET
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    child.stdout?.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Serwer nie zakończył się w czasie (output:\n${output})`));
    }, 15000);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, output });
    });
  });
}

describe('P89: wymóg APP_SECRET w produkcji i obsługa .dev_app_secret', () => {
  const tempDirs: string[] = [];
  const origAppSecret = process.env.APP_SECRET;
  const origNodeEnv = process.env.NODE_ENV;

  function mkTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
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

  it('start bez APP_SECRET w produkcji: proces kończy się kodem 1 dla braku, pustej wartości i "abc", bez tworzenia .dev_app_secret', async () => {
    for (const [label, secretVal] of [
      ['brak', undefined],
      ['puste', ''],
      ['krotkie', 'abc'],
    ] as const) {
      const dir = mkTempDir(`zp-p89-proc-${label}-`);
      const res = await runServerExpectExit({ APP_SECRET: secretVal }, dir);
      expect(res.code, `Przypadek "${label}" powinien zakończyć się kodem 1`).toBe(1);
      expect(res.output).toContain('APP_SECRET');
      expect(res.output).toMatch(/Niepoprawna wartość APP_SECRET/);
      expect(fs.existsSync(path.join(dir, '.dev_app_secret'))).toBe(false);
    }
  }, 45000);

  it('start z poprawnym APP_SECRET w produkcji: proces startuje, odpowiada na /api/health i ostrzega o pozostawionym .dev_app_secret', async () => {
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

    const child = spawn(process.execPath, [TSX_CLI, SERVER_TS], {
      cwd: dir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    child.stdout?.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });

    try {
      const deadline = Date.now() + 15000;
      let healthy = false;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          throw new Error(`Serwer niespodziewanie zakończył się kodem ${child.exitCode}:\n${output}`);
        }
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/health`);
          if (r.ok) {
            healthy = true;
            break;
          }
        } catch {
          // serwer jeszcze wstaje
        }
        await new Promise((r) => setTimeout(r, 150));
      }

      expect(healthy, `Brak odpowiedzi /api/health. Logi:\n${output}`).toBe(true);
      expect(output).toContain('.dev_app_secret');
      expect(output).toContain('można usunąć');
      expect(fs.existsSync(devFile)).toBe(true);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 5000);
          child.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    }
  }, 30000);
});
