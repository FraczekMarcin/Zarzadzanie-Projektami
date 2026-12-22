import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DUMMY_SCRYPT_HASH } from '../server/config.js';
import {
  SCRYPT_CURRENT_N,
  SCRYPT_CURRENT_P,
  SCRYPT_CURRENT_R,
  SCRYPT_KEY_LEN,
  SCRYPT_MAX_CONCURRENT,
  createScryptSemaphore,
  hashPasswordScrypt,
  isScryptHashCurrent,
  parseScryptHash,
  verifyAndMigratePassword,
  verifyPasswordScrypt,
} from '../server/security.js';
import type { StateStore } from '../server/state.js';

function makeLegacyFourPartHash(password: string, N = 16384): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(password, salt, SCRYPT_KEY_LEN, { N, r: 8, p: 1 }, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(`scrypt$${N}$${salt}$${derivedKey.toString('hex')}`);
    });
  });
}

function makeSixPartHash(password: string, N: number, r: number, p: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    const maxmem = 128 * N * r * 2;
    crypto.scrypt(password, salt, SCRYPT_KEY_LEN, { N, r, p, maxmem }, (err, derivedKey) => {
      if (err) return reject(err);
      resolve(`scrypt$${N}$${r}$${p}$${salt}$${derivedKey.toString('hex')}`);
    });
  });
}

describe('P149 – mocniejsze parametry scrypt, podniesienie przy logowaniu i limit równoległości', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('zapisuje nowe hasła w 6-częściowym formacie scrypt$65536$8$2$sól$hash i weryfikuje poprawnie', async () => {
    const password = 'Bardzo-Silne-Haslo-P149!';
    const hash = await hashPasswordScrypt(password);
    const parts = hash.split('$');
    expect(parts.length).toBe(6);
    expect(parts[0]).toBe('scrypt');
    expect(parts[1]).toBe(String(SCRYPT_CURRENT_N));
    expect(parts[2]).toBe(String(SCRYPT_CURRENT_R));
    expect(parts[3]).toBe(String(SCRYPT_CURRENT_P));
    expect(parts[4]).toMatch(/^[0-9a-f]{32}$/);
    expect(parts[5]).toMatch(/^[0-9a-f]{128}$/);
    expect(isScryptHashCurrent(hash)).toBe(true);

    expect(await verifyPasswordScrypt(password, hash)).toBe(true);
    expect(await verifyPasswordScrypt('Niepoprawne-Haslo!', hash)).toBe(false);
  });

  it('nadal weryfikuje stary 4-częściowy format scrypt$N$sól$hash (r=8, p=1)', async () => {
    const password = 'Stare-Haslo-4Part-2026!';
    const legacyHash = await makeLegacyFourPartHash(password, 16384);
    expect(legacyHash.split('$').length).toBe(4);
    expect(isScryptHashCurrent(legacyHash)).toBe(false);

    expect(await verifyPasswordScrypt(password, legacyHash)).toBe(true);
    expect(await verifyPasswordScrypt('Zle-Haslo', legacyHash)).toBe(false);
  });

  it('odrzuca parametry spoza rozsądnego zakresu i uszkodzone hasze bez wywoływania crypto.scrypt', async () => {
    const scryptSpy = vi.spyOn(crypto, 'scrypt');
    const validSalt = '0123456789abcdef0123456789abcdef';
    const validHex = 'ab'.repeat(SCRYPT_KEY_LEN);

    const invalidHashes = [
      `scrypt$262144$8$2$${validSalt}$${validHex}`, // N > SCRYPT_MAX_N
      `scrypt$1048576$8$2$${validSalt}$${validHex}`, // bardzo wysokie N
      `scrypt$512$8$2$${validSalt}$${validHex}`, // N < SCRYPT_MIN_N
      `scrypt$12345$8$2$${validSalt}$${validHex}`, // N nie jest potęgą dwójki
      `scrypt$16384abc$8$2$${validSalt}$${validHex}`, // nienumeryczne N
      `scrypt$65536$64$2$${validSalt}$${validHex}`, // r > SCRYPT_MAX_R
      `scrypt$65536$0$2$${validSalt}$${validHex}`, // r = 0
      `scrypt$65536$8$16$${validSalt}$${validHex}`, // p > SCRYPT_MAX_P
      `scrypt$65536$8$0$${validSalt}$${validHex}`, // p = 0
      `scrypt$131072$16$1$${validSalt}$${validHex}`, // przekroczony limit szacowanej pamięci
      `scrypt$16384$${validSalt}`, // 3 części
      `scrypt$16384$8$${validSalt}$${validHex}`, // 5 części
      `scrypt$16384$8$1$1$${validSalt}$${validHex}`, // 7 części
      `scrypt$65536$8$2$${validSalt}$abcd`, // za krótki hash
      `scrypt$65536$8$2$${validSalt}$${'zz'.repeat(SCRYPT_KEY_LEN)}`, // nie-hex
      `scrypt$65536$8$2$$${validHex}`, // pusta sól
    ];

    for (const h of invalidHashes) {
      expect(parseScryptHash(h), `parseScryptHash(${h})`).toBeNull();
      expect(await verifyPasswordScrypt('test', h), `verifyPasswordScrypt(${h})`).toBe(false);
    }
    expect(scryptSpy).not.toHaveBeenCalled();

    // Silniejszy poprawny hash nie jest uznawany za słabszy
    expect(isScryptHashCurrent(`scrypt$131072$8$2$${validSalt}$${validHex}`)).toBe(true);
  });

  it('podnosi słabszy hash (4-częściowy oraz 6-częściowy z niższym N/p) po poprawnym logowaniu, a nie przy złym haśle', async () => {
    const saveMock = vi.fn(async () => {});
    const mockStateStore = {
      saveStateAtomicAsync: saveMock,
    } as unknown as StateStore;

    // 1. 4-częściowy stary hash
    const pass1 = 'Haslo-Upgrade-4Part!';
    const user1: any = { id: 'u1', passwordHash: await makeLegacyFourPartHash(pass1, 16384) };
    expect(await verifyAndMigratePassword(user1, 'Zle-Haslo', mockStateStore)).toBe(false);
    expect(saveMock).not.toHaveBeenCalled();
    expect(user1.passwordHash.split('$').length).toBe(4);

    expect(await verifyAndMigratePassword(user1, pass1, mockStateStore)).toBe(true);
    expect(isScryptHashCurrent(user1.passwordHash)).toBe(true);
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(await verifyPasswordScrypt(pass1, user1.passwordHash)).toBe(true);

    // 2. Kolejne logowanie już aktualnym hashem -> brak przeliczania i brak zapisu
    saveMock.mockClear();
    const currentHashBefore = user1.passwordHash;
    expect(await verifyAndMigratePassword(user1, pass1, mockStateStore)).toBe(true);
    expect(user1.passwordHash).toBe(currentHashBefore);
    expect(saveMock).not.toHaveBeenCalled();

    // 3. 6-częściowy hash z niższym N/p
    const pass2 = 'Haslo-Upgrade-6PartWeak!';
    const user2: any = { id: 'u2', passwordHash: await makeSixPartHash(pass2, 16384, 8, 1) };
    expect(isScryptHashCurrent(user2.passwordHash)).toBe(false);
    expect(await verifyAndMigratePassword(user2, pass2, mockStateStore)).toBe(true);
    expect(isScryptHashCurrent(user2.passwordHash)).toBe(true);
    expect(saveMock).toHaveBeenCalledTimes(1);

    // 4. 6-częściowy hash z aktualnym N=65536, r=8, ale p=1 -> podnoszony do p=2
    saveMock.mockClear();
    const pass3 = 'Haslo-Upgrade-LowP!';
    const user3: any = { id: 'u3', passwordHash: await makeSixPartHash(pass3, 65536, 8, 1) };
    expect(isScryptHashCurrent(user3.passwordHash)).toBe(false);
    expect(await verifyAndMigratePassword(user3, pass3, mockStateStore)).toBe(true);
    expect(isScryptHashCurrent(user3.passwordHash)).toBe(true);
    expect(saveMock).toHaveBeenCalledTimes(1);
  });

  it('DUMMY_SCRYPT_HASH używa dokładnie tych samych parametrów co nowe hasze', () => {
    const parsed = parseScryptHash(DUMMY_SCRYPT_HASH);
    expect(parsed).not.toBeNull();
    expect(parsed?.isSixPart).toBe(true);
    expect(parsed?.N).toBe(SCRYPT_CURRENT_N);
    expect(parsed?.r).toBe(SCRYPT_CURRENT_R);
    expect(parsed?.p).toBe(SCRYPT_CURRENT_P);
    expect(isScryptHashCurrent(DUMMY_SCRYPT_HASH)).toBe(true);
  });

  it('ogranicza równoległość operacji scrypt do SCRYPT_MAX_CONCURRENT i obsługuje timeout kolejki', async () => {
    let activeCalls = 0;
    let maxConcurrentSeen = 0;
    const realScrypt = crypto.scrypt.bind(crypto);

    vi.spyOn(crypto, 'scrypt').mockImplementation(((
      password: any,
      salt: any,
      keylen: any,
      options: any,
      cb: any
    ) => {
      activeCalls += 1;
      maxConcurrentSeen = Math.max(maxConcurrentSeen, activeCalls);
      const callback = typeof options === 'function' ? options : cb;
      const wrappedCb = (err: Error | null, derivedKey: Buffer) => {
        activeCalls -= 1;
        callback(err, derivedKey);
      };
      if (typeof options === 'function') {
        return realScrypt(password, salt, keylen, wrappedCb);
      }
      return realScrypt(password, salt, keylen, options, wrappedCb);
    }) as typeof crypto.scrypt);

    const results = await Promise.all([
      verifyPasswordScrypt('haslo-1', DUMMY_SCRYPT_HASH),
      verifyPasswordScrypt('haslo-2', DUMMY_SCRYPT_HASH),
      verifyPasswordScrypt('haslo-3', DUMMY_SCRYPT_HASH),
      verifyPasswordScrypt('haslo-4', DUMMY_SCRYPT_HASH),
      verifyPasswordScrypt('haslo-5', DUMMY_SCRYPT_HASH),
    ]);

    expect(results).toEqual([false, false, false, false, false]);
    expect(maxConcurrentSeen).toBeLessThanOrEqual(SCRYPT_MAX_CONCURRENT);
    expect(maxConcurrentSeen).toBeGreaterThanOrEqual(1);

    // Timeout kolejki semafora
    const sem = createScryptSemaphore(1, 30);
    const releaseFirst = await sem.acquire();
    await expect(sem.acquire()).rejects.toThrow(/kolejce operacji scrypt/i);
    releaseFirst();
    const releaseAfter = await sem.acquire();
    releaseAfter();
  });
});
