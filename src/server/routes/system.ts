import { performance } from 'node:perf_hooks';
import express from 'express';
import { filterStateForUser } from '../../utils/access.js';
import { SecurityEventType } from '../../utils/securityLog.js';
import type { BackupTargetHealthSummary } from '../backups/service.js';
import { computeBackupStatus } from '../backupStatus.js';
import { classifyDiskLevel, DiskStatus, getDiskStatus } from '../diskWatch.js';
import {
  BACKUP_STATUS_CACHE_TTL_MS,
  UPDATE_CACHE_TTL_MS,
  ServerConfig,
  getLocalInstalledVersion,
  isNewerVersion,
} from '../config.js';
import { DISK_FULL_ERROR_MESSAGE, isDiskFullError, StateStore, sanitizeUser } from '../state.js';
import { SessionStore } from '../sessions.js';
import { SettingsService } from '../settings.js';
import { logger } from '../logger.js';
import { getClientIp, SecurityContext } from '../security.js';
import { buildStateCacheKey, StateResponseCache } from '../stateResponseCache.js';
import { validateImportedState } from '../../utils/stateImportValidation.js';
import { normalizeOfficesList } from '../../utils/offices.js';
import { sanitizeImportedCompanies } from './companies.js';
import {
  DEFAULT_PROGRESS_WEIGHTING,
  hasDirectSubtasks,
  reconcileLeafTasksConsistency,
  recomputeAllProjectsProgress,
} from '../../utils/progress.js';
import { getTodayIsoInTimezone } from '../../utils/deadlines.js';
import { activateWaitingTask } from '../../utils/taskMeta.js';

interface UpdateCheckCache {
  data: {
    localVersion: string;
    remoteVersion: string;
    hasUpdate: boolean;
    checkedSource: string;
    latestSha: string;
    commitMessage: string;
    checkedAt: string;
    cached?: boolean;
  };
  cachedAt: number;
}

export interface SystemRoutesHandle {
  invalidateBackupStatusCache: () => void;
}

export function registerSystemRoutes(
  app: express.Express,
  deps: {
    config: ServerConfig;
    stateStore: StateStore;
    sessionStore: SessionStore;
    security: SecurityContext;
    settingsService?: SettingsService;
    diskStatusCheckOverride?: () => Promise<DiskStatus | null>;
    getBackupTargetStatuses?: () => BackupTargetHealthSummary[];
  }
): SystemRoutesHandle {
  const {
    config,
    stateStore,
    sessionStore,
    security,
    settingsService,
    diskStatusCheckOverride,
    getBackupTargetStatuses,
  } = deps;
  const { requireAuth, requireAdmin } = sessionStore;
  const { stateImportLimiter } = security;
  const stateImportJsonParser = express.json({ limit: '10mb' });

  let backupStatusCache: { data: any; cachedAt: number } | null = null;
  let serverUpdateCache: UpdateCheckCache | null = null;
  const stateResponseCache = new StateResponseCache();
  stateStore.onRevisionChange(() => {
    stateResponseCache.clear();
  });

  // API Healthcheck endpoint (Public)
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Lekki endpoint sprawdzania rewizji stanu (co 15s przez klienta, wymaga uwierzytelnienia)
  app.get('/api/state/revision', requireAuth, (_req, res) => {
    const appState = stateStore.ensureStateStructure();
    res.json({ revision: appState?.revision || 0 });
  });

  // GET /api/state: Zwraca dane z polem revision oraz nagłówkiem ETag (przefiltrowane wg uprawnień, z LRU cache per użytkownik/rewizja)
  app.get('/api/state', requireAuth, (req, res) => {
    const startedAt = performance.now();
    const appState = stateStore.ensureStateStructure();
    const caller = (req as any).user;
    const currentRevision = appState?.revision || 0;
    res.setHeader('ETag', `W/"rev-${currentRevision}"`);

    const progressWeighting = settingsService
      ? settingsService.getEffectiveProgressWeighting()
      : DEFAULT_PROGRESS_WEIGHTING;
    const appTimezone = settingsService
      ? settingsService.getEffectiveReminderSettings().timezone
      : 'Europe/Warsaw';
    const sanitizedUsers = (Array.isArray(appState.users) ? appState.users : []).map(sanitizeUser);

    const cacheKey = buildStateCacheKey({
      caller,
      revision: currentRevision,
      sanitizedUsers,
      permissionConfig: appState.permissionConfig,
      progressWeighting,
      appTimezone,
    });

    const cachedEntry = cacheKey ? stateResponseCache.get(cacheKey) : undefined;
    let entry = cachedEntry;
    const cacheHit = Boolean(cachedEntry);

    if (!entry) {
      const filtered = filterStateForUser(appState, caller);
      const sanitized = {
        ...filtered,
        revision: currentRevision,
        users: sanitizedUsers,
        progressWeighting,
        appTimezone,
      };
      const json = JSON.stringify({ initialized: true, state: sanitized });
      if (cacheKey) {
        entry = stateResponseCache.set(cacheKey, json) ?? {
          key: cacheKey,
          json,
          rawBuffer: Buffer.from(json, 'utf-8'),
          gzipBuffer: null,
          byteSize: Buffer.byteLength(json, 'utf-8'),
        };
      } else {
        const rawBuffer = Buffer.from(json, 'utf-8');
        entry = {
          key: '',
          json,
          rawBuffer,
          gzipBuffer: null,
          byteSize: rawBuffer.length,
        };
      }
    }

    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    const clientAcceptsGzip =
      !config.isReverseProxyHandlingCompression &&
      !req.headers['x-no-compression'] &&
      /\bgzip\b/i.test(acceptEncoding);

    const gzipBuffer = clientAcceptsGzip ? stateResponseCache.ensureGzip(entry) : null;
    const durationMs = +(performance.now() - startedAt).toFixed(2);
    logger.debug('[Perf] GET /api/state', {
      cacheHit,
      revision: currentRevision,
      durationMs,
      rawBytes: entry.rawBuffer.length,
      gzipBytes: gzipBuffer ? gzipBuffer.length : null,
    });

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Vary', 'Accept-Encoding');
    if (gzipBuffer) {
      res.setHeader('Content-Encoding', 'gzip');
      return res.end(gzipBuffer);
    }
    return res.end(entry.rawBuffer);
  });

  // POST /api/state: WYŁĄCZNIE dla Administratora (autoryzacja, rola i limit PRZED parsowaniem treści do 10 MB)
  app.post(
    '/api/state',
    requireAuth,
    (req, res, next) => {
      const caller = (req as any).user;
      if (caller?.role !== 'admin') {
        return res.status(403).json({
          error: 'Modyfikacja całego stanu aplikacji jest dozwolona wyłącznie dla Administratora (import/przywracanie kopii).',
        });
      }
      const limitCheck = stateImportLimiter.hit(caller.id);
      if (!limitCheck.allowed) {
        res.setHeader('Retry-After', limitCheck.retryAfterSeconds.toString());
        return res.status(429).json({
          error: 'Przekroczono limit operacji importu/przywracania stanu aplikacji (maks. 10 na godzinę). Spróbuj ponownie później.',
          retryAfter: limitCheck.retryAfterSeconds,
        });
      }
      return next();
    },
    stateImportJsonParser,
    async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const caller = (req as any).user;
      const incoming = req.body;

      const incomingObj =
        incoming && typeof incoming === 'object' && !Array.isArray(incoming)
          ? (incoming as Record<string, unknown>)
          : null;

      const rawIfMatch =
        req.headers['if-match'] ||
        (incomingObj && incomingObj.expectedRevision !== undefined
          ? String(incomingObj.expectedRevision)
          : null);
      if (rawIfMatch) {
        const cleanMatch = String(rawIfMatch).replace(/["W\/]/g, '').trim();
        const currentRev = String(appState.revision || 0);
        if (cleanMatch !== '*' && cleanMatch !== currentRev) {
          return res.status(409).json({
            error: 'Konflikt wersji stanu aplikacji (baza została zaktualizowana przez innego administratora).',
            currentState: {
              ...filterStateForUser(appState, caller),
              revision: appState.revision,
              users: (appState.users || []).map(sanitizeUser),
            },
            currentRevision: appState.revision,
          });
        }
      }

      const existingUsers = stateStore.getUsers();
      const existingUserIds = new Set<string>(
        existingUsers
          .filter((u: any) => u && typeof u.id === 'string' && u.id.trim().length > 0)
          .map((u: any) => String(u.id).trim())
      );

      const validation = validateImportedState(incoming, { existingUserIds });
      if (!validation.ok) {
        return res.status(400).json({
          error: validation.error,
          ...(validation.unknownKeys ? { unknownKeysCount: validation.unknownKeys.length } : {}),
        });
      }

      const validatedIncoming = incoming as Record<string, any>;
      let nextUsers = existingUsers;
      if (Array.isArray(validatedIncoming.users)) {
        nextUsers = validatedIncoming.users.map((inUser: any) => {
          const existing = existingUsers.find((u) => u.id === inUser.id);
          return {
            ...inUser,
            passwordHash: existing?.passwordHash || inUser.passwordHash,
            twoFactorSecret: existing?.twoFactorSecret || inUser.twoFactorSecret,
            twoFactorBackupCodes: existing?.twoFactorBackupCodes || inUser.twoFactorBackupCodes,
            calendarTokenHash: existing?.calendarTokenHash || inUser.calendarTokenHash,
            calendarTokenCreatedAt: existing?.calendarTokenCreatedAt || inUser.calendarTokenCreatedAt,
          };
        });
      }

      const {
        serverSettings: _ignoredServerSettings,
        permissionConfig: _ignoredPermissionConfig,
        trash: _ignoredTrash,
        tenders: _ignoredTenders,
        clients: _ignoredClients,
        contractors: _ignoredContractors,
        projectTemplates: _ignoredProjectTemplates,
        reminderState: _ignoredReminderState,
        weeklySummaryState: _ignoredWeeklySummaryState,
        tenderReminderState: _ignoredTenderReminderState,
        contractorReminderState: _ignoredContractorReminderState,
        backupState: _ignoredBackupState,
        trustedDevices: _ignoredTrustedDevices,
        variables: incomingVariables,
        progressWeighting: _ignoredProgressWeighting,
        companies: incomingCompanies,
        projectNumbering: incomingProjectNumbering,
        expectedRevision: _ignoredExpectedRevision,
        initialized: _ignoredInitialized,
        revision: _ignoredRevision,
        updatedAt: _ignoredUpdatedAt,
        appTimezone: _ignoredAppTimezone,
        ...safeIncoming
      } = validatedIncoming;

      const preservedCompanies = Array.isArray(incomingCompanies)
        ? sanitizeImportedCompanies(incomingCompanies)
        : (Array.isArray(appState.companies) ? appState.companies : []);

      const currentNumbering = appState.projectNumbering || { scope: 'year' as const };
      const nextProjectNumbering =
        incomingProjectNumbering && typeof incomingProjectNumbering === 'object'
          ? {
              scope: incomingProjectNumbering.scope === 'company' ? ('company' as const) : ('year' as const),
              ...(typeof incomingProjectNumbering.defaultCompanyId === 'string' &&
              preservedCompanies.some((c: any) => c.id === incomingProjectNumbering.defaultCompanyId && c.isActive)
                ? { defaultCompanyId: incomingProjectNumbering.defaultCompanyId }
                : {}),
            }
          : currentNumbering;

      const nextState = {
        ...appState,
        ...safeIncoming,
        companies: preservedCompanies,
        projectNumbering: nextProjectNumbering,
        serverSettings: appState.serverSettings,
        permissionConfig: appState.permissionConfig,
        trash: Array.isArray(appState.trash) ? appState.trash : [],
        tenders: Array.isArray(appState.tenders) ? appState.tenders : [],
        clients: Array.isArray(appState.clients) ? appState.clients : [],
        contractors: Array.isArray(appState.contractors) ? appState.contractors : [],
        projectTemplates: Array.isArray(appState.projectTemplates) ? appState.projectTemplates : [],
        reminderState: appState.reminderState,
        weeklySummaryState: appState.weeklySummaryState,
        tenderReminderState: appState.tenderReminderState,
        contractorReminderState: appState.contractorReminderState,
        backupState: appState.backupState,
        trustedDevices: Array.isArray(appState.trustedDevices) ? appState.trustedDevices : [],
        variables:
          incomingVariables &&
          typeof incomingVariables === 'object' &&
          !Array.isArray(incomingVariables) &&
          Array.isArray((incomingVariables as any).offices)
            ? {
                ...appState.variables,
                offices: normalizeOfficesList((incomingVariables as any).offices),
              }
            : appState.variables,
        users: nextUsers,
        initialized: true,
        updatedAt: new Date().toISOString(),
      };
      stateStore.setAppState(nextState);
      stateStore.setUsers(nextUsers);
      const ensured = stateStore.ensureStateStructure();
      const taskStatuses = ensured.variables?.taskStatuses;
      const syncNowIso = new Date().toISOString();
      const syncTimezone = settingsService
        ? settingsService.getEffectiveReminderSettings().timezone
        : 'Europe/Warsaw';
      const syncTodayIso = getTodayIsoInTimezone(syncTimezone);
      for (const task of ensured.tasks || []) {
        if (
          task &&
          task.status === 'waiting' &&
          Number(task.progress) > 1 &&
          !hasDirectSubtasks(ensured.tasks, task.id)
        ) {
          activateWaitingTask(task, syncTodayIso, { nowIso: syncNowIso });
        }
      }
      reconcileLeafTasksConsistency(ensured.tasks, { taskStatuses, nowIso: syncNowIso });
      recomputeAllProjectsProgress(ensured, {
        weighting: settingsService
          ? settingsService.getEffectiveProgressWeighting()
          : DEFAULT_PROGRESS_WEIGHTING,
        taskStatuses,
      });
      for (const task of ensured.tasks || []) {
        if (
          task &&
          task.status === 'waiting' &&
          Number(task.progress) > 1 &&
          hasDirectSubtasks(ensured.tasks, task.id)
        ) {
          activateWaitingTask(task, syncTodayIso, { nowIso: syncNowIso });
        }
      }

      const newRev = stateStore.bumpStateRevision();
      await stateStore.saveStateAtomicAsync();
      await stateStore.securityLogger.record('state_import', {
        userId: caller.id,
        ip: getClientIp(req),
        userAgent: String(req.headers['user-agent'] || '').slice(0, 100),
        details: {
          projectsCount: Array.isArray(ensured.projects) ? ensured.projects.length : 0,
          tasksCount: Array.isArray(ensured.tasks) ? ensured.tasks.length : 0,
          usersCount: Array.isArray(ensured.users) ? ensured.users.length : 0,
          revision: newRev,
        },
      });
      res.json({ success: true, revision: newRev, timestamp: stateStore.getAppState().updatedAt });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ success: false, error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server] Error saving app_state:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // GET /api/security/events (Tylko Administrator)
  app.get('/api/security/events', requireAdmin, async (req, res) => {
    try {
      const rawLimit = parseInt(String(req.query.limit || '100'), 10);
      const limit = Number.isNaN(rawLimit) ? 100 : Math.min(Math.max(rawLimit, 1), 500);
      const filterType = typeof req.query.type === 'string' && req.query.type.trim()
        ? (req.query.type.trim() as SecurityEventType)
        : undefined;

      const events = await stateStore.securityLogger.getRecentEvents(limit, filterType);
      res.json({
        success: true,
        count: events.length,
        events,
      });
    } catch (err: any) {
      logger.error('[Server] Błąd pobierania zdarzeń bezpieczeństwa:', err);
      res.status(500).json({ error: 'Nie udało się pobrać dziennika bezpieczeństwa' });
    }
  });

  // GET /api/backup/status (Wymaga autoryzacji, cache w pamięci 60 s, fs.promises)
  app.get('/api/backup/status', requireAuth, async (_req, res) => {
    try {
      const now = Date.now();
      if (backupStatusCache && (now - backupStatusCache.cachedAt < BACKUP_STATUS_CACHE_TTL_MS)) {
        return res.json(backupStatusCache.data);
      }

      const result = await computeBackupStatus({
        dataDir: config.dataDir,
        maxAgeHours: config.backupMaxAgeHours,
        nowMs: now,
        targets: getBackupTargetStatuses ? getBackupTargetStatuses() : undefined,
      });

      backupStatusCache = { data: result, cachedAt: now };
      res.json(result);
    } catch (err: any) {
      logger.error('[Server] Błąd pobierania statusu kopii zapasowej:', err);
      res.status(500).json({ active: false, error: err.message });
    }
  });

  // GET /api/admin/system — informacje o systemie, dysku, czasie pracy i kopii zapasowej (tylko admin, bez ścieżek systemowych)
  app.get('/api/admin/system', requireAdmin, async (_req, res) => {
    try {
      const now = Date.now();
      const [diskRaw, backup] = await Promise.all([
        diskStatusCheckOverride ? diskStatusCheckOverride() : getDiskStatus(config.dataDir),
        computeBackupStatus({
          dataDir: config.dataDir,
          maxAgeHours: config.backupMaxAgeHours,
          nowMs: now,
          targets: getBackupTargetStatuses ? getBackupTargetStatuses() : undefined,
        }),
      ]);

      const disk = diskRaw
        ? {
            freeBytes: diskRaw.freeBytes,
            totalBytes: diskRaw.totalBytes,
            freePercent: diskRaw.freePercent,
            level: classifyDiskLevel(diskRaw),
          }
        : null;

      return res.json({
        version: getLocalInstalledVersion(),
        mode: config.isProduction ? 'production' : 'development',
        disk,
        uptimeSeconds: Math.floor(process.uptime()),
        backup,
      });
    } catch (err: any) {
      logger.error('[Server] Błąd pobierania statusu systemu:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się pobrać informacji o systemie.' });
    }
  });

  // Sprawdzanie aktualizacji z GitHub (Wymaga autoryzacji, cache serwerowy 6 h)
  app.get('/api/system/check-update', requireAuth, async (req, res) => {
    try {
      const caller = (req as any).user;
      const isAdmin = caller?.role === 'admin';
      const forceFresh = isAdmin && (req.query.fresh === 'true' || req.query.fresh === '1');
      const now = Date.now();

      if (!forceFresh && serverUpdateCache && (now - serverUpdateCache.cachedAt < UPDATE_CACHE_TTL_MS)) {
        return res.json({
          ...serverUpdateCache.data,
          cached: true,
        });
      }

      const localVersion = getLocalInstalledVersion();
      let remoteVersion = localVersion;
      let checkedSource = 'brak połączenia';

      const versionUrl = 'https://raw.githubusercontent.com/FraczekMarcin/Zarzadzanie-Projektami/main/VERSION';
      const vResp = await fetch(`${versionUrl}?t=${Date.now()}`, {
        cache: 'no-cache',
        signal: AbortSignal.timeout(5000),
      }).catch(() => null);

      if (vResp && vResp.ok) {
        const vText = (await vResp.text()).trim();
        if (vText && vText.length > 0 && vText.length < 50) {
          remoteVersion = vText;
          checkedSource = 'plik VERSION na GitHub (gałąź main)';
        }
      } else {
        const pkgUrl = 'https://raw.githubusercontent.com/FraczekMarcin/Zarzadzanie-Projektami/main/package.json';
        const pResp = await fetch(`${pkgUrl}?t=${Date.now()}`, {
          cache: 'no-cache',
          signal: AbortSignal.timeout(5000),
        }).catch(() => null);
        if (pResp && pResp.ok) {
          try {
            const pJson = await pResp.json();
            if (pJson && pJson.version) {
              remoteVersion = `2026-11-02 v ${pJson.version}`;
              checkedSource = 'plik package.json na GitHub (gałąź main)';
            }
          } catch {}
        }
      }

      let latestSha = '';
      let commitMessage = '';
      const ghResp = await fetch('https://api.github.com/repos/FraczekMarcin/Zarzadzanie-Projektami/commits/main', {
        headers: { 'Accept': 'application/vnd.github.v3+json', 'User-Agent': 'Zarzadzanie-Projektami-Updater' },
        signal: AbortSignal.timeout(5000),
      }).catch(() => null);

      if (ghResp && ghResp.ok) {
        const cData: any = await ghResp.json();
        latestSha = (cData.sha || '').slice(0, 7);
        commitMessage = cData.commit?.message || '';
      }

      const hasUpdate = isNewerVersion(remoteVersion, localVersion);

      const resultData = {
        localVersion,
        remoteVersion,
        hasUpdate,
        checkedSource,
        latestSha,
        commitMessage,
        checkedAt: new Date().toISOString(),
        cached: false,
      };

      serverUpdateCache = {
        data: resultData,
        cachedAt: now,
      };

      res.json(resultData);
    } catch (err: any) {
      if (serverUpdateCache) {
        return res.json({
          ...serverUpdateCache.data,
          cached: true,
          warning: 'Błąd połączenia z GitHub, użyto danych z pamięci podręcznej',
        });
      }
      res.status(500).json({ error: err.message });
    }
  });

  // API Info endpoint (Wymaga sesji użytkownika)
  app.get('/api/system-info', requireAuth, (_req, res) => {
    res.json({
      name: 'Zarządzanie Projektami',
      description: 'System zarządzania projektami z wykresem Gantta, terminarzem i integracją Google Calendar na żywo',
      version: getLocalInstalledVersion(),
      deployment: 'Docker & Trwały Wolumen AppData Ready',
      features: [
        'Gantt Chart Interactive Timeline with Project Names on Bars',
        'Dependency & Blocker Engine',
        'Shared Server-side State Persistence across all PCs',
        'Google Calendar Live Subscription as Another Calendar',
        'Hierarchical Task Tree with Overdue and Approaching Animations',
        'User Authentication and Administrator Approval Gate',
      ],
    });
  });

  return {
    invalidateBackupStatusCache: () => {
      backupStatusCache = null;
    },
  };
}
