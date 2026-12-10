import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import {
  decryptBufferOpenSslAes256Cbc,
  encryptBufferOpenSslAes256Cbc,
  formatSshHostKeyFingerprint,
} from '../server/backups/crypto.js';
import {
  createSnapshot,
  enforceLocalRetention,
  listLocalBackups,
  resolveLocalBackupDir,
  resolveLocalBackupDownloadPath,
} from '../server/backups/snapshot.js';
import {
  buildSmbAuthFileContent,
  buildSmbClientArgs,
  createSmbAdapter,
  parseSmbLsManagedFiles,
} from '../server/backups/adapters/smb.js';
import { BACKUP_MAX_FILE_BYTES, BACKUP_OPERATION_TIMEOUT_MS, HostKeyChangedError } from '../server/backups/types.js';
import {
  isManagedBackupFilename,
  scrubSecretsFromText,
  toFriendlyBackupErrorPolish,
  validateAndBuildBackupsConfigUpdate,
  validateBackupHost,
  validateLocalDirectoryPath,
  validatePortNumber,
  validateRemotePosixPath,
  validateSmbShareName,
  validateSmbSubdirectory,
} from '../server/backups/validation.js';
import { StateStore } from '../server/state.js';
import { decryptSecret } from '../utils/secretBox.js';
import { SecurityLog } from '../utils/securityLog.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMemoryStateStore(dataDir: string): StateStore {
  const securityLogger = new SecurityLog(dataDir);
  const state: any = {
    initialized: true,
    revision: 7,
    projects: [{ id: 'p-1', name: 'Projekt Testowy', code: '2026-1_A' }],
    tasks: [{ id: 't-1', title: 'Zadanie 1', projectId: 'p-1' }],
    users: [
      {
        id: 'u-admin',
        name: 'Admin',
        email: 'admin@pracownia.pl',
        role: 'admin',
        isApproved: true,
        twoFactorEnabled: true,
        twoFactorSecret: 'JBSWY3DPEHPK3PXP',
      },
    ],
    comments: [],
    activityLogs: [],
  };

  return {
    getAppState: () => state,
    setAppState: (next: any) => {
      Object.assign(state, next);
    },
    getUsers: () => state.users,
    setUsers: (nextUsers: any[]) => {
      state.users = nextUsers;
    },
    ensureStateStructure: () => state,
    bumpStateRevision: () => {
      state.revision += 1;
      return state.revision;
    },
    onRevisionChange: () => () => {},
    saveStateAtomicAsync: async () => {},
    flushPendingStateSave: async () => {},
    securityLogger,
  };
}

describe('P96 (Unit): migawki, szyfrowanie OpenSSL, walidacja i adapter SMB', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tworzy poprawną migawkę .json.gz (bez sessions.json) z uprawnieniami 0o600 oraz listuje kopie', async () => {
    const dataDir = createTempDir('zp-bk-snap-');
    tempDirs.push(dataDir);
    fs.writeFileSync(path.join(dataDir, 'sessions.json'), JSON.stringify([{ sid: 'secret-session' }]), {
      mode: 0o600,
    });

    const stateStore = createMemoryStateStore(dataDir);
    const snap = await createSnapshot({
      dataDir,
      appSecret: TEST_APP_SECRET,
      stateStore,
      timezone: 'Europe/Warsaw',
      nowMs: Date.parse('2026-12-10T02:00:00.000Z'), // 03:00 CET w Warszawie
    });

    expect(snap.filename).toBe('app_state_2026-12-10_030000.json.gz');
    expect(snap.encrypted).toBe(false);
    expect(fs.existsSync(snap.filePath)).toBe(true);

    const st = fs.statSync(snap.filePath);
    expect(st.mode & 0o777).toBe(0o600);

    const gz = fs.readFileSync(snap.filePath);
    const jsonStr = zlib.gunzipSync(gz).toString('utf8');
    expect(jsonStr).not.toContain('secret-session');
    expect(jsonStr).not.toContain('JBSWY3DPEHPK3PXP'); // sekret 2FA musi być zaszyfrowany na dysku

    const parsed = JSON.parse(jsonStr);
    expect(parsed.projects).toHaveLength(1);
    expect(parsed.tasks).toHaveLength(1);
    expect(parsed.users[0].twoFactorSecret).toMatch(/^enc:v1:/);

    const list = await listLocalBackups(dataDir);
    expect(list).toHaveLength(1);
    expect(list[0].filename).toBe('app_state_2026-12-10_030000.json.gz');
  });

  it('szyfruje migawkę .json.gz.enc w formacie OpenSSL AES-256-CBC PBKDF2 i usuwa niezaszyfrowane .json.gz', async () => {
    const dataDir = createTempDir('zp-bk-enc-');
    tempDirs.push(dataDir);
    const stateStore = createMemoryStateStore(dataDir);
    const passphrase = 'BardzoSilneHasloKopii-2026!';

    const snap = await createSnapshot({
      dataDir,
      appSecret: TEST_APP_SECRET,
      stateStore,
      passphrase,
      timezone: 'Europe/Warsaw',
      nowMs: Date.parse('2026-12-10T02:15:30.000Z'),
    });

    expect(snap.filename).toBe('app_state_2026-12-10_031530.json.gz.enc');
    expect(snap.encrypted).toBe(true);

    const backupDir = resolveLocalBackupDir(dataDir);
    const dirFiles = fs.readdirSync(backupDir);
    expect(dirFiles).toEqual(['app_state_2026-12-10_031530.json.gz.enc']);

    const encBytes = fs.readFileSync(snap.filePath);
    expect(encBytes.subarray(0, 8).toString('ascii')).toBe('Salted__');

    // Weryfikacja programistycznego odszyfrowania
    const decryptedGz = decryptBufferOpenSslAes256Cbc(encBytes, passphrase);
    const roundtripJson = JSON.parse(zlib.gunzipSync(decryptedGz).toString('utf8'));
    expect(roundtripJson.projects[0].code).toBe('2026-1_A');

    // Weryfikacja pełnej zgodności z prawdziwym narzędziem CLI OpenSSL (jak w backup.sh / restore-test.sh)
    const passFile = path.join(dataDir, 'backup.key');
    fs.writeFileSync(passFile, passphrase, { mode: 0o600 });
    const opensslDecryptedGz = execFileSync('openssl', [
      'enc',
      '-d',
      '-aes-256-cbc',
      '-pbkdf2',
      '-iter',
      '600000',
      '-pass',
      `file:${passFile}`,
      '-in',
      snap.filePath,
    ]);
    const cliParsed = JSON.parse(zlib.gunzipSync(opensslDecryptedGz).toString('utf8'));
    expect(cliParsed.revision).toBe(7);
    expect(cliParsed.projects[0].name).toBe('Projekt Testowy');

    // Błędne hasło i uszkodzony nagłówek powinny rzucić błąd
    expect(() => decryptBufferOpenSslAes256Cbc(encBytes, 'zle-haslo')).toThrow();
    expect(() =>
      decryptBufferOpenSslAes256Cbc(Buffer.from('BadHeader1234567890'), passphrase)
    ).toThrow(/Salted__/);
    expect(() => encryptBufferOpenSslAes256Cbc(Buffer.from('abc'), '')).toThrow();
  });

  it('egzekwuje lokalną retencję: maks. 14 kopii / 30 dni, zawsze min. 7 kopii, z ochroną obcych plików', async () => {
    const dataDir = createTempDir('zp-bk-ret-');
    tempDirs.push(dataDir);
    const backupDir = resolveLocalBackupDir(dataDir);
    fs.mkdirSync(backupDir, { recursive: true });

    const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
    // Plik niezarządzany — nigdy nie może zostać usunięty
    fs.writeFileSync(path.join(backupDir, 'notes.txt'), 'zachowaj');

    // 16 świeżych plików (co godzinę wstecz) -> ma zostawić 14, usunąć 2 najstarsze
    for (let i = 0; i < 16; i++) {
      const fname = `app_state_2026-12-${String(10).padStart(2, '0')}_${String(i).padStart(2, '0')}0000.json.gz`;
      const fpath = path.join(backupDir, fname);
      fs.writeFileSync(fpath, Buffer.from(`snap-${i}`));
      const t = new Date(nowMs - (16 - i) * 60 * 60 * 1000);
      fs.utimesSync(fpath, t, t);
    }

    const deletedCountPhase = await enforceLocalRetention(backupDir, {
      maxCopies: 14,
      maxAgeDays: 30,
      minKeep: 7,
      nowMs,
    });
    expect(deletedCountPhase).toHaveLength(2);
    expect(fs.existsSync(path.join(backupDir, 'notes.txt'))).toBe(true);
    expect(await listLocalBackups(dataDir)).toHaveLength(14);

    // Teraz postarzamy wszystkie 14 plików ponad 30 dni (45 dni wstecz) -> musi zostać min. 7 najnowszych
    const remaining = await listLocalBackups(dataDir);
    remaining.forEach((entry, idx) => {
      const ageDays = 40 + idx; // najstarsze mają największy wiek
      const t = new Date(nowMs - ageDays * 24 * 60 * 60 * 1000);
      fs.utimesSync(path.join(backupDir, entry.filename), t, t);
    });

    const deletedAgePhase = await enforceLocalRetention(backupDir, {
      maxCopies: 14,
      maxAgeDays: 30,
      minKeep: 7,
      nowMs,
    });
    expect(deletedAgePhase).toHaveLength(7);
    const finalList = await listLocalBackups(dataDir);
    expect(finalList).toHaveLength(7);
    expect(fs.existsSync(path.join(backupDir, 'notes.txt'))).toBe(true);
  });

  it('waliduje nazwy plików kopii, hosty, porty, ścieżki i zapobiega path traversal oraz wstrzyknięciom', () => {
    expect(isManagedBackupFilename('app_state_2026-12-10_030000.json.gz')).toBe(true);
    expect(isManagedBackupFilename('app_state_2026-12-10_030000_01.json.gz.enc')).toBe(true);
    expect(isManagedBackupFilename('.app_state_2026-12-10_030000.json.gz')).toBe(false);
    expect(isManagedBackupFilename('app_state_2026-12-10_030000.json.gz.tmp')).toBe(false);
    expect(isManagedBackupFilename('other.json.gz')).toBe(false);
    expect(isManagedBackupFilename('../app_state_2026-12-10_030000.json.gz')).toBe(false);
    expect(isManagedBackupFilename('notes.txt')).toBe(false);

    expect(resolveLocalBackupDownloadPath('/tmp/data', '../app_state.json')).toBeNull();
    expect(resolveLocalBackupDownloadPath('/tmp/data', 'other.json.gz')).toBeNull();
    expect(resolveLocalBackupDownloadPath('/tmp/data', 'app_state_2026-12-10_030000.json.gz')).toBe(
      path.resolve('/tmp/data/backups/app_state_2026-12-10_030000.json.gz')
    );

    expect(validateBackupHost('nas.firma.local').ok).toBe(true);
    expect(validateBackupHost('192.168.10.20').ok).toBe(true);
    expect(validateBackupHost('[2001:db8::1]').ok).toBe(true);
    expect(validateBackupHost('nas.local;rm -rf /').ok).toBe(false);
    expect(validateBackupHost('-bad-host').ok).toBe(false);
    expect(validateBackupHost('host name').ok).toBe(false);

    expect(validatePortNumber(2222, 22)).toEqual({ ok: true, value: 2222 });
    expect(validatePortNumber(0, 22).ok).toBe(false);
    expect(validatePortNumber(65536, 22).ok).toBe(false);
    expect(validatePortNumber(22.5, 22).ok).toBe(false);

    expect(validateLocalDirectoryPath('/app/backups-remote').ok).toBe(true);
    expect(validateLocalDirectoryPath('relative/dir').ok).toBe(false);
    expect(validateLocalDirectoryPath('/app/backups-remote/../etc').ok).toBe(false);
    expect(validateLocalDirectoryPath('/etc').ok).toBe(false);
    expect(validateLocalDirectoryPath('/').ok).toBe(false);
    expect(validateLocalDirectoryPath('/tmp/test;id').ok).toBe(false);

    expect(validateRemotePosixPath('/backups/zp').ok).toBe(true);
    expect(validateRemotePosixPath('/backups/../root').ok).toBe(false);
    expect(validateRemotePosixPath('/backups/$(whoami)').ok).toBe(false);

    expect(validateSmbShareName('zp-backups').ok).toBe(true);
    expect(validateSmbShareName('backups/sub').ok).toBe(false);
    expect(validateSmbShareName('..').ok).toBe(false);

    expect(validateSmbSubdirectory('pracownia/2026').ok).toBe(true);
    expect(validateSmbSubdirectory('../secrets').ok).toBe(false);
    expect(validateSmbSubdirectory('dir;whoami').ok).toBe(false);
  });

  it('validateAndBuildBackupsConfigUpdate szyfruje sekrety, zachowuje niezmienione i resetuje TOFU po zmianie hosta/portu SFTP', () => {
    const first = validateAndBuildBackupsConfigUpdate(
      {
        passphrase: 'tajne-haslo-archiwum',
        schedule: { enabled: true, hour: 3, minute: 30, daysOfWeek: [1, 3, 5] },
        localRetention: { maxCopies: 14, maxAgeDays: 30, minKeep: 7 },
        targets: [
          {
            id: 'sftp_1',
            name: 'NAS SFTP',
            type: 'sftp',
            enabled: true,
            retention: 10,
            host: 'nas1.firma.local',
            port: 22,
            user: 'backup',
            password: 'sftp-secret-password',
            privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nTEST\n-----END OPENSSH PRIVATE KEY-----',
            privateKeyPassphrase: 'key-pass-123',
            remotePath: '/srv/zp',
          },
        ],
      },
      {},
      TEST_APP_SECRET
    );

    expect(first.ok).toBe(true);
    const stored1 = first.nextSettings!;
    expect(stored1.passphraseEncrypted).toMatch(/^enc:v1:/);
    expect(decryptSecret(stored1.passphraseEncrypted!, TEST_APP_SECRET)).toBe('tajne-haslo-archiwum');
    expect(stored1.targets![0].passwordEncrypted).toMatch(/^enc:v1:/);
    expect(decryptSecret(stored1.targets![0].passwordEncrypted!, TEST_APP_SECRET)).toBe(
      'sftp-secret-password'
    );

    // Symulujemy przypięty odcisk TOFU na serwerze
    stored1.targets![0].trustedHostKeyFingerprint = 'SHA256:AAAA1111';
    stored1.targets![0].pendingHostKeyFingerprint = 'SHA256:BBBB2222';

    // Aktualizacja bez podawania haseł i na ten sam host:port zachowuje sekrety i TOFU
    const second = validateAndBuildBackupsConfigUpdate(
      {
        targets: [
          {
            id: 'sftp_1',
            name: 'NAS SFTP Zmieniona Nazwa',
            type: 'sftp',
            enabled: true,
            retention: 10,
            host: 'nas1.firma.local',
            port: 22,
            user: 'backup',
            remotePath: '/srv/zp',
          },
        ],
      },
      stored1,
      TEST_APP_SECRET
    );
    expect(second.ok).toBe(true);
    expect(second.nextSettings!.targets![0].passwordEncrypted).toBe(stored1.targets![0].passwordEncrypted);
    expect(second.nextSettings!.targets![0].trustedHostKeyFingerprint).toBe('SHA256:AAAA1111');
    expect(second.nextSettings!.targets![0].pendingHostKeyFingerprint).toBe('SHA256:BBBB2222');

    // Zmiana hosta SFTP musi wyczyścić przypięty odcisk TOFU
    const third = validateAndBuildBackupsConfigUpdate(
      {
        targets: [
          {
            id: 'sftp_1',
            name: 'NAS SFTP',
            type: 'sftp',
            enabled: true,
            retention: 10,
            host: 'nas2.firma.local',
            port: 22,
            user: 'backup',
            remotePath: '/srv/zp',
          },
        ],
      },
      stored1,
      TEST_APP_SECRET
    );
    expect(third.ok).toBe(true);
    expect(third.nextSettings!.targets![0].trustedHostKeyFingerprint).toBeUndefined();
    expect(third.nextSettings!.targets![0].pendingHostKeyFingerprint).toBeUndefined();

    // Czyszczenie hasła szyfrowania kopii
    const cleared = validateAndBuildBackupsConfigUpdate(
      { clearPassphrase: true },
      stored1,
      TEST_APP_SECRET
    );
    expect(cleared.ok).toBe(true);
    expect(cleared.nextSettings!.passphraseEncrypted).toBeUndefined();
  });

  it('scrubSecretsFromText oraz toFriendlyBackupErrorPolish maskują hasła i tłumaczą błędy po polsku', () => {
    const scrubbed = scrubSecretsFromText(
      'Błąd logowania ftp://user:SuperTajneHaslo@nas.local (pass=SuperTajneHaslo)',
      ['SuperTajneHaslo']
    );
    expect(scrubbed).not.toContain('SuperTajneHaslo');
    expect(scrubbed).toContain('***');

    expect(
      toFriendlyBackupErrorPolish(new Error('530 Login incorrect for SuperTajneHaslo'), ['SuperTajneHaslo'])
    ).toBe('Niepoprawna nazwa użytkownika, hasło lub klucz uwierzytelniania.');
    expect(toFriendlyBackupErrorPolish(new Error('NT_STATUS_BAD_NETWORK_NAME'))).toContain(
      'udziału sieciowego SMB'
    );
    expect(toFriendlyBackupErrorPolish(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))).toContain(
      'limit czasu'
    );
  });

  it('adapter SMB używa bezpiecznego pliku -A 0o600, /tmp/samba, shell: false i nigdy nie przekazuje hasła w argv', async () => {
    const tmpRoot = createTempDir('zp-smb-unit-');
    tempDirs.push(tmpRoot);
    const runtimeDir = path.join(tmpRoot, 'samba-rt');
    const capturedCalls: Array<{
      binary: string;
      args: string[];
      shell: any;
      authFilePath: string;
      authFileMode: number;
      authFileContent: string;
    }> = [];

    const adapter = createSmbAdapter({
      runtimeDir,
      spawnRunner: async (binary, args, options, _timeoutMs, secrets) => {
        expect(secrets).toContain('TajneHasloSMB!99');
        const authFlagIdx = args.indexOf('-A');
        const authPath = args[authFlagIdx + 1];
        const authStat = fs.statSync(authPath);
        const authContent = fs.readFileSync(authPath, 'utf8');

        capturedCalls.push({
          binary,
          args,
          shell: options.shell,
          authFilePath: authPath,
          authFileMode: authStat.mode & 0o777,
          authFileContent: authContent,
        });

        const cmd = args[args.indexOf('-c') + 1];
        if (cmd.startsWith('put ')) {
          // Wyodrębnij ścieżkę lokalną docelową z polecenia testowego `get "..." "<localVerify>"`
          const getMatch = cmd.match(/get\s+"[^"]+"\s+"([^"]+)"/);
          if (getMatch) {
            const putMatch = cmd.match(/put\s+"([^"]+)"/);
            const payload = fs.readFileSync(putMatch![1], 'utf8');
            fs.writeFileSync(getMatch[1], payload, 'utf8');
          }
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (cmd === 'ls') {
          return {
            exitCode: 0,
            stdout: [
              '  .                                   D        0  Thu Dec 10 03:00:00 2026',
              '  keep-manual-note.txt                A       42  Thu Dec 10 02:00:00 2026',
              '  app_state_2026-12-08_030000.json.gz A     1024  Tue Dec  8 03:00:00 2026',
              '  app_state_2026-12-09_030000.json.gz A     1024  Wed Dec  9 03:00:00 2026',
              '  app_state_2026-12-10_030000.json.gz A     1024  Thu Dec 10 03:00:00 2026',
            ].join('\n'),
            stderr: '',
          };
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });

    const target = {
      id: 'smb-1',
      name: 'NAS Biuro',
      type: 'smb' as const,
      enabled: true,
      retention: 2,
      host: 'nas.local',
      share: 'backups',
      subdirectory: 'zp/prod',
      user: 'svc_backup',
      password: 'TajneHasloSMB!99',
      domain: 'BIURO',
      smbProtocol: 'SMB3' as const,
    };

    const testRes = await adapter.test(target, {
      timeoutMs: BACKUP_OPERATION_TIMEOUT_MS,
      maxFileBytes: BACKUP_MAX_FILE_BYTES,
    });
    expect(testRes.ok).toBe(true);
    expect(capturedCalls).toHaveLength(1);
    const call = capturedCalls[0];
    expect(call.binary).toBe('smbclient');
    expect(call.shell).toBe(false);
    expect(call.args.join(' ')).not.toContain('TajneHasloSMB!99');
    expect(call.args).toContain('-s');
    expect(call.args).toContain('/dev/null');
    expect(call.args).toContain(`--option=lock directory=${runtimeDir}`);
    expect(call.args).toContain(`--option=state directory=${runtimeDir}`);
    expect(call.args).toContain(`--option=cache directory=${runtimeDir}`);
    expect(call.args).toContain(`--option=private dir=${runtimeDir}`);
    expect(call.args).toContain('-m');
    expect(call.args).toContain('SMB3');
    expect(call.args).toContain('-D');
    expect(call.args).toContain('zp/prod');
    expect(call.authFileMode).toBe(0o600);
    expect(call.authFileContent).toBe(buildSmbAuthFileContent(target));
    // Tymczasowy plik -A musi być usunięty po zakończeniu
    expect(fs.existsSync(call.authFilePath)).toBe(false);

    // Prune powinien skasować tylko 1 najstarszy zarządzany plik (zostawić 2), bez ruszania keep-manual-note.txt
    const deletedCount = await adapter.prune(target, 2, {
      timeoutMs: BACKUP_OPERATION_TIMEOUT_MS,
      maxFileBytes: BACKUP_MAX_FILE_BYTES,
    });
    expect(deletedCount).toBe(1);
    const delCall = capturedCalls[capturedCalls.length - 1];
    expect(delCall.args[delCall.args.indexOf('-c') + 1]).toBe(
      'del "app_state_2026-12-08_030000.json.gz"'
    );

    // Nawet przy błędzie smbclient plik poświadczeń musi zostać usunięty
    const failingAdapter = createSmbAdapter({
      runtimeDir,
      spawnRunner: async (_binary, args) => {
        const authPath = args[args.indexOf('-A') + 1];
        capturedCalls.push({
          binary: 'smbclient',
          args,
          shell: false,
          authFilePath: authPath,
          authFileMode: 0o600,
          authFileContent: '',
        });
        return { exitCode: 1, stdout: '', stderr: 'NT_STATUS_LOGON_FAILURE' };
      },
    });
    await expect(
      failingAdapter.test(target, {
        timeoutMs: BACKUP_OPERATION_TIMEOUT_MS,
        maxFileBytes: BACKUP_MAX_FILE_BYTES,
      })
    ).rejects.toThrow(/NT_STATUS_LOGON_FAILURE/);
    expect(fs.existsSync(capturedCalls[capturedCalls.length - 1].authFilePath)).toBe(false);

    // Dodatkowe sprawdzenie buildSmbClientArgs oraz parseSmbLsManagedFiles
    const builtArgs = buildSmbClientArgs({
      host: 'nas',
      share: 'shr',
      smbProtocol: 'SMB2',
      authFilePath: '/tmp/a',
      smbCommand: 'ls',
    });
    expect(builtArgs).toContain('SMB2');
    expect(parseSmbLsManagedFiles('  app_state_2026-12-10_030000.json.gz.enc A 99 Thu Dec 10 03:00:00 2026')).toHaveLength(1);
  });

  it('formatSshHostKeyFingerprint oraz HostKeyChangedError generują odcisk SHA256 OpenSSH', () => {
    const fp = formatSshHostKeyFingerprint(Buffer.from('ssh-ed25519-sample-key'));
    expect(fp).toMatch(/^SHA256:[A-Za-z0-9+/]+$/);
    expect(fp.endsWith('=')).toBe(false);

    const err = new HostKeyChangedError('SHA256:OLD', 'SHA256:NEW');
    expect(err.expectedFingerprint).toBe('SHA256:OLD');
    expect(err.actualFingerprint).toBe('SHA256:NEW');
    expect(err.message).toContain('SHA256:OLD');
    expect(err.message).toContain('SHA256:NEW');
  });
});
