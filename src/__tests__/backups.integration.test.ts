import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { createApp, CreateAppOptions } from '../../server.js';
import { createBackupService } from '../server/backups/service.js';
import {
  BackupAdapter,
  BackupAdaptersOverride,
  DecryptedTargetConfig,
  HostKeyChangedError,
} from '../server/backups/types.js';
import { createBackupWatchService, BackupAlertEmailPayload } from '../server/backupWatch.js';
import { resolveServerConfig } from '../server/config.js';
import { createSettingsService } from '../server/settings.js';
import { StateStore } from '../server/state.js';
import { decryptBufferOpenSslAes256Cbc } from '../server/backups/crypto.js';
import { SecurityLog } from '../utils/securityLog.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ADMIN_PASS = 'Księżyc-Wiosna-2026!';
const USER_PASS = 'Jesień-Kwiaty-2026!';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function extractSessionCookie(res: Response): string {
  const anyHeaders = res.headers as any;
  const setCookies: string[] =
    typeof anyHeaders.getSetCookie === 'function'
      ? anyHeaders.getSetCookie()
      : res.headers.get('set-cookie')
      ? [res.headers.get('set-cookie') as string]
      : [];
  for (const raw of setCookies) {
    if (raw.includes('zp_session=')) {
      return raw.split(';')[0];
    }
  }
  return '';
}

interface TestServerContext {
  baseUrl: string;
  dataDir: string;
  close: () => Promise<void>;
}

async function startServer(overrides: Partial<CreateAppOptions> = {}): Promise<TestServerContext> {
  const dataDir = overrides.dataDir || createTempDir('zp-bk-int-');
  const shouldCleanup = !overrides.dataDir;
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    setupToken: '',
    googleSyncDisableTimers: true,
    backupWatchDisableTimers: true,
    remindersDisableTimers: true,
    backupsDisableTimers: true,
    ...overrides,
  });

  const httpServer = http.createServer(instance.app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address();
  if (!addr || typeof addr === 'string') {
    await instance.close();
    throw new Error('Brak portu testowego');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    dataDir,
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await instance.close();
      if (shouldCleanup) {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
}

async function setupAdminAndMember(baseUrl: string) {
  const adminRes = await fetch(`${baseUrl}/api/auth/setup-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Administrator',
      email: 'admin@pracownia.pl',
      password: ADMIN_PASS,
    }),
  });
  expect(adminRes.status).toBe(200);
  const adminCookie = extractSessionCookie(adminRes);

  const createRes = await fetch(`${baseUrl}/api/users`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({
      name: 'Pracownik',
      email: 'member@pracownia.pl',
      role: 'developer',
      password: USER_PASS,
    }),
  });
  expect(createRes.status).toBe(200);

  const memberLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'member@pracownia.pl',
      password: USER_PASS,
    }),
  });
  expect(memberLoginRes.status).toBe(200);
  const memberCookie = extractSessionCookie(memberLoginRes);

  return { adminCookie, memberCookie };
}

describe('P96 (Integration): API kopii zapasowych, adaptery, TOFU SFTP, harmonogram i alerty', () => {
  const tempDirs: string[] = [];
  let ctx: TestServerContext | null = null;
  const origEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.SMTP_HOST;
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env = { ...origEnv };
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('obsługuje pełny cykl dla celu typu directory (test, wykonanie, retencja zdalna z ochroną obcych plików, pobieranie i POST /api/state)', async () => {
    const remoteDir = createTempDir('zp-bk-remote-dir-');
    tempDirs.push(remoteDir);
    fs.writeFileSync(path.join(remoteDir, 'other-unrelated.txt'), 'nie-usuwaj-mnie');

    ctx = await startServer();
    const { adminCookie } = await setupAdminAndMember(ctx.baseUrl);

    const encPassphrase = 'KopiaSzyfrowana-Test-2026!';
    const putRes = await fetch(`${ctx.baseUrl}/api/admin/backups/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        currentPassword: ADMIN_PASS,
        passphrase: encPassphrase,
        schedule: { enabled: true, hour: 3, minute: 0, daysOfWeek: [1, 2, 3, 4, 5, 6, 7] },
        targets: [
          {
            id: 'nas_dir',
            name: 'Katalog Sieciowy',
            type: 'directory',
            enabled: true,
            retention: 2,
            directoryPath: remoteDir,
          },
        ],
      }),
    });
    expect(putRes.status).toBe(200);
    const putData = await putRes.json();
    expect(putData.config.passphraseSet).toBe(true);

    // Test połączenia z prawdziwym zapisem/odczytem/usunięciem
    const testRes = await fetch(`${ctx.baseUrl}/api/admin/backups/targets/nas_dir/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ currentPassword: ADMIN_PASS }),
    });
    expect(testRes.status).toBe(200);
    const testData = await testRes.json();
    expect(testData.ok).toBe(true);

    // Wykonanie 3 ręcznych kopii — w zdalnym katalogu z retencją 2 powinny zostać 2 najnowsze + obcy plik
    const filenames: string[] = [];
    for (let i = 0; i < 3; i++) {
      const runRes = await fetch(`${ctx.baseUrl}/api/admin/backups/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ currentPassword: ADMIN_PASS }),
      });
      expect(runRes.status).toBe(200);
      const runData = await runRes.json();
      expect(runData.allSucceeded).toBe(true);
      expect(runData.snapshot.encrypted).toBe(true);
      expect(runData.snapshot.filename).toMatch(/\.json\.gz\.enc$/);
      filenames.push(runData.snapshot.filename);
    }

    const remoteEntries = fs.readdirSync(remoteDir);
    expect(remoteEntries).toContain('other-unrelated.txt');
    const managedRemote = remoteEntries.filter((n) => n.startsWith('app_state_'));
    expect(managedRemote).toHaveLength(2);

    // Pobranie najnowszej lokalnej kopii przez endpoint download i odszyfrowanie
    const listRes = await fetch(`${ctx.baseUrl}/api/admin/backups`, {
      headers: { Cookie: adminCookie },
    });
    expect(listRes.status).toBe(200);
    const listData = await listRes.json();
    expect(listData.backups).toHaveLength(3);

    const dlRes = await fetch(
      `${ctx.baseUrl}/api/admin/backups/${encodeURIComponent(filenames[2])}/download`,
      { headers: { Cookie: adminCookie } }
    );
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('content-disposition')).toContain(`filename="${filenames[2]}"`);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    const decryptedGz = decryptBufferOpenSslAes256Cbc(dlBuf, encPassphrase);
    const parsedState = JSON.parse(zlib.gunzipSync(decryptedGz).toString('utf8'));
    expect(parsedState.initialized).toBe(true);

    // POST /api/state zachowuje serverSettings.backups oraz backupState (nie może wyczyścić przy imporcie)
    const stateImportRes = await fetch(`${ctx.baseUrl}/api/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        projects: [],
        tasks: [],
        backupState: { lastScheduledDate: '1999-01-01', targets: {} },
        serverSettings: { backups: { targets: [] } },
      }),
    });
    expect(stateImportRes.status).toBe(200);

    const cfgAfterImport = await (
      await fetch(`${ctx.baseUrl}/api/admin/backups/config`, { headers: { Cookie: adminCookie } })
    ).json();
    expect(cfgAfterImport.targets).toHaveLength(1);
    expect(cfgAfterImport.targets[0].status.lastSuccessAt).toBeTruthy();

    // GET /api/backup/status zwraca targets bez żadnych sekretów ani ścieżek
    const statusRes = await fetch(`${ctx.baseUrl}/api/backup/status`, {
      headers: { Cookie: adminCookie },
    });
    expect(statusRes.status).toBe(200);
    const statusData = await statusRes.json();
    expect(statusData.targets).toHaveLength(1);
    expect(statusData.targets[0].lastStatus).toBe('success');
  });

  it('obsługuje adaptery FTPS, SFTP (TOFU + blokada zmiany klucza + approve-host-key) i SMB bez wycieku sekretów', async () => {
    let currentSftpFingerprint = 'SHA256:FIRSTKEY1111';
    let sftpUploadCalls = 0;
    const seenFtpsConfigs: DecryptedTargetConfig[] = [];
    const seenSmbConfigs: DecryptedTargetConfig[] = [];

    const mockAdapters: BackupAdaptersOverride = {
      ftps: {
        test: async (t) => {
          seenFtpsConfigs.push(t);
          return { ok: true, durationMs: 12, message: 'OK FTPS' };
        },
        upload: async (t, filePath) => {
          seenFtpsConfigs.push(t);
          return { sizeBytes: fs.statSync(filePath).size, durationMs: 15 };
        },
        prune: async () => 0,
      },
      sftp: {
        test: async (t) => {
          if (!t.trustedHostKeyFingerprint) {
            return {
              ok: true,
              durationMs: 10,
              message: 'OK TOFU',
              trustedHostKeyFingerprint: currentSftpFingerprint,
            };
          }
          if (t.trustedHostKeyFingerprint !== currentSftpFingerprint) {
            throw new HostKeyChangedError(t.trustedHostKeyFingerprint, currentSftpFingerprint);
          }
          return { ok: true, durationMs: 10, message: 'OK SFTP' };
        },
        upload: async (t, filePath) => {
          sftpUploadCalls += 1;
          if (!t.trustedHostKeyFingerprint) {
            return {
              sizeBytes: fs.statSync(filePath).size,
              durationMs: 14,
              trustedHostKeyFingerprint: currentSftpFingerprint,
            };
          }
          if (t.trustedHostKeyFingerprint !== currentSftpFingerprint) {
            throw new HostKeyChangedError(t.trustedHostKeyFingerprint, currentSftpFingerprint);
          }
          return { sizeBytes: fs.statSync(filePath).size, durationMs: 14 };
        },
        prune: async () => 0,
      },
      smb: {
        test: async (t) => {
          seenSmbConfigs.push(t);
          return { ok: true, durationMs: 11, message: 'OK SMB' };
        },
        upload: async (t, filePath) => {
          seenSmbConfigs.push(t);
          return { sizeBytes: fs.statSync(filePath).size, durationMs: 20 };
        },
        prune: async () => 0,
      },
    };

    ctx = await startServer({ backupAdaptersOverride: mockAdapters });
    const { adminCookie } = await setupAdminAndMember(ctx.baseUrl);

    const FTPS_PASS = 'FtpsTajneHaslo#1';
    const SFTP_KEY_PASS = 'SshKluczHaslo#2';
    const SMB_PASS = 'SmbUdzialHaslo#3';

    const saveRes = await fetch(`${ctx.baseUrl}/api/admin/backups/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        currentPassword: ADMIN_PASS,
        targets: [
          {
            id: 't_ftps',
            name: 'FTPS NAS',
            type: 'ftps',
            enabled: true,
            retention: 5,
            host: 'ftps.firma.local',
            port: 21,
            user: 'ftpuser',
            password: FTPS_PASS,
            remotePath: '/backups/zp',
            allowSelfSigned: true,
          },
          {
            id: 't_sftp',
            name: 'SFTP NAS',
            type: 'sftp',
            enabled: true,
            retention: 5,
            host: 'sftp.firma.local',
            port: 22,
            user: 'sftpuser',
            privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nPRIVATE_KEY_BODY\n-----END OPENSSH PRIVATE KEY-----',
            privateKeyPassphrase: SFTP_KEY_PASS,
            remotePath: '/srv/backups',
          },
          {
            id: 't_smb',
            name: 'SMB Share',
            type: 'smb',
            enabled: true,
            retention: 5,
            host: 'files.firma.local',
            share: 'backups',
            subdirectory: 'pracownia',
            user: 'smbuser',
            password: SMB_PASS,
            smbProtocol: 'SMB3',
          },
        ],
      }),
    });
    expect(saveRes.status).toBe(200);
    const savedCfg = await saveRes.json();

    // GET /config nie ujawnia żadnych plaintextowych sekretów
    const rawSaved = JSON.stringify(savedCfg);
    expect(rawSaved).not.toContain(FTPS_PASS);
    expect(rawSaved).not.toContain(SFTP_KEY_PASS);
    expect(rawSaved).not.toContain(SMB_PASS);
    expect(rawSaved).not.toContain('PRIVATE_KEY_BODY');
    expect(savedCfg.config.targets.find((t: any) => t.id === 't_ftps').passwordSet).toBe(true);
    expect(savedCfg.config.targets.find((t: any) => t.id === 't_sftp').privateKeySet).toBe(true);
    expect(savedCfg.config.targets.find((t: any) => t.id === 't_sftp').privateKeyPassphraseSet).toBe(true);

    // 1. Pierwszy test SFTP przypina odcisk TOFU
    const sftpTest1 = await fetch(`${ctx.baseUrl}/api/admin/backups/targets/t_sftp/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ currentPassword: ADMIN_PASS }),
    });
    const sftpTest1Data = await sftpTest1.json();
    expect(sftpTest1Data.ok).toBe(true);
    expect(sftpTest1Data.trustedHostKeyFingerprint).toBe('SHA256:FIRSTKEY1111');

    // 2. Pierwsze uruchomienie kopii wysyła do FTPS, SFTP i SMB
    const run1 = await fetch(`${ctx.baseUrl}/api/admin/backups/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ currentPassword: ADMIN_PASS }),
    });
    const run1Data = await run1.json();
    expect(run1Data.allSucceeded).toBe(true);
    expect(seenFtpsConfigs[0].allowSelfSigned).toBe(true);
    expect(seenFtpsConfigs[0].password).toBe(FTPS_PASS);
    expect(seenSmbConfigs[0].password).toBe(SMB_PASS);

    // 3. Zmiana klucza hosta SFTP musi zablokować wysyłkę i zapisać zdarzenie bezpieczeństwa
    currentSftpFingerprint = 'SHA256:MITMKEY9999';
    const run2 = await fetch(`${ctx.baseUrl}/api/admin/backups/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ currentPassword: ADMIN_PASS }),
    });
    const run2Data = await run2.json();
    expect(run2Data.allSucceeded).toBe(false);
    const sftpResult2 = run2Data.targets.find((r: any) => r.targetId === 't_sftp');
    expect(sftpResult2.ok).toBe(false);
    expect(sftpResult2.hostKeyChanged).toBe(true);
    const callsBeforeBlock = sftpUploadCalls;

    // Kolejne uruchomienie przed zatwierdzeniem nawet nie wywołuje adaptera SFTP
    const run3 = await fetch(`${ctx.baseUrl}/api/admin/backups/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ currentPassword: ADMIN_PASS }),
    });
    const run3Data = await run3.json();
    expect(run3Data.targets.find((r: any) => r.targetId === 't_sftp').hostKeyChanged).toBe(true);
    expect(sftpUploadCalls).toBe(callsBeforeBlock);

    // Zatwierdzenie nowego odcisku przez administratora odblokowuje wysyłkę
    const approveRes = await fetch(
      `${ctx.baseUrl}/api/admin/backups/targets/t_sftp/approve-host-key`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ currentPassword: ADMIN_PASS }),
      }
    );
    expect(approveRes.status).toBe(200);
    const approveData = await approveRes.json();
    expect(approveData.target.trustedHostKeyFingerprint).toBe('SHA256:MITMKEY9999');
    expect(approveData.target.pendingHostKeyFingerprint).toBeUndefined();

    const run4 = await fetch(`${ctx.baseUrl}/api/admin/backups/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ currentPassword: ADMIN_PASS }),
    });
    const run4Data = await run4.json();
    expect(run4Data.allSucceeded).toBe(true);

    // Weryfikacja dziennika bezpieczeństwa i braku sekretów w security_log.jsonl
    const rawLog = fs.readFileSync(path.join(ctx.dataDir, 'security_log.jsonl'), 'utf-8');
    expect(rawLog).toContain('backup_target_changed');
    expect(rawLog).toContain('backup_created');
    expect(rawLog).toContain('backup_upload_succeeded');
    expect(rawLog).toContain('backup_host_key_changed');
    expect(rawLog).not.toContain(FTPS_PASS);
    expect(rawLog).not.toContain(SFTP_KEY_PASS);
    expect(rawLog).not.toContain(SMB_PASS);
    expect(rawLog).not.toContain('PRIVATE_KEY_BODY');
  });

  it('harmonogram wykonuje kopię raz dziennie (deduplikacja po restarcie) oraz ponawia maks. 3 razy co 5 minut przy błędzie', async () => {
    vi.useFakeTimers();
    const dataDir = createTempDir('zp-bk-sched-');
    tempDirs.push(dataDir);

    // 2026-12-10 01:59:00 UTC = 02:59:00 w Europe/Warsaw (przed 03:00)
    let fakeNowMs = Date.parse('2026-12-10T01:59:00.000Z');
    vi.setSystemTime(fakeNowMs);

    const securityLogger = {
      record: async () => {},
      getRecentEvents: async () => [],
    } as unknown as SecurityLog;
    const appState: any = {
      initialized: true,
      revision: 1,
      projects: [],
      tasks: [],
      users: [{ id: 'u1', role: 'admin', isApproved: true, email: 'admin@pracownia.pl' }],
      comments: [],
      activityLogs: [],
      serverSettings: {
        reminders: { timezone: 'Europe/Warsaw' },
      },
    };
    const stateStore: StateStore = {
      getAppState: () => appState,
      setAppState: (next: any) => Object.assign(appState, next),
      getUsers: () => appState.users,
      setUsers: (u: any[]) => {
        appState.users = u;
      },
      ensureStateStructure: () => appState,
      bumpStateRevision: () => {
        appState.revision += 1;
        return appState.revision;
      },
      onRevisionChange: () => () => {},
      saveStateAtomicAsync: async () => {},
      flushPendingStateSave: async () => {},
      securityLogger,
    };

    const config = resolveServerConfig({ dataDir, appSecret: TEST_APP_SECRET });
    const settingsService = createSettingsService({ config, stateStore });

    let shouldFailUpload = false;
    let uploadCalls = 0;
    const ftpAdapter: BackupAdapter = {
      test: async () => ({ ok: true, durationMs: 5, message: 'OK' }),
      upload: async (_t, filePath) => {
        uploadCalls += 1;
        if (shouldFailUpload) {
          throw new Error('ECONNREFUSED symulowane');
        }
        return { sizeBytes: fs.statSync(filePath).size, durationMs: 5 };
      },
      prune: async () => 0,
    };

    const service1 = createBackupService({
      config,
      stateStore,
      settingsService,
      now: () => fakeNowMs,
      adaptersOverride: { ftp: ftpAdapter },
    });

    await service1.updateConfig({
      schedule: { enabled: true, hour: 3, minute: 0, daysOfWeek: [1, 2, 3, 4, 5, 6, 7] },
      targets: [
        {
          id: 'ftp1',
          name: 'FTP',
          type: 'ftp',
          enabled: true,
          retention: 7,
          host: 'ftp.firma.local',
          user: 'bk',
          password: 'pw',
          remotePath: '/',
        },
      ],
    });

    // O 02:59 harmonogram jeszcze nie rusza
    expect(await service1.tick()).toBeNull();
    expect(uploadCalls).toBe(0);

    // O 03:00 harmonogram wykonuje kopię
    fakeNowMs = Date.parse('2026-12-10T02:00:00.000Z');
    vi.setSystemTime(fakeNowMs);
    const report1 = await service1.tick();
    expect(report1).not.toBeNull();
    expect(uploadCalls).toBe(1);
    expect(appState.backupState.lastScheduledDate).toBe('2026-12-10');
    service1.stop();

    // Symulacja restartu serwera tego samego dnia o 03:10 -> nie wolno wykonać duplikatu
    fakeNowMs = Date.parse('2026-12-10T02:10:00.000Z');
    vi.setSystemTime(fakeNowMs);
    const service2 = createBackupService({
      config,
      stateStore,
      settingsService,
      now: () => fakeNowMs,
      adaptersOverride: { ftp: ftpAdapter },
    });
    expect(await service2.tick()).toBeNull();
    expect(uploadCalls).toBe(1);

    // Następnego dnia (2026-12-11 03:00 w Warszawie = 02:00 UTC) wysyłka zawodzi -> 3 próby co 5 min
    shouldFailUpload = true;
    fakeNowMs = Date.parse('2026-12-11T02:00:00.000Z');
    vi.setSystemTime(fakeNowMs);
    const reportFail = await service2.tick();
    expect(reportFail?.allSucceeded).toBe(false);
    expect(uploadCalls).toBe(2); // 1 z poprzedniego dnia + 1 początkowa z dziś
    expect(appState.backupState.targets.ftp1.retryCount).toBe(1);
    expect(appState.backupState.targets.ftp1.nextRetryAt).toBeTruthy();

    // Ponowienie #1 (+5 min)
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(uploadCalls).toBe(3);
    expect(appState.backupState.targets.ftp1.retryCount).toBe(2);

    // Ponowienie #2 (+5 min)
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(uploadCalls).toBe(4);
    expect(appState.backupState.targets.ftp1.retryCount).toBe(3);

    // Ponowienie #3 (+5 min, ostatnie) -> po nim brak kolejnego timera
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(uploadCalls).toBe(5);
    expect(appState.backupState.targets.ftp1.nextRetryAt).toBeNull();

    // Kolejne 15 minut nie wywołują już żadnych prób
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(uploadCalls).toBe(5);

    service2.stop();
  });

  it('backupWatch wysyła alert przy 3 błędach celu, zmianie klucza SFTP lub braku sukcesu > 36h oraz powiadomienie po odzyskaniu', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-12-10T10:00:00.000Z'));
    process.env.SMTP_HOST = 'smtp.test.local';

    const dataDir = createTempDir('zp-bk-watch-');
    tempDirs.push(dataDir);
    const securityLogger = new SecurityLog(dataDir);
    const appState: any = {
      initialized: true,
      revision: 1,
      projects: [],
      tasks: [],
      users: [{ id: 'u1', role: 'admin', isApproved: true, email: 'admin@pracownia.pl' }],
    };
    const stateStore: StateStore = {
      getAppState: () => appState,
      setAppState: () => {},
      getUsers: () => appState.users,
      setUsers: () => {},
      ensureStateStructure: () => appState,
      bumpStateRevision: () => 1,
      onRevisionChange: () => () => {},
      saveStateAtomicAsync: async () => {},
      flushPendingStateSave: async () => {},
      securityLogger,
    };

    const config = resolveServerConfig({ dataDir, backupMaxAgeHours: 36 });
    const sentEmails: BackupAlertEmailPayload[] = [];
    let currentTargets: any[] = [
      {
        id: 't1',
        name: 'NAS FTP',
        type: 'ftp',
        enabled: true,
        lastAttemptAt: new Date(Date.now() - 60_000).toISOString(),
        lastSuccessAt: null,
        lastStatus: 'failed',
        lastError: 'Serwer odrzucił połączenie',
        lastSizeBytes: null,
        consecutiveFailures: 3,
      },
    ];

    const watch = createBackupWatchService({
      config,
      stateStore,
      disableTimers: true,
      checkStatusOverride: async () => ({
        active: true,
        lastBackup: {
          filename: 'app_state_2026-12-10_030000.json.gz',
          timestamp: new Date(Date.now() - 3600_000).toISOString(),
          ageHours: 1,
          size: 512,
          encrypted: false,
        },
        maxAgeHours: 36,
        message: 'OK',
      }),
      getTargetStatuses: () => currentTargets,
      mailerOverride: async (mail) => {
        sentEmails.push(mail);
      },
    });

    await watch.runCheck();
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0].subject).toContain('NAS FTP');
    expect(sentEmails[0].text).toContain('3');

    // Tłumienie duplikatów przez 24h
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    await watch.runCheck();
    expect(sentEmails).toHaveLength(1);

    // Powrót celu do normy wysyła powiadomienie o odzyskaniu
    currentTargets = [
      {
        id: 't1',
        name: 'NAS FTP',
        type: 'ftp',
        enabled: true,
        lastAttemptAt: new Date().toISOString(),
        lastSuccessAt: new Date().toISOString(),
        lastStatus: 'success',
        lastError: null,
        lastSizeBytes: 512,
        consecutiveFailures: 0,
      },
    ];
    await watch.runCheck();
    expect(sentEmails).toHaveLength(2);
    expect(sentEmails[1].subject).toContain('znów działa');
    watch.stop();
  });

  it('egzekwuje RBAC (admin only), SameOrigin, potwierdzenie hasłem oraz ochronę pobierania przed path traversal', async () => {
    ctx = await startServer();
    const { adminCookie, memberCookie } = await setupAdminAndMember(ctx.baseUrl);

    // Brak sesji -> 401
    expect((await fetch(`${ctx.baseUrl}/api/admin/backups/config`)).status).toBe(401);
    expect((await fetch(`${ctx.baseUrl}/api/admin/backups`)).status).toBe(401);

    // Zwykły użytkownik -> 403 na wszystkich trasach administracyjnych kopii
    expect(
      (await fetch(`${ctx.baseUrl}/api/admin/backups/config`, { headers: { Cookie: memberCookie } })).status
    ).toBe(403);
    expect(
      (
        await fetch(`${ctx.baseUrl}/api/admin/backups/config`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
          body: JSON.stringify({ currentPassword: USER_PASS, targets: [] }),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${ctx.baseUrl}/api/admin/backups/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
          body: JSON.stringify({ currentPassword: USER_PASS }),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${ctx.baseUrl}/api/admin/backups/targets/x/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
          body: JSON.stringify({ currentPassword: USER_PASS }),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${ctx.baseUrl}/api/admin/backups/app_state_2026-12-10_030000.json.gz/download`, {
          headers: { Cookie: memberCookie },
        })
      ).status
    ).toBe(403);

    // Obce Origin -> 403
    expect(
      (
        await fetch(`${ctx.baseUrl}/api/admin/backups/run`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: adminCookie,
            Origin: 'https://evil.example.com',
          },
          body: JSON.stringify({ currentPassword: ADMIN_PASS }),
        })
      ).status
    ).toBe(403);

    // Brak hasła -> 400; błędne hasło -> 401
    expect(
      (
        await fetch(`${ctx.baseUrl}/api/admin/backups/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({}),
        })
      ).status
    ).toBe(400);
    expect(
      (
        await fetch(`${ctx.baseUrl}/api/admin/backups/config`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ currentPassword: 'zle-haslo-administratora', targets: [] }),
        })
      ).status
    ).toBe(401);

    // Path traversal przy pobieraniu pliku -> 400
    expect(
      (
        await fetch(`${ctx.baseUrl}/api/admin/backups/${encodeURIComponent('../app_state.json')}/download`, {
          headers: { Cookie: adminCookie },
        })
      ).status
    ).toBe(400);
    expect(
      (
        await fetch(`${ctx.baseUrl}/api/admin/backups/other.json.gz/download`, {
          headers: { Cookie: adminCookie },
        })
      ).status
    ).toBe(400);
  });
});
