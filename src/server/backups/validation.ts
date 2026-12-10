import crypto from 'crypto';
import net from 'net';
import path from 'path';
import { hasForbiddenKeys } from '../../utils/access.js';
import { encryptSecret } from '../../utils/secretBox.js';
import {
  BACKUP_DEFAULT_LOCAL_MAX_AGE_DAYS,
  BACKUP_DEFAULT_LOCAL_MAX_COPIES,
  BACKUP_DEFAULT_LOCAL_MIN_KEEP,
  BACKUP_DEFAULT_REMOTE_RETENTION,
  BACKUP_MAX_TARGETS,
  BACKUP_TARGET_TYPES,
  BackupLocalRetentionConfig,
  BackupScheduleConfig,
  BackupTargetType,
  DEFAULT_BACKUP_SCHEDULE,
  DEFAULT_LOCAL_RETENTION,
  HostKeyChangedError,
  SmbProtocol,
  StoredBackupsSettings,
  StoredBackupTarget,
} from './types.js';

const CONTROL_OR_NEWLINE_REGEX = /[\r\n\0]/;
const SHELL_META_REGEX = /["'`$\\;|&><*?{}()[\]]/;
const TARGET_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_HOST_REGEX = /^[a-zA-Z0-9.-]{1,253}$/;
const SAFE_SMB_SHARE_REGEX = /^[a-zA-Z0-9._ -]{1,80}$/;
const SAFE_SMB_DOMAIN_REGEX = /^[a-zA-Z0-9._-]{0,64}$/;
const MANAGED_BACKUP_FILENAME_REGEX = /^app_state_[A-Za-z0-9_-]+\.json\.gz(?:\.enc)?$/;

const BLOCKED_LOCAL_ROOTS = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib64',
  '/proc',
  '/root',
  '/sbin',
  '/sys',
  '/usr',
  '/var/run',
]);

/**
 * Ścisły wzorzec nazw plików kopii zapasowych zarządzanych przez retencję (lokalną i zdalną).
 * Chroni przed przypadkowym usunięciem innych plików w docelowym katalogu.
 */
export function isManagedBackupFilename(filename: unknown): boolean {
  if (typeof filename !== 'string') return false;
  const trimmed = filename.trim();
  if (!trimmed || trimmed !== filename) return false;
  if (trimmed.startsWith('.') || trimmed.includes('/') || trimmed.includes('\\')) return false;
  if (trimmed.includes('.tmp')) return false;
  return MANAGED_BACKUP_FILENAME_REGEX.test(trimmed);
}

export function validateBackupHost(rawHost: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof rawHost !== 'string') {
    return { ok: false, error: 'Adres serwera (host) musi być ciągiem znaków.' };
  }
  const trimmed = rawHost.trim();
  if (!trimmed) {
    return { ok: false, error: 'Adres serwera (host) nie może być pusty.' };
  }
  if (trimmed.length > 253 || CONTROL_OR_NEWLINE_REGEX.test(trimmed) || /\s/.test(trimmed)) {
    return { ok: false, error: 'Adres serwera (host) zawiera niedozwolone znaki lub jest zbyt długi.' };
  }
  if (trimmed.includes('..') || trimmed.startsWith('-')) {
    return { ok: false, error: 'Nieprawidłowy adres serwera (host).' };
  }

  const ipv6Candidate = trimmed.replace(/^\[|\]$/g, '');
  if (net.isIP(ipv6Candidate) !== 0) {
    return { ok: true, value: ipv6Candidate };
  }

  if (!SAFE_HOST_REGEX.test(trimmed) || trimmed.startsWith('.') || trimmed.endsWith('.')) {
    return { ok: false, error: 'Adres serwera (host) może zawierać wyłącznie litery, cyfry, kropki i myślniki.' };
  }

  return { ok: true, value: trimmed };
}

export function validatePortNumber(
  rawPort: unknown,
  defaultPort: number
): { ok: true; value: number } | { ok: false; error: string } {
  if (rawPort === undefined || rawPort === null || rawPort === '') {
    return { ok: true, value: defaultPort };
  }
  const parsed =
    typeof rawPort === 'number'
      ? rawPort
      : typeof rawPort === 'string' && rawPort.trim() !== ''
      ? Number(rawPort.trim())
      : NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return { ok: false, error: 'Port musi być liczbą całkowitą z zakresu od 1 do 65535.' };
  }
  return { ok: true, value: parsed };
}

export function validateRemotePosixPath(
  rawPath: unknown,
  fallback: string = '/'
): { ok: true; value: string } | { ok: false; error: string } {
  if (rawPath === undefined || rawPath === null) {
    return { ok: true, value: fallback };
  }
  if (typeof rawPath !== 'string') {
    return { ok: false, error: 'Ścieżka zdalna musi być ciągiem znaków.' };
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: true, value: fallback };
  }
  if (trimmed.length > 240 || CONTROL_OR_NEWLINE_REGEX.test(trimmed)) {
    return { ok: false, error: 'Ścieżka zdalna jest zbyt długa lub zawiera znaki kontrolne.' };
  }
  if (trimmed.includes('\\') || SHELL_META_REGEX.test(trimmed)) {
    return { ok: false, error: 'Ścieżka zdalna zawiera niedozwolone znaki.' };
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      return { ok: false, error: 'Ścieżka zdalna nie może zawierać segmentów "." ani "..".' };
    }
  }
  const isAbs = trimmed.startsWith('/');
  const cleanSegments = segments.filter(Boolean);
  if (cleanSegments.length === 0) {
    return { ok: true, value: isAbs ? '/' : '.' };
  }
  const normalized = (isAbs ? '/' : '') + cleanSegments.join('/');
  return { ok: true, value: normalized };
}

export function validateLocalDirectoryPath(
  rawDir: unknown
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof rawDir !== 'string') {
    return { ok: false, error: 'Ścieżka katalogu musi być ciągiem znaków.' };
  }
  const trimmed = rawDir.trim();
  if (!trimmed) {
    return { ok: false, error: 'Ścieżka katalogu nie może być pusta.' };
  }
  if (trimmed.length > 300 || CONTROL_OR_NEWLINE_REGEX.test(trimmed) || SHELL_META_REGEX.test(trimmed)) {
    return { ok: false, error: 'Ścieżka katalogu zawiera niedozwolone znaki lub jest zbyt długa.' };
  }
  if (trimmed.includes('\\')) {
    return { ok: false, error: 'Ścieżka katalogu musi używać separatorów POSIX "/".' };
  }
  const rawSegments = trimmed.split('/');
  if (rawSegments.includes('..') || rawSegments.includes('.')) {
    return { ok: false, error: 'Ścieżka katalogu nie może zawierać segmentów "." ani "..".' };
  }
  if (!path.posix.isAbsolute(trimmed)) {
    return { ok: false, error: 'Ścieżka katalogu docelowego musi być ścieżką bezwzględną.' };
  }
  const resolved = path.posix.resolve(trimmed);
  if (BLOCKED_LOCAL_ROOTS.has(resolved)) {
    return { ok: false, error: 'Wybrana ścieżka systemowa nie jest dozwolona jako katalog kopii zapasowych.' };
  }
  return { ok: true, value: resolved };
}

export function validateSmbShareName(
  rawShare: unknown
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof rawShare !== 'string') {
    return { ok: false, error: 'Nazwa udziału SMB musi być ciągiem znaków.' };
  }
  const trimmed = rawShare.trim();
  if (!trimmed) {
    return { ok: false, error: 'Nazwa udziału SMB nie może być pusta.' };
  }
  if (
    trimmed.length > 80 ||
    CONTROL_OR_NEWLINE_REGEX.test(trimmed) ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed === '.' ||
    !SAFE_SMB_SHARE_REGEX.test(trimmed)
  ) {
    return { ok: false, error: 'Nieprawidłowa nazwa udziału SMB.' };
  }
  return { ok: true, value: trimmed };
}

export function validateSmbSubdirectory(
  rawSubdir: unknown
): { ok: true; value: string } | { ok: false; error: string } {
  if (rawSubdir === undefined || rawSubdir === null) {
    return { ok: true, value: '' };
  }
  if (typeof rawSubdir !== 'string') {
    return { ok: false, error: 'Podkatalog SMB musi być ciągiem znaków.' };
  }
  const trimmed = rawSubdir.trim();
  if (!trimmed) {
    return { ok: true, value: '' };
  }
  if (
    trimmed.length > 200 ||
    CONTROL_OR_NEWLINE_REGEX.test(trimmed) ||
    trimmed.includes('\\') ||
    SHELL_META_REGEX.test(trimmed)
  ) {
    return { ok: false, error: 'Podkatalog SMB zawiera niedozwolone znaki.' };
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      return { ok: false, error: 'Podkatalog SMB nie może zawierać segmentów "." ani "..".' };
    }
    if (seg && !/^[a-zA-Z0-9._ -]{1,80}$/.test(seg)) {
      return { ok: false, error: 'Podkatalog SMB zawiera niedozwolone znaki.' };
    }
  }
  const cleanSegments = segments.filter(Boolean);
  return { ok: true, value: cleanSegments.join('/') };
}

export function validateTargetUser(
  rawUser: unknown,
  required: boolean
): { ok: true; value: string } | { ok: false; error: string } {
  if (rawUser === undefined || rawUser === null || rawUser === '') {
    if (required) {
      return { ok: false, error: 'Nazwa użytkownika jest wymagana dla tego typu celu.' };
    }
    return { ok: true, value: '' };
  }
  if (typeof rawUser !== 'string') {
    return { ok: false, error: 'Nazwa użytkownika musi być ciągiem znaków.' };
  }
  const trimmed = rawUser.trim();
  if (!trimmed) {
    if (required) {
      return { ok: false, error: 'Nazwa użytkownika nie może być pusta.' };
    }
    return { ok: true, value: '' };
  }
  if (trimmed.length > 128 || CONTROL_OR_NEWLINE_REGEX.test(trimmed) || /["'`]/.test(trimmed)) {
    return { ok: false, error: 'Nazwa użytkownika zawiera niedozwolone znaki.' };
  }
  return { ok: true, value: trimmed };
}

export function validateSmbDomain(
  rawDomain: unknown
): { ok: true; value: string } | { ok: false; error: string } {
  if (rawDomain === undefined || rawDomain === null || rawDomain === '') {
    return { ok: true, value: '' };
  }
  if (typeof rawDomain !== 'string') {
    return { ok: false, error: 'Domena SMB musi być ciągiem znaków.' };
  }
  const trimmed = rawDomain.trim();
  if (!SAFE_SMB_DOMAIN_REGEX.test(trimmed) || CONTROL_OR_NEWLINE_REGEX.test(trimmed)) {
    return { ok: false, error: 'Nieprawidłowa nazwa domeny SMB.' };
  }
  return { ok: true, value: trimmed };
}

export function normalizeScheduleConfig(raw?: Partial<BackupScheduleConfig> | null): BackupScheduleConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_BACKUP_SCHEDULE.enabled;
  const hour =
    typeof src.hour === 'number' && Number.isInteger(src.hour) && src.hour >= 0 && src.hour <= 23
      ? src.hour
      : DEFAULT_BACKUP_SCHEDULE.hour;
  const minute =
    typeof src.minute === 'number' && Number.isInteger(src.minute) && src.minute >= 0 && src.minute <= 59
      ? src.minute
      : DEFAULT_BACKUP_SCHEDULE.minute;
  const daysRaw = Array.isArray(src.daysOfWeek)
    ? Array.from(
        new Set(
          src.daysOfWeek.filter(
            (d): d is number => typeof d === 'number' && Number.isInteger(d) && d >= 1 && d <= 7
          )
        )
      ).sort((a, b) => a - b)
    : [];
  const daysOfWeek = daysRaw.length > 0 ? daysRaw : [...DEFAULT_BACKUP_SCHEDULE.daysOfWeek];

  return { enabled, hour, minute, daysOfWeek };
}

export function normalizeLocalRetentionConfig(
  raw?: Partial<BackupLocalRetentionConfig> | null
): BackupLocalRetentionConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const minKeep =
    typeof src.minKeep === 'number' &&
    Number.isInteger(src.minKeep) &&
    src.minKeep >= 1 &&
    src.minKeep <= 365
      ? src.minKeep
      : DEFAULT_LOCAL_RETENTION.minKeep;
  const maxCopiesRaw =
    typeof src.maxCopies === 'number' &&
    Number.isInteger(src.maxCopies) &&
    src.maxCopies >= 1 &&
    src.maxCopies <= 365
      ? src.maxCopies
      : DEFAULT_LOCAL_RETENTION.maxCopies;
  const maxCopies = Math.max(minKeep, maxCopiesRaw);
  const maxAgeDays =
    typeof src.maxAgeDays === 'number' &&
    Number.isInteger(src.maxAgeDays) &&
    src.maxAgeDays >= 1 &&
    src.maxAgeDays <= 3650
      ? src.maxAgeDays
      : DEFAULT_LOCAL_RETENTION.maxAgeDays;

  return { maxCopies, maxAgeDays, minKeep };
}

export interface BackupConfigValidationResult {
  ok: boolean;
  errors: string[];
  nextSettings?: StoredBackupsSettings;
  changedFields: string[];
}

export function validateAndBuildBackupsConfigUpdate(
  input: unknown,
  existing: StoredBackupsSettings,
  appSecret: string
): BackupConfigValidationResult {
  const errors: string[] = [];

  if (!input || typeof input !== 'object' || Array.isArray(input) || hasForbiddenKeys(input)) {
    return {
      ok: false,
      errors: ['Nieprawidłowy format konfiguracji kopii zapasowych.'],
      changedFields: [],
    };
  }

  const body = input as Record<string, any>;
  const changedFields: string[] = [];

  let nextPassphraseEncrypted = existing.passphraseEncrypted;
  if (body.clearPassphrase !== undefined) {
    if (typeof body.clearPassphrase !== 'boolean') {
      errors.push('Flaga usunięcia hasła szyfrowania kopii musi być wartością logiczną.');
    } else if (body.clearPassphrase) {
      if (nextPassphraseEncrypted) {
        changedFields.push('passphrase');
      }
      nextPassphraseEncrypted = undefined;
    }
  }
  if (body.passphrase !== undefined && body.clearPassphrase !== true) {
    if (typeof body.passphrase !== 'string') {
      errors.push('Hasło szyfrowania kopii zapasowej musi być ciągiem znaków.');
    } else if (body.passphrase.length > 500 || CONTROL_OR_NEWLINE_REGEX.test(body.passphrase)) {
      errors.push('Hasło szyfrowania kopii jest zbyt długie lub zawiera niedozwolone znaki.');
    } else if (body.passphrase.length > 0) {
      nextPassphraseEncrypted = encryptSecret(body.passphrase, appSecret);
      changedFields.push('passphrase');
    }
  }

  let nextSchedule = normalizeScheduleConfig(existing.schedule);
  if (body.schedule !== undefined) {
    if (!body.schedule || typeof body.schedule !== 'object' || Array.isArray(body.schedule) || hasForbiddenKeys(body.schedule)) {
      errors.push('Nieprawidłowy format sekcji harmonogramu kopii zapasowych.');
    } else {
      const s = body.schedule;
      const candidate: BackupScheduleConfig = { ...nextSchedule };
      if (s.enabled !== undefined) {
        if (typeof s.enabled !== 'boolean') {
          errors.push('Pole włączenia harmonogramu musi być wartością logiczną.');
        } else {
          candidate.enabled = s.enabled;
        }
      }
      if (s.hour !== undefined) {
        const h = typeof s.hour === 'number' ? s.hour : Number(s.hour);
        if (!Number.isInteger(h) || h < 0 || h > 23) {
          errors.push('Godzina harmonogramu kopii musi być liczbą całkowitą od 0 do 23.');
        } else {
          candidate.hour = h;
        }
      }
      if (s.minute !== undefined) {
        const m = typeof s.minute === 'number' ? s.minute : Number(s.minute);
        if (!Number.isInteger(m) || m < 0 || m > 59) {
          errors.push('Minuta harmonogramu kopii musi być liczbą całkowitą od 0 do 59.');
        } else {
          candidate.minute = m;
        }
      }
      if (s.daysOfWeek !== undefined) {
        if (!Array.isArray(s.daysOfWeek) || s.daysOfWeek.length === 0) {
          errors.push('Dni tygodnia harmonogramu muszą być niepustą tablicą liczb od 1 do 7.');
        } else {
          const validDays = new Set<number>();
          let bad = false;
          for (const d of s.daysOfWeek) {
            const num = typeof d === 'number' ? d : Number(d);
            if (!Number.isInteger(num) || num < 1 || num > 7) {
              bad = true;
              break;
            }
            validDays.add(num);
          }
          if (bad || validDays.size === 0) {
            errors.push('Dni tygodnia harmonogramu mogą zawierać wyłącznie liczby od 1 (pon.) do 7 (niedz.).');
          } else {
            candidate.daysOfWeek = Array.from(validDays).sort((a, b) => a - b);
          }
        }
      }
      if (JSON.stringify(candidate) !== JSON.stringify(nextSchedule)) {
        changedFields.push('schedule');
      }
      nextSchedule = candidate;
    }
  }

  let nextLocalRetention = normalizeLocalRetentionConfig(existing.localRetention);
  if (body.localRetention !== undefined) {
    if (
      !body.localRetention ||
      typeof body.localRetention !== 'object' ||
      Array.isArray(body.localRetention) ||
      hasForbiddenKeys(body.localRetention)
    ) {
      errors.push('Nieprawidłowy format ustawień retencji lokalnej.');
    } else {
      const lr = body.localRetention;
      const cand: BackupLocalRetentionConfig = { ...nextLocalRetention };
      if (lr.minKeep !== undefined) {
        const val = typeof lr.minKeep === 'number' ? lr.minKeep : Number(lr.minKeep);
        if (!Number.isInteger(val) || val < 1 || val > 365) {
          errors.push('Minimalna liczba kopii lokalnych musi wynosić od 1 do 365.');
        } else {
          cand.minKeep = val;
        }
      }
      if (lr.maxCopies !== undefined) {
        const val = typeof lr.maxCopies === 'number' ? lr.maxCopies : Number(lr.maxCopies);
        if (!Number.isInteger(val) || val < 1 || val > 365) {
          errors.push('Maksymalna liczba kopii lokalnych musi wynosić od 1 do 365.');
        } else {
          cand.maxCopies = val;
        }
      }
      if (lr.maxAgeDays !== undefined) {
        const val = typeof lr.maxAgeDays === 'number' ? lr.maxAgeDays : Number(lr.maxAgeDays);
        if (!Number.isInteger(val) || val < 1 || val > 3650) {
          errors.push('Maksymalny wiek kopii lokalnych (w dniach) musi wynosić od 1 do 3650.');
        } else {
          cand.maxAgeDays = val;
        }
      }
      if (cand.maxCopies < cand.minKeep) {
        errors.push('Maksymalna liczba kopii lokalnych nie może być mniejsza niż minimalna liczba kopii.');
      }
      if (JSON.stringify(cand) !== JSON.stringify(nextLocalRetention)) {
        changedFields.push('localRetention');
      }
      nextLocalRetention = cand;
    }
  }

  let nextTargets: StoredBackupTarget[] = Array.isArray(existing.targets)
    ? existing.targets.map((t) => ({ ...t }))
    : [];

  if (body.targets !== undefined) {
    if (!Array.isArray(body.targets)) {
      errors.push('Lista celów kopii zapasowych musi być tablicą.');
    } else if (body.targets.length > BACKUP_MAX_TARGETS) {
      errors.push(`Maksymalna liczba celów kopii zapasowych wynosi ${BACKUP_MAX_TARGETS}.`);
    } else {
      const existingById = new Map<string, StoredBackupTarget>();
      for (const oldTarget of nextTargets) {
        existingById.set(oldTarget.id, oldTarget);
      }

      const seenIds = new Set<string>();
      const builtTargets: StoredBackupTarget[] = [];

      for (let i = 0; i < body.targets.length; i++) {
        const rawT = body.targets[i];
        const prefix = `Cel #${i + 1}: `;
        if (!rawT || typeof rawT !== 'object' || Array.isArray(rawT) || hasForbiddenKeys(rawT)) {
          errors.push(`${prefix}Nieprawidłowy format definicji celu.`);
          continue;
        }

        let targetId = typeof rawT.id === 'string' ? rawT.id.trim() : '';
        if (!targetId) {
          targetId = `target_${crypto.randomBytes(6).toString('hex')}`;
        } else if (!TARGET_ID_REGEX.test(targetId)) {
          errors.push(`${prefix}Identyfikator celu zawiera niedozwolone znaki.`);
          continue;
        }
        if (seenIds.has(targetId)) {
          errors.push(`${prefix}Zduplikowany identyfikator celu "${targetId}".`);
          continue;
        }
        seenIds.add(targetId);

        const prevTarget = existingById.get(targetId);

        const rawType = rawT.type;
        if (typeof rawType !== 'string' || !BACKUP_TARGET_TYPES.includes(rawType as BackupTargetType)) {
          errors.push(`${prefix}Nieobsługiwany typ celu (dozwolone: directory, ftp, ftps, sftp, smb).`);
          continue;
        }
        const targetType = rawType as BackupTargetType;

        const nameRaw = typeof rawT.name === 'string' ? rawT.name.trim() : '';
        if (!nameRaw || nameRaw.length > 80 || CONTROL_OR_NEWLINE_REGEX.test(nameRaw)) {
          errors.push(`${prefix}Nazwa celu musi mieć od 1 do 80 znaków bez znaków kontrolnych.`);
          continue;
        }

        const enabled = rawT.enabled !== undefined ? Boolean(rawT.enabled) : true;
        if (rawT.enabled !== undefined && typeof rawT.enabled !== 'boolean') {
          errors.push(`${prefix}Pole "enabled" musi być wartością logiczną.`);
          continue;
        }

        const retentionRaw =
          rawT.retention !== undefined
            ? typeof rawT.retention === 'number'
              ? rawT.retention
              : Number(rawT.retention)
            : BACKUP_DEFAULT_REMOTE_RETENTION;
        if (!Number.isInteger(retentionRaw) || retentionRaw < 1 || retentionRaw > 365) {
          errors.push(`${prefix}Retencja zdalna musi być liczbą całkowitą od 1 do 365.`);
          continue;
        }

        const built: StoredBackupTarget = {
          id: targetId,
          name: nameRaw,
          type: targetType,
          enabled,
          retention: retentionRaw,
        };

        if (targetType === 'directory') {
          const dirCheck = validateLocalDirectoryPath(rawT.directoryPath);
          if (!dirCheck.ok) {
            errors.push(`${prefix}${dirCheck.error}`);
            continue;
          }
          built.directoryPath = dirCheck.value;
        } else if (targetType === 'ftp' || targetType === 'ftps') {
          const hostCheck = validateBackupHost(rawT.host);
          if (!hostCheck.ok) {
            errors.push(`${prefix}${hostCheck.error}`);
            continue;
          }
          const portCheck = validatePortNumber(rawT.port, 21);
          if (!portCheck.ok) {
            errors.push(`${prefix}${portCheck.error}`);
            continue;
          }
          const userCheck = validateTargetUser(rawT.user, true);
          if (!userCheck.ok) {
            errors.push(`${prefix}${userCheck.error}`);
            continue;
          }
          const pathCheck = validateRemotePosixPath(rawT.remotePath, '/');
          if (!pathCheck.ok) {
            errors.push(`${prefix}${pathCheck.error}`);
            continue;
          }
          if (rawT.passive !== undefined && typeof rawT.passive !== 'boolean') {
            errors.push(`${prefix}Opcja trybu pasywnego musi być wartością logiczną.`);
            continue;
          }
          if (rawT.allowSelfSigned !== undefined && typeof rawT.allowSelfSigned !== 'boolean') {
            errors.push(`${prefix}Opcja akceptacji samopodpisanego certyfikatu musi być wartością logiczną.`);
            continue;
          }

          let passwordEncrypted = prevTarget?.passwordEncrypted;
          if (rawT.clearPassword === true) {
            passwordEncrypted = undefined;
          } else if (typeof rawT.password === 'string' && rawT.password.length > 0) {
            if (rawT.password.length > 500 || CONTROL_OR_NEWLINE_REGEX.test(rawT.password)) {
              errors.push(`${prefix}Hasło zawiera niedozwolone znaki lub jest zbyt długie.`);
              continue;
            }
            passwordEncrypted = encryptSecret(rawT.password, appSecret);
          }

          built.host = hostCheck.value;
          built.port = portCheck.value;
          built.user = userCheck.value;
          if (passwordEncrypted) built.passwordEncrypted = passwordEncrypted;
          built.remotePath = pathCheck.value;
          built.passive = rawT.passive !== undefined ? rawT.passive : true;
          built.allowSelfSigned = rawT.allowSelfSigned !== undefined ? rawT.allowSelfSigned : false;
        } else if (targetType === 'sftp') {
          const hostCheck = validateBackupHost(rawT.host);
          if (!hostCheck.ok) {
            errors.push(`${prefix}${hostCheck.error}`);
            continue;
          }
          const portCheck = validatePortNumber(rawT.port, 22);
          if (!portCheck.ok) {
            errors.push(`${prefix}${portCheck.error}`);
            continue;
          }
          const userCheck = validateTargetUser(rawT.user, true);
          if (!userCheck.ok) {
            errors.push(`${prefix}${userCheck.error}`);
            continue;
          }
          const pathCheck = validateRemotePosixPath(rawT.remotePath, '/');
          if (!pathCheck.ok) {
            errors.push(`${prefix}${pathCheck.error}`);
            continue;
          }

          let passwordEncrypted = prevTarget?.passwordEncrypted;
          if (rawT.clearPassword === true) {
            passwordEncrypted = undefined;
          } else if (typeof rawT.password === 'string' && rawT.password.length > 0) {
            if (rawT.password.length > 500 || CONTROL_OR_NEWLINE_REGEX.test(rawT.password)) {
              errors.push(`${prefix}Hasło zawiera niedozwolone znaki lub jest zbyt długie.`);
              continue;
            }
            passwordEncrypted = encryptSecret(rawT.password, appSecret);
          }

          let privateKeyEncrypted = prevTarget?.privateKeyEncrypted;
          if (rawT.clearPrivateKey === true) {
            privateKeyEncrypted = undefined;
          } else if (typeof rawT.privateKey === 'string' && rawT.privateKey.trim().length > 0) {
            if (rawT.privateKey.length > 16_384 || rawT.privateKey.includes('\0')) {
              errors.push(`${prefix}Klucz prywatny SSH przekracza dozwolony rozmiar lub zawiera znak NUL.`);
              continue;
            }
            privateKeyEncrypted = encryptSecret(rawT.privateKey.trim(), appSecret);
          }

          let privateKeyPassphraseEncrypted = prevTarget?.privateKeyPassphraseEncrypted;
          if (rawT.clearPrivateKeyPassphrase === true) {
            privateKeyPassphraseEncrypted = undefined;
          } else if (
            typeof rawT.privateKeyPassphrase === 'string' &&
            rawT.privateKeyPassphrase.length > 0
          ) {
            if (
              rawT.privateKeyPassphrase.length > 500 ||
              CONTROL_OR_NEWLINE_REGEX.test(rawT.privateKeyPassphrase)
            ) {
              errors.push(`${prefix}Hasło klucza prywatnego zawiera niedozwolone znaki.`);
              continue;
            }
            privateKeyPassphraseEncrypted = encryptSecret(rawT.privateKeyPassphrase, appSecret);
          }

          if (!passwordEncrypted && !privateKeyEncrypted) {
            errors.push(`${prefix}Cel SFTP wymaga podania hasła lub klucza prywatnego SSH.`);
            continue;
          }

          const sameEndpoint =
            prevTarget?.type === 'sftp' &&
            prevTarget.host === hostCheck.value &&
            (prevTarget.port ?? 22) === portCheck.value;

          built.host = hostCheck.value;
          built.port = portCheck.value;
          built.user = userCheck.value;
          if (passwordEncrypted) built.passwordEncrypted = passwordEncrypted;
          if (privateKeyEncrypted) built.privateKeyEncrypted = privateKeyEncrypted;
          if (privateKeyPassphraseEncrypted) {
            built.privateKeyPassphraseEncrypted = privateKeyPassphraseEncrypted;
          }
          built.remotePath = pathCheck.value;
          if (sameEndpoint && prevTarget?.trustedHostKeyFingerprint) {
            built.trustedHostKeyFingerprint = prevTarget.trustedHostKeyFingerprint;
          }
          if (sameEndpoint && prevTarget?.pendingHostKeyFingerprint) {
            built.pendingHostKeyFingerprint = prevTarget.pendingHostKeyFingerprint;
            if (prevTarget.hostKeyChangedAt) {
              built.hostKeyChangedAt = prevTarget.hostKeyChangedAt;
            }
          }
        } else if (targetType === 'smb') {
          const hostCheck = validateBackupHost(rawT.host);
          if (!hostCheck.ok) {
            errors.push(`${prefix}${hostCheck.error}`);
            continue;
          }
          const shareCheck = validateSmbShareName(rawT.share);
          if (!shareCheck.ok) {
            errors.push(`${prefix}${shareCheck.error}`);
            continue;
          }
          const subdirCheck = validateSmbSubdirectory(rawT.subdirectory);
          if (!subdirCheck.ok) {
            errors.push(`${prefix}${subdirCheck.error}`);
            continue;
          }
          const userCheck = validateTargetUser(rawT.user, true);
          if (!userCheck.ok) {
            errors.push(`${prefix}${userCheck.error}`);
            continue;
          }
          const domainCheck = validateSmbDomain(rawT.domain);
          if (!domainCheck.ok) {
            errors.push(`${prefix}${domainCheck.error}`);
            continue;
          }
          const protoRaw = rawT.smbProtocol ?? 'SMB3';
          if (protoRaw !== 'SMB2' && protoRaw !== 'SMB3') {
            errors.push(`${prefix}Protokół SMB musi mieć wartość SMB2 lub SMB3.`);
            continue;
          }

          let passwordEncrypted = prevTarget?.passwordEncrypted;
          if (rawT.clearPassword === true) {
            passwordEncrypted = undefined;
          } else if (typeof rawT.password === 'string' && rawT.password.length > 0) {
            if (rawT.password.length > 500 || CONTROL_OR_NEWLINE_REGEX.test(rawT.password)) {
              errors.push(`${prefix}Hasło SMB zawiera niedozwolone znaki lub jest zbyt długie.`);
              continue;
            }
            passwordEncrypted = encryptSecret(rawT.password, appSecret);
          }
          if (!passwordEncrypted) {
            errors.push(`${prefix}Cel SMB wymaga podania hasła użytkownika.`);
            continue;
          }

          built.host = hostCheck.value;
          built.share = shareCheck.value;
          built.subdirectory = subdirCheck.value;
          built.user = userCheck.value;
          built.passwordEncrypted = passwordEncrypted;
          if (domainCheck.value) built.domain = domainCheck.value;
          built.smbProtocol = protoRaw as SmbProtocol;
        }

        builtTargets.push(built);
      }

      if (JSON.stringify(builtTargets) !== JSON.stringify(nextTargets)) {
        changedFields.push('targets');
      }
      nextTargets = builtTargets;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, changedFields: [] };
  }

  const nextSettings: StoredBackupsSettings = {
    ...(nextPassphraseEncrypted ? { passphraseEncrypted: nextPassphraseEncrypted } : {}),
    targets: nextTargets,
    schedule: nextSchedule,
    localRetention: nextLocalRetention,
  };

  return {
    ok: true,
    errors: [],
    nextSettings,
    changedFields,
  };
}

export function scrubSecretsFromText(rawText: string, secrets: Array<string | undefined>): string {
  let cleaned = String(rawText || '');
  for (const s of secrets) {
    if (s && s.length > 0) {
      cleaned = cleaned.split(s).join('***');
    }
  }
  // Usuń ewentualne wbudowane hasła w URL typu proto://user:pass@host
  cleaned = cleaned.replace(/([a-zA-Z0-9+.-]+:\/\/[^:\s/]+:)[^@\s/]+(@)/g, '$1***$2');
  return cleaned.trim();
}

export function toFriendlyBackupErrorPolish(
  err: unknown,
  secrets: Array<string | undefined> = []
): string {
  if (err instanceof HostKeyChangedError) {
    return err.message;
  }

  const rawMsg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
      ? err
      : 'Nieznany błąd operacji kopii zapasowej.';
  const msg = scrubSecretsFromText(rawMsg, secrets);
  const low = msg.toLowerCase();
  const code = typeof (err as any)?.code === 'string' ? String((err as any).code) : '';

  if (code === 'ETIMEDOUT' || low.includes('timed out') || low.includes('timeout')) {
    return 'Przekroczono limit czasu połączenia (30 s) z serwerem docelowym.';
  }
  if (code === 'ECONNREFUSED' || low.includes('econnrefused')) {
    return 'Serwer docelowy odrzucił połączenie (sprawdź adres hosta i numer portu).';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || low.includes('enotfound')) {
    return 'Nie odnaleziono nazwy serwera docelowego (błąd DNS lub nieprawidłowy adres hosta).';
  }
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return 'Serwer docelowy jest nieosiągalny w sieci.';
  }
  if (
    low.includes('all configured authentication methods failed') ||
    low.includes('530') ||
    low.includes('login incorrect') ||
    low.includes('authentication failed') ||
    low.includes('nt_status_logon_failure')
  ) {
    return 'Niepoprawna nazwa użytkownika, hasło lub klucz uwierzytelniania.';
  }
  if (low.includes('nt_status_bad_network_name')) {
    return 'Nie znaleziono wskazanego udziału sieciowego SMB na serwerze.';
  }
  if (low.includes('nt_status_access_denied') || code === 'EACCES' || code === 'EPERM') {
    return 'Brak uprawnień do zapisu lub odczytu w lokalizacji docelowej.';
  }
  if (low.includes('nt_status_object_name_not_found') || low.includes('nt_status_object_path_not_found')) {
    return 'Wskazany podkatalog na udziale SMB nie istnieje.';
  }
  if (low.includes('nt_status_connection_refused') || low.includes('nt_status_io_timeout')) {
    return 'Nie udało się nawiązać połączenia z serwerem SMB.';
  }
  if (code === 'ENOSPC' || low.includes('no space left')) {
    return 'Brak wolnego miejsca w docelowej lokalizacji kopii zapasowej.';
  }
  if (low.includes('self-signed') || low.includes('unable to verify the first certificate')) {
    return 'Certyfikat TLS serwera nie jest zaufany (włącz akceptację certyfikatów samopodpisanych, jeśli używasz własnego certyfikatu).';
  }
  if (low.includes('smbclient') && (code === 'ENOENT' || low.includes('enoent'))) {
    return 'Narzędzie smbclient nie jest zainstalowane w środowisku serwera.';
  }

  return msg.slice(0, 300) || 'Nieoczekiwany błąd podczas operacji kopii zapasowej.';
}
