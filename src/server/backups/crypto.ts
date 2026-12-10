import crypto from 'crypto';

const SALTED_PREFIX = Buffer.from('Salted__', 'ascii');
const SALT_BYTES = 8;
const KEY_BYTES = 32;
const IV_BYTES = 16;
const PBKDF2_ITERATIONS = 600_000;

/**
 * Szyfruje bufor w formacie w pełni kompatybilnym z:
 * openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt
 */
export function encryptBufferOpenSslAes256Cbc(plaintext: Buffer, passphrase: string): Buffer {
  if (!passphrase || typeof passphrase !== 'string') {
    throw new Error('Hasło szyfrowania kopii zapasowej nie może być puste.');
  }

  const salt = crypto.randomBytes(SALT_BYTES);
  const derived = crypto.pbkdf2Sync(
    Buffer.from(passphrase, 'utf8'),
    salt,
    PBKDF2_ITERATIONS,
    KEY_BYTES + IV_BYTES,
    'sha256'
  );
  const key = derived.subarray(0, KEY_BYTES);
  const iv = derived.subarray(KEY_BYTES, KEY_BYTES + IV_BYTES);

  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);

  return Buffer.concat([SALTED_PREFIX, salt, ciphertext]);
}

/**
 * Odszyfrowuje bufor utworzony za pomocą OpenSSL AES-256-CBC PBKDF2 (600 000 iteracji).
 */
export function decryptBufferOpenSslAes256Cbc(encrypted: Buffer, passphrase: string): Buffer {
  if (!Buffer.isBuffer(encrypted) || encrypted.length < SALTED_PREFIX.length + SALT_BYTES + 1) {
    throw new Error('Nieprawidłowy format zaszyfrowanej kopii zapasowej.');
  }
  if (!encrypted.subarray(0, SALTED_PREFIX.length).equals(SALTED_PREFIX)) {
    throw new Error('Brak nagłówka OpenSSL Salted__ w pliku kopii zapasowej.');
  }

  const salt = encrypted.subarray(SALTED_PREFIX.length, SALTED_PREFIX.length + SALT_BYTES);
  const ciphertext = encrypted.subarray(SALTED_PREFIX.length + SALT_BYTES);

  const derived = crypto.pbkdf2Sync(
    Buffer.from(passphrase, 'utf8'),
    salt,
    PBKDF2_ITERATIONS,
    KEY_BYTES + IV_BYTES,
    'sha256'
  );
  const key = derived.subarray(0, KEY_BYTES);
  const iv = derived.subarray(KEY_BYTES, KEY_BYTES + IV_BYTES);

  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Wyznacza odcisk klucza hosta SSH w formacie OpenSSH SHA-256 (np. SHA256:...).
 */
export function formatSshHostKeyFingerprint(keyData: Buffer | string): string {
  if (typeof keyData === 'string') {
    const trimmed = keyData.trim();
    if (trimmed.startsWith('SHA256:')) {
      return trimmed;
    }
    const b64 = crypto.createHash('sha256').update(trimmed, 'utf8').digest('base64').replace(/=+$/, '');
    return `SHA256:${b64}`;
  }
  const b64 = crypto.createHash('sha256').update(keyData).digest('base64').replace(/=+$/, '');
  return `SHA256:${b64}`;
}
