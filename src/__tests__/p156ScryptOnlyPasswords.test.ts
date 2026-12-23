import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, type CreateAppOptions } from '../../server.js';
import { DUMMY_SCRYPT_HASH } from '../server/config.js';
import { logger } from '../server/logger.js';
import {
  SCRYPT_KEY_LEN,
  countLegacyPasswordUsers,
  hashPasswordScrypt,
  isScryptHashCurrent,
  verifyAndMigratePassword,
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zp-p156-test-'));
  if (seedState) {
    fs.writeFileSync(path.join(dataDir, 'app_state.json'), JSON.stringify(seedState), 'utf8');
  }
  const instance = await createApp({
    dataDir,
    appSecret: TEST_APP_SECRET,
    port: 0,
    isProduction: true,
    allowSelfRegistration: false,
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

function legacySha256(password: string): string {
  const salted = `${LEGACY_SALT}:${password.trim()}:${LEGACY_SALT}`;
  return crypto.createHash('sha256').update(salted).digest('hex');
}

function makeLegacyFourPartScrypt(password: string, N = 16384): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, SCRYPT_KEY_LEN, { N, r: 8, p: 1 }, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(`scrypt$${N}$${salt}$${derivedKey.toString('hex')}`);
    });
  });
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

describe('P156 – wyłącznie hashe scrypt przy weryfikacji haseł', () => {
  let ctx: TestServerContext | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('odrzuca hasło jawne, sha256:<hex>, sam <hex>, uszkodzony scrypt oraz wpisanie zapisanej wartości jako hasła, wywołując atrapę scrypt', async () => {
    const dummySalt = DUMMY_SCRYPT_HASH.split('$')[4];
    const saveMock = vi.fn(async () => {});
    const mockStateStore = { saveStateAtomicAsync: saveMock } as unknown as StateStore;
    const scryptSpy = vi.spyOn(crypto, 'scrypt');

    const rawPassword = 'Stare-Haslo-Legacy-2026!';
    const hex = legacySha256(rawPassword);
    const prefixed = `sha256:${hex}`;
    const validScrypt = await hashPasswordScrypt(rawPassword);

    const legacyCases = [
      { label: 'jawne w password', user: { id: 'u1', password: rawPassword }, attempts: [rawPassword] },
      { label: 'jawne w passwordHash', user: { id: 'u2', passwordHash: rawPassword }, attempts: [rawPassword] },
      { label: 'sha256:<hex>', user: { id: 'u3', passwordHash: prefixed }, attempts: [rawPassword, prefixed] },
      { label: 'sam <hex>', user: { id: 'u4', passwordHash: hex }, attempts: [rawPassword, hex] },
      { label: 'uszkodzony scrypt$', user: { id: 'u5', passwordHash: 'scrypt$broken' }, attempts: [rawPassword, 'scrypt$broken'] },
      { label: 'pusty hash', user: { id: 'u6', passwordHash: '' }, attempts: [rawPassword] },
    ];

    for (const tc of legacyCases) {
      const snapshot = { ...tc.user };
      for (const attempt of tc.attempts) {
        scryptSpy.mockClear();
        const ok = await verifyAndMigratePassword(tc.user, attempt, mockStateStore);
        expect(ok, `${tc.label} dla próby "${attempt}"`).toBe(false);
        expect(scryptSpy, `${tc.label} powinien uruchomić atrapę scrypt`).toHaveBeenCalledTimes(1);
        expect(scryptSpy.mock.calls[0][1]).toBe(dummySalt);
        expect(tc.user).toEqual(snapshot);
      }
    }

    // Wpisanie zapisanego hasha scrypt jako hasła również musi zostać odrzucone
    const scryptUser = { id: 'u-scrypt', passwordHash: validScrypt };
    expect(await verifyAndMigratePassword(scryptUser, validScrypt, mockStateStore)).toBe(false);
    expect(saveMock).not.toHaveBeenCalled();

    // Poprawne hasło dla obu formatów scrypt (4-częściowy i 6-częściowy) nadal działa
    expect(await verifyAndMigratePassword(scryptUser, rawPassword, mockStateStore)).toBe(true);
    expect(saveMock).not.toHaveBeenCalled();

    const fourPartUser: any = { id: 'u-4part', passwordHash: await makeLegacyFourPartScrypt(rawPassword) };
    expect(isScryptHashCurrent(fourPartUser.passwordHash)).toBe(false);
    expect(await verifyAndMigratePassword(fourPartUser, rawPassword, mockStateStore)).toBe(true);
    expect(isScryptHashCurrent(fourPartUser.passwordHash)).toBe(true);
    expect(saveMock).toHaveBeenCalledTimes(1);
  });

  it('przy logowaniu starego konta zwraca identyczne 401 z atrapą scrypt, nie zmienia pliku, loguje ostrzeżenie startowe i naprawia konto przez reset hasła', async () => {
    const adminPass = 'Silne-Haslo-Admin-P156!';
    const adminHash = await hashPasswordScrypt(adminPass);
    const legacyPass = 'Stare-Haslo-Reset-2026!';
    const legacyShaValue = `sha256:${legacySha256(legacyPass)}`;
    const legacyHexValue = legacySha256('Hex-Legacy-2026!');
    const legacyPlainValue = 'Jawne-Legacy-2026!';
    const newResetPass = 'Nowe-Bezpieczne-Haslo-P156!';
    const adminResetPass = 'Nowe-Haslo-Od-Admina-P156!';

    const users = [
      { id: 'usr-admin', name: 'Admin', email: 'admin@pracownia.pl', role: 'admin', isApproved: true, passwordHash: adminHash },
      { id: 'usr-sha', name: 'Sha User', email: 'sha@pracownia.pl', role: 'developer', isApproved: true, passwordHash: legacyShaValue },
      { id: 'usr-hex', name: 'Hex User', email: 'hex@pracownia.pl', role: 'developer', isApproved: true, passwordHash: legacyHexValue },
      { id: 'usr-plain', name: 'Plain User', email: 'plain@pracownia.pl', role: 'developer', isApproved: true, password: legacyPlainValue },
    ];
    expect(countLegacyPasswordUsers(users)).toBe(3);

    const warnSpy = vi.spyOn(logger, 'warn');
    ctx = await startTestServer({}, { initialized: true, users, projects: [], tasks: [] });

    const legacyWarnings = warnSpy.mock.calls.filter(([msg]) =>
      String(msg).includes('starym formatem hasła')
    );
    expect(legacyWarnings).toHaveLength(1);
    const warningMsg = String(legacyWarnings[0][0]);
    expect(warningMsg).toContain('3');
    expect(warningMsg).toMatch(/resetu|zresetować/i);
    expect(warningMsg).not.toContain('sha@pracownia.pl');
    expect(warningMsg).not.toContain('legacy');

    // Referencyjna odpowiedź dla nieistniejącego konta
    const dummySalt = DUMMY_SCRYPT_HASH.split('$')[4];
    const scryptSpy = vi.spyOn(crypto, 'scrypt');

    const unknownRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'brak@pracownia.pl', password: 'Cos-Losowego-123!' }),
    });
    const unknownBody = await unknownRes.json();
    expect(unknownRes.status).toBe(401);

    // Próby logowania na wszystkie 3 stare konta (poprawną starą wartością i samą zapisaną wartością)
    const loginAttempts = [
      { email: 'sha@pracownia.pl', password: legacyPass },
      { email: 'sha@pracownia.pl', password: legacyShaValue },
      { email: 'hex@pracownia.pl', password: 'Hex-Legacy-2026!' },
      { email: 'hex@pracownia.pl', password: legacyHexValue },
      { email: 'plain@pracownia.pl', password: legacyPlainValue },
    ];

    for (const attempt of loginAttempts) {
      scryptSpy.mockClear();
      const res = await fetch(`${ctx.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(attempt),
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(unknownBody);
      expect(scryptSpy).toHaveBeenCalledTimes(1);
      expect(scryptSpy.mock.calls[0][1]).toBe(dummySalt);
    }

    // Dane kont w app_state.json nie zostały automatycznie zmienione ani usunięte
    const untouchedState = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'app_state.json'), 'utf8'));
    expect(untouchedState.users.find((u: any) => u.id === 'usr-sha').passwordHash).toBe(legacyShaValue);
    expect(untouchedState.users.find((u: any) => u.id === 'usr-hex').passwordHash).toBe(legacyHexValue);
    expect(untouchedState.users.find((u: any) => u.id === 'usr-plain').password).toBe(legacyPlainValue);

    // Logowanie admina (scrypt) działa i pozwala włączyć SMTP dla testu resetu e-mailowego
    const adminLoginRes = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@pracownia.pl', password: adminPass }),
    });
    expect(adminLoginRes.status).toBe(200);
    const adminCookie = extractSessionCookie(adminLoginRes);

    const smtpRes = await fetch(`${ctx.baseUrl}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        currentPassword: adminPass,
        smtp: { host: 'smtp.pracownia.pl', port: 587, fromAddress: 'biuro@pracownia.pl' },
      }),
    });
    expect(smtpRes.status).toBe(200);

    // Reset hasła przez e-mail naprawia stare konto SHA-256
    let capturedCode = '';
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
      sendMail: vi.fn(async (mail: any) => {
        const m = String(mail.text || '').match(/(\d{6})/);
        if (m) capturedCode = m[1];
        return { messageId: 'p156-reset' };
      }),
    } as any);

    const reqResetRes = await fetch(`${ctx.baseUrl}/api/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sha@pracownia.pl' }),
    });
    expect(reqResetRes.status).toBe(200);
    expect(capturedCode).toMatch(/^\d{6}$/);

    const verifyResetRes = await fetch(`${ctx.baseUrl}/api/auth/password-reset/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sha@pracownia.pl', code: capturedCode }),
    });
    expect(verifyResetRes.status).toBe(200);
    const { verifiedTicket } = await verifyResetRes.json();

    const confirmResetRes = await fetch(`${ctx.baseUrl}/api/auth/password-reset/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sha@pracownia.pl', verifiedTicket, newPassword: newResetPass }),
    });
    expect(confirmResetRes.status).toBe(200);

    // Reset przez administratora naprawia również konto z hasłem jawnym i usuwa pole password
    const adminResetRes = await fetch(`${ctx.baseUrl}/api/users/usr-plain/password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ newPassword: adminResetPass }),
    });
    expect(adminResetRes.status).toBe(200);

    const afterResetState = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'app_state.json'), 'utf8'));
    const fixedShaUser = afterResetState.users.find((u: any) => u.id === 'usr-sha');
    expect(isScryptHashCurrent(fixedShaUser.passwordHash)).toBe(true);
    const fixedPlainUser = afterResetState.users.find((u: any) => u.id === 'usr-plain');
    expect(isScryptHashCurrent(fixedPlainUser.passwordHash)).toBe(true);
    expect(fixedPlainUser.password).toBeUndefined();
    expect(countLegacyPasswordUsers(afterResetState.users)).toBe(1); // zostało tylko usr-hex

    // Stare hasło nadal nie działa, a nowe hasło loguje się poprawnie
    const shaOldLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sha@pracownia.pl', password: legacyPass }),
    });
    expect(shaOldLogin.status).toBe(401);

    const shaNewLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sha@pracownia.pl', password: newResetPass }),
    });
    expect(shaNewLogin.status).toBe(200);

    const plainNewLogin = await fetch(`${ctx.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'plain@pracownia.pl', password: adminResetPass }),
    });
    expect(plainNewLogin.status).toBe(200);
  });
});
