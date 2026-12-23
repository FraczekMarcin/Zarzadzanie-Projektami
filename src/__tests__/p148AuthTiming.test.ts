import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server.js';
import { DUMMY_SCRYPT_HASH } from '../server/config.js';
import { logger } from '../server/logger.js';
import {
  countLegacyPasswordUsers,
  hashPasswordScrypt,
  timingSafeEqualStrings,
  verifyAndMigratePassword,
  verifyPasswordScrypt,
} from '../server/security.js';
import type { StateStore } from '../server/state.js';

const TEST_APP_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const LEGACY_SALT = 'zarzadzanie_projektami_salt_2026';

interface TestServerContext {
  baseUrl: string;
  dataDir: string;
  close: () => Promise<void>;
}

async function startTestServer(
  overrides: Partial<CreateAppOptions> = {},
  seedState?: Record<string, unknown>
): Promise<TestServerContext> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p148-test-'));
  if (seedState) {
    fs.writeFileSync(path.join(dataDir, 'app_state.json'), JSON.stringify(seedState), 'utf8');
  }
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    allowSelfRegistration: true,
    setupToken: '',
    googleSyncDisableTimers: true,
    backupWatchDisableTimers: true,
    backupsDisableTimers: true,
    diskWatchDisableTimers: true,
    trashCleanupDisableTimers: true,
    remindersDisableTimers: true,
    weeklySummaryDisableTimers: true,
    tenderRemindersDisableTimers: true,
    contractorRemindersDisableTimers: true,
    trustedDevicesDisableTimers: true,
    ...overrides,
  });

  const httpServer = http.createServer(instance.app);
  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = httpServer.address();
  if (!addr || typeof addr === 'string') {
    await instance.close();
    throw new Error('Nie udało się odczytać portu testowego serwera');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    dataDir,
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await instance.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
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
    if (/(?:__Host-zp_session|zp_session)=([^;]+)/.test(raw)) {
      return raw.split(';')[0];
    }
  }
  return '';
}

function legacySha256(password: string): string {
  const salted = `${LEGACY_SALT}:${password.trim()}:${LEGACY_SALT}`;
  return crypto.createHash('sha256').update(salted).digest('hex');
}

describe('P148 – wyrównanie czasu logowania, enumeracja kont i porównania stałoczasowe', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('DUMMY_SCRYPT_HASH ma 6-częściowy format i wywołuje crypto.scrypt z N=65536, r=8, p=2', async () => {
    const parts = DUMMY_SCRYPT_HASH.split('$');
    expect(parts.length).toBe(6);
    expect(parts[0]).toBe('scrypt');
    expect(parts[1]).toBe('65536');
    expect(parts[2]).toBe('8');
    expect(parts[3]).toBe('2');
    expect(parts[4]).toMatch(/^[0-9a-f]{32}$/);
    expect(parts[5]).toMatch(/^[0-9a-f]{128}$/);

    const scryptSpy = vi.spyOn(crypto, 'scrypt');
    const result = await verifyPasswordScrypt('losowe-haslo-testowe', DUMMY_SCRYPT_HASH);
    expect(result).toBe(false);
    expect(scryptSpy).toHaveBeenCalledTimes(1);
    expect(scryptSpy.mock.calls[0][1]).toBe(parts[4]);
    expect(scryptSpy.mock.calls[0][2]).toBe(64);
    expect(scryptSpy.mock.calls[0][3]).toEqual({
      N: 65536,
      r: 8,
      p: 2,
      maxmem: 128 * 65536 * 8 * 2,
    });
  });

  it('nieistniejące konto liczy scrypt i zwraca ten sam kod oraz treść błędu co złe hasło istniejącego konta', async () => {
    ctx = await startTestServer();
    const setupRes = await fetch(`${ctx.baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Jan Admin',
        email: 'admin@pracownia.pl',
        password: 'Silne-Haslo-Krakow-2026!',
      }),
    });
    expect(setupRes.status).toBe(200);

    const scryptSpy = vi.spyOn(crypto, 'scrypt');

    const unknownRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'nieistniejace-konto@pracownia.pl',
        password: 'Jakies-Haslo-Testowe-123!',
      }),
    });
    expect(scryptSpy).toHaveBeenCalledTimes(1);
    const unknownBody = await unknownRes.json();

    const badPassRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'admin@pracownia.pl',
        password: 'Zle-Haslo-Testowe-123!',
      }),
    });
    expect(scryptSpy).toHaveBeenCalledTimes(2);
    const badPassBody = await badPassRes.json();

    expect(unknownRes.status).toBe(401);
    expect(badPassRes.status).toBe(401);
    expect(unknownBody).toEqual(badPassBody);
  });

  it('konto niezatwierdzone nie ujawnia statusu bez poprawnego hasła, liczy próby i loguje pending_approval dopiero po poprawnym haśle', async () => {
    ctx = await startTestServer();
    const setupRes = await fetch(`${ctx.baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Jan Admin',
        email: 'admin@pracownia.pl',
        password: 'Silne-Haslo-Krakow-2026!',
      }),
    });
    expect(setupRes.status).toBe(200);
    const adminCookie = extractSessionCookie(setupRes);

    const regRes = await fetch(`${ctx.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Anna Oczekująca',
        email: 'pending@pracownia.pl',
        password: 'Mocne-Haslo-Krakow-9482!',
      }),
    });
    expect(regRes.status).toBe(200);

    const scryptSpy = vi.spyOn(crypto, 'scrypt');

    // 1. Złe hasło dla nieistniejącego konta
    const unknownRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'brak@pracownia.pl',
        password: 'Zle-Haslo-123!',
      }),
    });
    const unknownBody = await unknownRes.json();

    // 2. Złe hasło dla konta oczekującego -> identyczna odpowiedź 401 i realne wywołanie scrypt
    const scryptBeforePending = scryptSpy.mock.calls.length;
    const pendingWrongRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'pending@pracownia.pl',
        password: 'Zle-Haslo-123!',
      }),
    });
    const pendingWrongBody = await pendingWrongRes.json();
    expect(scryptSpy.mock.calls.length).toBe(scryptBeforePending + 1);
    expect(pendingWrongRes.status).toBe(unknownRes.status);
    expect(pendingWrongBody).toEqual(unknownBody);

    // 3. Poprawne hasło dla konta oczekującego -> 403 i wpis pending_approval w dzienniku bezpieczeństwa
    const pendingOkRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'pending@pracownia.pl',
        password: 'Mocne-Haslo-Krakow-9482!',
      }),
    });
    expect(pendingOkRes.status).toBe(403);
    const pendingOkBody = await pendingOkRes.json();
    expect(pendingOkBody.error).toBe('Konto oczekuje na zatwierdzenie przez Administratora');

    // Sprawdź dziennik bezpieczeństwa: najpierw bad_password (nie pending_approval), potem pending_approval
    await new Promise((r) => setTimeout(r, 50));
    const secRes = await fetch(`${ctx.baseUrl}/api/security/events?limit=50`, {
      headers: { Cookie: adminCookie },
    });
    expect(secRes.status).toBe(200);
    const secJson = await secRes.json();
    const pendingEvents = (secJson.events || []).filter((e: any) => e.email === 'pending@pracownia.pl');
    const reasons = pendingEvents.map((e: any) => e.details?.reason);
    expect(reasons).toContain('bad_password');
    expect(reasons).toContain('pending_approval');
    expect(pendingEvents.filter((e: any) => e.details?.reason === 'pending_approval')).toHaveLength(1);

    // 4. Kolejne 4 błędne próby dla konta oczekującego (łącznie 5) -> blokada 429
    for (let i = 0; i < 3; i += 1) {
      const r = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'pending@pracownia.pl',
          password: `Zle-Haslo-Kolejne-${i}!`,
        }),
      });
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual(unknownBody);
    }
    const lockedRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'pending@pracownia.pl',
        password: 'Zle-Haslo-Piata-Proba!',
      }),
    });
    expect(lockedRes.status).toBe(429);
  });

  it('wykonuje porównania stałoczasowe dla timingSafeEqualStrings i SETUP_TOKEN oraz odrzuca stare formaty haseł', async () => {
    const tseSpy = vi.spyOn(crypto, 'timingSafeEqual');

    expect(timingSafeEqualStrings('abc', 'abc')).toBe(true);
    expect(timingSafeEqualStrings('abc', 'abd')).toBe(false);
    expect(timingSafeEqualStrings('krotki', 'duzo-dluzszy-ciag-znakow')).toBe(false);
    expect(tseSpy).toHaveBeenCalledTimes(3);

    // P156: verifyAndMigratePassword odrzuca sha256:, surowy hex oraz hasło jawne (bez migracji)
    const saveMock = vi.fn(async () => {});
    const mockStateStore = {
      saveStateAtomicAsync: saveMock,
    } as unknown as StateStore;

    const shaHash = `sha256:${legacySha256('StareHasloSha2026!')}`;
    const shaUser: any = { id: 'u-sha', passwordHash: shaHash };
    expect(await verifyAndMigratePassword(shaUser, 'ZleHaslo', mockStateStore)).toBe(false);
    expect(await verifyAndMigratePassword(shaUser, 'StareHasloSha2026!', mockStateStore)).toBe(false);
    expect(await verifyAndMigratePassword(shaUser, shaHash, mockStateStore)).toBe(false);
    expect(shaUser.passwordHash).toBe(shaHash);

    const rawHex = legacySha256('StareHasloHex2026!');
    const rawHexUser: any = { id: 'u-hex', passwordHash: rawHex };
    expect(await verifyAndMigratePassword(rawHexUser, 'StareHasloHex2026!', mockStateStore)).toBe(false);
    expect(await verifyAndMigratePassword(rawHexUser, rawHex, mockStateStore)).toBe(false);
    expect(rawHexUser.passwordHash).toBe(rawHex);

    const plainUser: any = { id: 'u-plain', password: 'JawneHasloLegacy2026!' };
    expect(await verifyAndMigratePassword(plainUser, 'JawneHasloLegacy2026!', mockStateStore)).toBe(false);
    expect(plainUser.password).toBe('JawneHasloLegacy2026!');
    expect(plainUser.passwordHash).toBeUndefined();
    expect(saveMock).not.toHaveBeenCalled();

    // SETUP_TOKEN porównywany przez crypto.timingSafeEqual (także przy różnej długości)
    ctx = await startTestServer({ setupToken: 'bardzo-tajny-token-p148' });
    tseSpy.mockClear();
    const badTokRes = await fetch(`${ctx.baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin',
        email: 'admin@pracownia.pl',
        password: 'Silne-Haslo-Krakow-2026!',
        setupToken: 'zly',
      }),
    });
    expect(badTokRes.status).toBe(403);
    expect(tseSpy).toHaveBeenCalled();

    tseSpy.mockClear();
    const missingTokRes = await fetch(`${ctx.baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin',
        email: 'admin@pracownia.pl',
        password: 'Silne-Haslo-Krakow-2026!',
      }),
    });
    expect(missingTokRes.status).toBe(403);
    expect(tseSpy).toHaveBeenCalled();

    tseSpy.mockClear();
    const okTokRes = await fetch(`${ctx.baseUrl}/api/auth/setup-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Admin',
        email: 'admin@pracownia.pl',
        password: 'Silne-Haslo-Krakow-2026!',
        setupToken: 'bardzo-tajny-token-p148',
      }),
    });
    expect(okTokRes.status).toBe(200);
    expect(tseSpy).toHaveBeenCalled();
  });

  it('przelicza konta ze starym formatem hasła i loguje jedno ostrzeżenie bez wrażliwych danych przy starcie, odrzucając stare logowanie', async () => {
    const scryptHash = await hashPasswordScrypt('Haslo-Scrypt-2026!');
    const legacyPlainPassword = 'Tajne-Jawne-Haslo-Nie-Loguj!';
    const legacyShaPassword = 'Tajne-Sha-Haslo-Nie-Loguj!';
    const legacyShaValue = `sha256:${legacySha256(legacyShaPassword)}`;

    const users = [
      { id: 'usr-scrypt-1', email: 'scrypt@pracownia.pl', role: 'admin', isApproved: true, passwordHash: scryptHash },
      { id: 'usr-sha-secret', email: 'sha.secret@pracownia.pl', role: 'developer', isApproved: true, passwordHash: legacyShaValue },
      { id: 'usr-plain-secret', email: 'plain.secret@pracownia.pl', role: 'developer', isApproved: true, password: legacyPlainPassword },
      { id: 'usr-no-pass', email: 'nopass@pracownia.pl', role: 'viewer', isApproved: true },
    ];
    expect(countLegacyPasswordUsers(users)).toBe(2);

    const warnSpy = vi.spyOn(logger, 'warn');
    ctx = await startTestServer({}, {
      initialized: true,
      users,
      projects: [],
      tasks: [],
    });

    const legacyWarnings = warnSpy.mock.calls.filter(([msg]) =>
      String(msg).includes('starym formatem hasła')
    );
    expect(legacyWarnings).toHaveLength(1);
    const warningText = String(legacyWarnings[0][0]);
    expect(warningText).toContain('2');
    expect(warningText).toMatch(/resetu|zresetować/i);
    expect(warningText).not.toContain('usr-sha-secret');
    expect(warningText).not.toContain('usr-plain-secret');
    expect(warningText).not.toContain('sha.secret@pracownia.pl');
    expect(warningText).not.toContain('plain.secret@pracownia.pl');
    expect(warningText).not.toContain(legacyPlainPassword);
    expect(warningText).not.toContain(legacyShaValue);

    // Logowanie konta ze starym hasłem jest odrzucane z odpowiedzią 401 i bez zmiany konta w pliku
    const loginRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'sha.secret@pracownia.pl',
        password: legacyShaPassword,
      }),
    });
    expect(loginRes.status).toBe(401);
    const loginBody = await loginRes.json();
    expect(loginBody).toEqual({ error: 'Nieprawidłowy adres e-mail lub hasło' });
    await new Promise((r) => setTimeout(r, 80));
    const savedState = JSON.parse(
      fs.readFileSync(path.join(ctx.dataDir, 'app_state.json'), 'utf8')
    );
    const unchangedUser = savedState.users.find((u: any) => u.id === 'usr-sha-secret');
    expect(unchangedUser.passwordHash).toBe(legacyShaValue);

    // Restart gdy wszystkie konta są w scrypt -> brak ostrzeżenia
    await ctx.close();
    ctx = null;
    warnSpy.mockClear();
    ctx = await startTestServer({}, {
      initialized: true,
      users: [users[0]],
      projects: [],
      tasks: [],
    });
    const noWarnings = warnSpy.mock.calls.filter(([msg]) =>
      String(msg).includes('starym formatem hasła')
    );
    expect(noWarnings).toHaveLength(0);
  });
});
