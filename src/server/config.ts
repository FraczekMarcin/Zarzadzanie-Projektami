import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath, pathToFileURL } from 'url';
import { validateAppSecret } from '../utils/secretBox.js';
import type { BackupStatusResult } from './backupStatus.js';
import type { DiskStatus } from './diskWatch.js';
import { logger } from './logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Gdy działa z src/server/config.ts -> katalog główny repozytorium;
// gdy skompilowany do dist/src/server/config.js -> katalog dist/.
export const APP_ROOT = path.resolve(__dirname, '..', '..');

export const DUMMY_SCRYPT_HASH =
  'scrypt$65536$8$2$0123456789abcdef0123456789abcdef$0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

export const SESSION_DISK_FLUSH_INTERVAL_MS = 5 * 60 * 1000; // 5 minut
export const BACKUP_STATUS_CACHE_TTL_MS = 60 * 1000; // 60 sekund
export const UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 godzin cache

export const DEV_EMBED_FRAME_ANCESTORS: readonly string[] = [
  'https://aistudio.google.com',
  'https://*.google.com',
  'https://*.googleusercontent.com',
];

const SINGLE_SUBDOMAIN_WILDCARD_RE =
  /^https:\/\/\*\.([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::([1-9]\d{0,4}))?$/i;

export function parseEmbedAllowedOrigins(raw: string | string[] | undefined): string[] {
  const rawList = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
    ? raw.split(',')
    : [];
  const result: string[] = [];
  const seen = new Set<string>();

  for (const item of rawList) {
    const trimmed = String(item ?? '').trim();
    if (!trimmed) continue;

    let normalized: string | null = null;
    if (trimmed.includes('*')) {
      const match = SINGLE_SUBDOMAIN_WILDCARD_RE.exec(trimmed);
      if (match) {
        const domain = match[1].toLowerCase();
        const portStr = match[2];
        if (portStr) {
          const port = Number(portStr);
          if (Number.isInteger(port) && port >= 1 && port <= 65535) {
            normalized = port === 443 ? `https://*.${domain}` : `https://*.${domain}:${port}`;
          }
        } else {
          normalized = `https://*.${domain}`;
        }
      }
    } else if (/^https:\/\//i.test(trimmed) && !/\s/.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        if (
          parsed.protocol === 'https:' &&
          parsed.username === '' &&
          parsed.password === '' &&
          parsed.pathname === '/' &&
          parsed.search === '' &&
          parsed.hash === '' &&
          parsed.hostname.length > 0 &&
          !parsed.hostname.includes('*')
        ) {
          normalized = parsed.origin.toLowerCase();
        }
      } catch {
        normalized = null;
      }
    }

    if (!normalized) {
      logger.warn(
        `[Server Config] Zignorowano niepoprawny wpis w EMBED_ALLOWED_ORIGINS: "${trimmed}". Wymagany jest poprawny origin https:// (ew. z pojedynczym poziomem subdomeny https://*.domena.pl).`
      );
      continue;
    }

    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }

  return result;
}

export function isOriginAllowedByEmbedList(
  origin: string | undefined | null,
  allowedOrigins: readonly string[]
): boolean {
  if (!origin || !allowedOrigins || allowedOrigins.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(String(origin).trim());
  } catch {
    return false;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    !parsed.hostname
  ) {
    return false;
  }

  const candidateOrigin = parsed.origin.toLowerCase();
  const candidateHost = parsed.hostname.toLowerCase();
  const candidatePort = parsed.port || '';

  for (const entry of allowedOrigins) {
    if (entry.startsWith('https://*.')) {
      const match = SINGLE_SUBDOMAIN_WILDCARD_RE.exec(entry);
      if (!match) continue;
      const baseDomain = match[1].toLowerCase();
      const entryPort = match[2] && Number(match[2]) !== 443 ? match[2] : '';
      if (candidatePort !== entryPort) continue;
      const suffix = `.${baseDomain}`;
      if (!candidateHost.endsWith(suffix)) continue;
      const subLabel = candidateHost.slice(0, -suffix.length);
      if (subLabel.length > 0 && !subLabel.includes('.')) {
        return true;
      }
    } else if (candidateOrigin === entry.toLowerCase()) {
      return true;
    }
  }

  return false;
}

export interface CreateAppOptions {
  dataDir?: string;
  appSecret?: string;
  port?: number | string;
  isProduction?: boolean;
  allowSelfRegistration?: boolean;
  setupToken?: string;
  enableVite?: boolean;
  staticDir?: string;
  isDirectRun?: boolean;
  storage?: string;
  publicBaseUrl?: string;
  sessionIdleMs?: number;
  googleServiceAccountFile?: string;
  googleCalendarId?: string;
  googleSyncClient?: any;
  googleSyncDisableTimers?: boolean;
  backupMaxAgeHours?: number;
  backupAlertEmails?: string[];
  backupWatchDisableTimers?: boolean;
  backupsDisableTimers?: boolean;
  backupAdaptersOverride?: Record<string, any>;
  trashCleanupDisableTimers?: boolean;
  remindersDisableTimers?: boolean;
  weeklySummaryDisableTimers?: boolean;
  tenderRemindersDisableTimers?: boolean;
  contractorRemindersDisableTimers?: boolean;
  trustedDevicesDisableTimers?: boolean;
  backupStatusCheckOverride?: () => Promise<BackupStatusResult>;
  backupAlertMailer?: (mail: { to: string[]; subject: string; text: string; html?: string }) => Promise<void>;
  diskAlertPercent?: number;
  diskAlertMinMb?: number;
  diskWatchDisableTimers?: boolean;
  diskStatusCheckOverride?: () => Promise<DiskStatus | null>;
  diskAlertMailer?: (mail: { to: string[]; subject: string; text: string; html?: string }) => Promise<void>;
  embedAllowedOrigins?: string | string[];
}

export interface ServerConfig {
  isProduction: boolean;
  rawAppSecret: string;
  effectiveAppSecret: string;
  appSecretSource: 'env' | 'dev_file' | 'option';
  devAppSecretNeedsPersist: boolean;
  port: number | string;
  trustProxy: boolean | number | string;
  isReverseProxyHandlingCompression: boolean;
  dataDir: string;
  stateFile: string;
  sessionsFile: string;
  reset2faOnStart: boolean;
  sessionIdleMinutes: number;
  sessionIdleMs: number;
  sessionMaxHours: number;
  sessionMaxMs: number;
  allowSelfRegistrationOverride?: boolean;
  sessionIdleMsOverride?: number;
  enableVite: boolean;
  staticDir?: string;
  isDirectRun: boolean;
  storage: string;
  publicBaseUrl: string;
  defaultReminderAppBaseUrl: string;
  googleServiceAccountFile: string;
  googleCalendarId: string;
  backupMaxAgeHours: number;
  backupAlertEmails: string[];
  diskAlertPercent: number;
  diskAlertMinMb: number;
  isSelfRegistrationAllowed: () => boolean;
  getSetupToken: () => string;
  isSetupTokenRequired: () => boolean;
  isSmtpConfigured: () => boolean;
  embedAllowedOrigins: string[];
}

export function isDirectRunEntry(moduleFilename: string, moduleUrl: string): boolean {
  if (!process.argv[1]) return false;
  try {
    const resolvedArgv = fs.realpathSync(path.resolve(process.argv[1]));
    const resolvedModule = fs.realpathSync(moduleFilename);
    return (
      pathToFileURL(resolvedArgv).href === pathToFileURL(resolvedModule).href ||
      moduleUrl === pathToFileURL(path.resolve(process.argv[1])).href
    );
  } catch {
    return moduleUrl === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

export function parseTrustProxyEnv(): boolean | number | string {
  if (!process.env.TRUST_PROXY) return false;
  const tp = process.env.TRUST_PROXY.trim().toLowerCase();
  if (tp === 'true') return true;
  if (tp === 'false' || tp === '0') return false;
  if (/^\d+$/.test(tp)) return parseInt(tp, 10);
  return process.env.TRUST_PROXY.trim();
}

export function resolveServerConfig(options: CreateAppOptions = {}): ServerConfig {
  const isProduction = options.isProduction !== undefined
    ? options.isProduction
    : process.env.NODE_ENV === 'production';

  let defaultDataDir = './data';
  if (isProduction) {
    try {
      fs.mkdirSync('/app/data', { recursive: true });
      defaultDataDir = '/app/data';
    } catch {
      defaultDataDir = './data';
    }
  }

  const dataDir = options.dataDir !== undefined
    ? options.dataDir
    : (process.env.DATA_DIR?.trim() || defaultDataDir);
  const stateFile = path.join(dataDir, 'app_state.json');
  const sessionsFile = path.join(dataDir, 'sessions.json');

  const optionSecretRaw = options.appSecret;
  const envSecretRaw = process.env.APP_SECRET;
  const effectiveRawSecret = optionSecretRaw !== undefined ? optionSecretRaw : envSecretRaw;
  const rawAppSecret = typeof effectiveRawSecret === 'string' ? effectiveRawSecret.trim() : '';

  let effectiveAppSecret = rawAppSecret;
  let appSecretSource: 'env' | 'dev_file' | 'option' = optionSecretRaw !== undefined ? 'option' : 'env';
  let devAppSecretNeedsPersist = false;
  const devSecretFile = path.join(dataDir, '.dev_app_secret');

  if (isProduction) {
    const cloudRunService = (process.env.K_SERVICE || '').trim();
    const isManagedCloudRunWithoutSecret =
      optionSecretRaw === undefined &&
      envSecretRaw === undefined &&
      cloudRunService.length > 0 &&
      !/^ais-dev-/.test(cloudRunService);

    if (isManagedCloudRunWithoutSecret) {
      effectiveAppSecret = crypto.randomBytes(32).toString('hex');
      appSecretSource = 'dev_file';
      logger.warn(
        `[Server WARN] Zmienna APP_SECRET nie jest ustawiona w usłudze Cloud Run (${cloudRunService}). Wygenerowano tymczasowy losowy klucz w pamięci. Aby zaszyfrowane dane (np. 2FA, hasło SMTP) zachowały ważność po restarcie lub wdrożeniu nowej rewizji, ustaw trwałą zmienną środowiskową APP_SECRET (min. 32 znaki: openssl rand -hex 32).`
      );
    } else {
      const secretValidation = validateAppSecret(effectiveRawSecret, true);
      if (!secretValidation.ok) {
        logger.error(`[Server FATAL] Niepoprawna wartość APP_SECRET: ${secretValidation.reason}`);
        logger.error(
          '[Server FATAL] W środowisku produkcyjnym (NODE_ENV=production) zmienna APP_SECRET jest wymagana (min. 32 znaki, bez wartości przykładowych).'
        );
        logger.error('[Server FATAL] Wygeneruj bezpieczny klucz poleceniem: openssl rand -hex 32');
        throw new Error(`Niepoprawna wartość APP_SECRET: ${secretValidation.reason}`);
      }
      try {
        if (fs.existsSync(devSecretFile)) {
          logger.warn(
            `[Server WARN] Wykryto nieużywany plik lokalnego klucza ${devSecretFile}. W trybie produkcyjnym używana jest wyłącznie zmienna APP_SECRET; plik można usunąć ręcznie po upewnieniu się, że żadne dane (np. sekrety 2FA lub hasło SMTP) nie były nim szyfrowane.`
          );
        }
      } catch {
        // Ignoruj błąd odczytu metadanych pliku .dev_app_secret
      }
    }
  } else if (!rawAppSecret) {
    appSecretSource = 'dev_file';
    let loadedSecret = '';
    try {
      if (fs.existsSync(devSecretFile)) {
        const content = fs.readFileSync(devSecretFile, 'utf-8').trim();
        if (content.length >= 32) {
          loadedSecret = content;
        }
      }
    } catch {
      // Ignoruj błąd odczytu – wygenerujemy nowy klucz
    }

    if (loadedSecret) {
      effectiveAppSecret = loadedSecret;
    } else {
      effectiveAppSecret = crypto.randomBytes(32).toString('hex');
      devAppSecretNeedsPersist = true;
    }
  }

  const port = options.port !== undefined ? options.port : (process.env.PORT || 3000);
  const trustProxy = parseTrustProxyEnv();
  const isReverseProxyHandlingCompression = Boolean(
    process.env.TRUST_PROXY &&
    !['false', '0'].includes(process.env.TRUST_PROXY.trim().toLowerCase())
  );

  const reset2faOnStart =
    process.env.RESET_2FA_ON_START === 'true' || process.env.RESET_2FA_ON_START === '1';

  const sessionIdleMinutes = parseInt(process.env.SESSION_IDLE_MINUTES || '120', 10) || 120;
  const sessionIdleMs =
    typeof options.sessionIdleMs === 'number' && options.sessionIdleMs > 0
      ? options.sessionIdleMs
      : sessionIdleMinutes * 60 * 1000;
  const sessionMaxHours = parseInt(process.env.SESSION_MAX_HOURS || '12', 10) || 12;
  const sessionMaxMs = sessionMaxHours * 60 * 60 * 1000;

  const rawStorage = options.storage !== undefined ? options.storage : process.env.STORAGE;
  const storage =
    rawStorage !== undefined && rawStorage.trim() !== ''
      ? rawStorage.trim().toLowerCase()
      : 'json';

  const rawPublicBaseUrl =
    options.publicBaseUrl !== undefined ? options.publicBaseUrl : (process.env.PUBLIC_BASE_URL || '');
  const publicBaseUrl = rawPublicBaseUrl.trim().replace(/\/+$/, '');

  const rawAppHost = (process.env.APP_HOST || '').trim();
  const cleanAppHost = rawAppHost.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const isHttpsMode =
    isReverseProxyHandlingCompression ||
    String(process.env.COMPOSE_FILE || '').toLowerCase().includes('https');
  const defaultReminderAppBaseUrl = publicBaseUrl
    ? publicBaseUrl
    : isHttpsMode && cleanAppHost
    ? `https://${cleanAppHost}`
    : '';

  const googleServiceAccountFile = (
    options.googleServiceAccountFile !== undefined
      ? options.googleServiceAccountFile
      : (process.env.GOOGLE_SERVICE_ACCOUNT_FILE || '')
  ).trim();
  const googleCalendarId = (
    options.googleCalendarId !== undefined
      ? options.googleCalendarId
      : (process.env.GOOGLE_CALENDAR_ID || '')
  ).trim();

  const isSelfRegistrationAllowed = (): boolean => {
    if (options.allowSelfRegistration !== undefined) {
      return Boolean(options.allowSelfRegistration);
    }
    if (process.env.ALLOW_SELF_REGISTRATION !== undefined && process.env.ALLOW_SELF_REGISTRATION.trim() !== '') {
      const val = process.env.ALLOW_SELF_REGISTRATION.trim().toLowerCase();
      return val !== 'false' && val !== '0' && val !== 'no';
    }
    return true;
  };

  const getSetupToken = (): string => {
    if (options.setupToken !== undefined) {
      return String(options.setupToken).trim();
    }
    return (process.env.SETUP_TOKEN || '').trim();
  };

  const isSetupTokenRequired = (): boolean => getSetupToken().length > 0;

  const rawBackupMaxAge = Number(process.env.BACKUP_MAX_AGE_HOURS);
  const backupMaxAgeHours =
    typeof options.backupMaxAgeHours === 'number' &&
    Number.isFinite(options.backupMaxAgeHours) &&
    options.backupMaxAgeHours > 0
      ? options.backupMaxAgeHours
      : Number.isFinite(rawBackupMaxAge) && rawBackupMaxAge > 0
      ? rawBackupMaxAge
      : 36;

  const backupAlertEmails = (
    options.backupAlertEmails !== undefined
      ? options.backupAlertEmails
      : String(process.env.BACKUP_ALERT_EMAILS || '').split(',')
  )
    .map((e) => e.trim())
    .filter(Boolean);

  const rawDiskAlertPercent = Number(process.env.DISK_ALERT_PERCENT);
  const diskAlertPercent =
    typeof options.diskAlertPercent === 'number' &&
    Number.isFinite(options.diskAlertPercent) &&
    options.diskAlertPercent > 0
      ? options.diskAlertPercent
      : Number.isFinite(rawDiskAlertPercent) && rawDiskAlertPercent > 0
      ? rawDiskAlertPercent
      : 10;

  const rawDiskAlertMinMb = Number(process.env.DISK_ALERT_MIN_MB);
  const diskAlertMinMb =
    typeof options.diskAlertMinMb === 'number' &&
    Number.isFinite(options.diskAlertMinMb) &&
    options.diskAlertMinMb > 0
      ? options.diskAlertMinMb
      : Number.isFinite(rawDiskAlertMinMb) && rawDiskAlertMinMb > 0
      ? rawDiskAlertMinMb
      : 500;

  const isSmtpConfigured = (): boolean =>
    Boolean(process.env.SMTP_HOST && process.env.SMTP_HOST.trim().length > 0);

  const rawEmbedAllowedOrigins =
    options.embedAllowedOrigins !== undefined
      ? options.embedAllowedOrigins
      : process.env.EMBED_ALLOWED_ORIGINS;
  const embedAllowedOrigins = parseEmbedAllowedOrigins(rawEmbedAllowedOrigins);

  return {
    isProduction,
    rawAppSecret,
    effectiveAppSecret,
    appSecretSource,
    devAppSecretNeedsPersist,
    port,
    trustProxy,
    isReverseProxyHandlingCompression,
    dataDir,
    stateFile,
    sessionsFile,
    reset2faOnStart,
    sessionIdleMinutes,
    sessionIdleMs,
    sessionMaxHours,
    sessionMaxMs,
    allowSelfRegistrationOverride: options.allowSelfRegistration,
    sessionIdleMsOverride:
      typeof options.sessionIdleMs === 'number' && options.sessionIdleMs > 0
        ? options.sessionIdleMs
        : undefined,
    enableVite: options.enableVite !== false,
    staticDir: options.staticDir,
    isDirectRun: Boolean(options.isDirectRun),
    storage,
    publicBaseUrl,
    defaultReminderAppBaseUrl,
    googleServiceAccountFile,
    googleCalendarId,
    backupMaxAgeHours,
    backupAlertEmails,
    diskAlertPercent,
    diskAlertMinMb,
    isSelfRegistrationAllowed,
    getSetupToken,
    isSetupTokenRequired,
    isSmtpConfigured,
    embedAllowedOrigins,
  };
}

export function getLocalInstalledVersion(): string {
  const envVersion = process.env.APP_VERSION?.trim();
  if (envVersion) {
    return envVersion;
  }
  try {
    const candidates = [
      path.resolve(process.cwd(), 'VERSION'),
      path.resolve(APP_ROOT, 'VERSION'),
      path.resolve(APP_ROOT, '..', 'VERSION'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        const v = fs.readFileSync(p, 'utf8').trim();
        if (v && v.length > 0) return v;
      }
    }
  } catch {}
  return 'unknown';
}

export function isNewerVersion(remote: string, local: string): boolean {
  if (!remote || !local) return false;
  if (remote === local) return false;

  const rMatch = remote.match(/(\d{4})[-.](\d{2})[-.](\d{2})/);
  const lMatch = local.match(/(\d{4})[-.](\d{2})[-.](\d{2})/);
  if (rMatch && lMatch) {
    const rDate = parseInt(`${rMatch[1]}${rMatch[2]}${rMatch[3]}`, 10);
    const lDate = parseInt(`${lMatch[1]}${lMatch[2]}${lMatch[3]}`, 10);
    if (rDate > lDate) return true;
    if (rDate < lDate) return false;
  }

  const rSem = remote.match(/v\s*(\d+)\.(\d+)(?:\.(\d+))?/i);
  const lSem = local.match(/v\s*(\d+)\.(\d+)(?:\.(\d+))?/i);
  if (rSem && lSem) {
    const rMaj = parseInt(rSem[1] || '0', 10);
    const rMin = parseInt(rSem[2] || '0', 10);
    const rPat = parseInt(rSem[3] || '0', 10);

    const lMaj = parseInt(lSem[1] || '0', 10);
    const lMin = parseInt(lSem[2] || '0', 10);
    const lPat = parseInt(lSem[3] || '0', 10);

    if (rMaj !== lMaj) return rMaj > lMaj;
    if (rMin !== lMin) return rMin > lMin;
    return rPat > lPat;
  }

  return false;
}
