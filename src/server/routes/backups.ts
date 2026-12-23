import express from 'express';
import fs from 'fs';
import path from 'path';
import { isSameOrigin } from '../../utils/access.js';
import { escapeHtml } from '../../utils/reminders.js';
import { BackupService } from '../backups/service.js';
import { logger } from '../logger.js';
import {
  SecurityContext,
  getClientIp,
  maskCalendarTokenInPath,
  verifyAndMigratePassword,
} from '../security.js';
import { SessionStore } from '../sessions.js';
import { DISK_FULL_ERROR_MESSAGE, isDiskFullError, StateStore } from '../state.js';

export interface BackupRoutesDeps {
  stateStore: StateStore;
  sessionStore: SessionStore;
  security: SecurityContext;
  backupService: BackupService;
}

function getEffectiveRequestHost(req: express.Request): string {
  let effectiveHost = '';
  if (req.app.get('trust proxy')) {
    const xfh = req.headers['x-forwarded-host'];
    if (xfh) {
      const rawXfh = Array.isArray(xfh) ? xfh[0] : xfh;
      if (typeof rawXfh === 'string' && rawXfh.trim()) {
        effectiveHost = rawXfh.split(',')[0].trim();
      }
    }
  }
  if (!effectiveHost) {
    const h = req.headers.host;
    const rawH = Array.isArray(h) ? h[0] : h;
    if (typeof rawH === 'string') {
      effectiveHost = rawH.trim();
    }
  }
  return effectiveHost;
}

async function enforceSameOriginIfPresent(
  req: express.Request,
  res: express.Response,
  stateStore: StateStore
): Promise<boolean> {
  const originHeader = req.headers.origin;
  const rawOrigin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (!rawOrigin || typeof rawOrigin !== 'string' || !rawOrigin.trim()) {
    return true;
  }
  const effectiveHost = getEffectiveRequestHost(req);
  if (!isSameOrigin(rawOrigin, effectiveHost)) {
    await stateStore.securityLogger
      .record('origin_blocked', {
        ip: getClientIp(req),
        userAgent: (req.headers['user-agent'] || '').slice(0, 100),
        details: {
          origin: String(rawOrigin).slice(0, 150),
          host: effectiveHost,
          path: maskCalendarTokenInPath(req.originalUrl || req.path),
        },
      })
      .catch(() => {});
    res.status(403).json({ error: 'Niedozwolone źródło żądania' });
    return false;
  }
  return true;
}

async function verifyAdminPasswordConfirmation(
  req: express.Request,
  res: express.Response,
  stateStore: StateStore
): Promise<{ caller: any; audit: { userId: string; ip: string; userAgent: string } } | null> {
  const caller = (req as any).user;
  const currentPassword =
    req.body && typeof req.body === 'object' && typeof req.body.currentPassword === 'string'
      ? req.body.currentPassword
      : '';

  if (!currentPassword) {
    res.status(400).json({
      error: 'Wymagane podanie aktualnego hasła administratora w celu potwierdzenia operacji.',
    });
    return null;
  }

  const ok = await verifyAndMigratePassword(caller, currentPassword, stateStore);
  if (!ok) {
    res.status(401).json({
      error: 'Nieprawidłowe aktualne hasło administratora.',
    });
    return null;
  }

  return {
    caller,
    audit: {
      userId: caller.id,
      ip: getClientIp(req),
      userAgent: (req.headers['user-agent'] || '').slice(0, 100),
    },
  };
}

export function registerBackupRoutes(
  app: express.Express,
  deps: BackupRoutesDeps
): void {
  const { stateStore, sessionStore, security, backupService } = deps;
  const { requireAdmin } = sessionStore;
  const { adminSettingsLimiter, backupActionLimiter } = security;

  // GET /api/admin/backups/config — pobranie konfiguracji celów, harmonogramu i statusów (bez sekretów)
  app.get('/api/admin/backups/config', requireAdmin, (_req, res) => {
    try {
      const payload = backupService.getConfig();
      res.json(payload);
    } catch (err: any) {
      logger.error('[Backups] Błąd odczytu konfiguracji kopii zapasowych:', err?.message || err);
      res.status(500).json({ error: 'Nie udało się odczytać konfiguracji kopii zapasowych.' });
    }
  });

  // PUT /api/admin/backups/config — zapis konfiguracji celów, harmonogramu i hasła szyfrowania kopii
  app.put('/api/admin/backups/config', requireAdmin, async (req, res) => {
    try {
      if (!(await enforceSameOriginIfPresent(req, res, stateStore))) return;

      const caller = (req as any).user;
      const clientIp = getClientIp(req);
      const rateCheck = adminSettingsLimiter.hit(`backup_cfg:${caller.id}:${clientIp}`);
      if (!rateCheck.allowed) {
        res.setHeader('Retry-After', rateCheck.retryAfterSeconds.toString());
        return res.status(429).json({
          error: 'Zbyt wiele prób zmiany konfiguracji kopii zapasowych. Spróbuj ponownie później.',
          retryAfter: rateCheck.retryAfterSeconds,
        });
      }

      const confirmed = await verifyAdminPasswordConfirmation(req, res, stateStore);
      if (!confirmed) return;

      const result = await backupService.updateConfig(req.body, confirmed.audit);
      if (!result.ok) {
        return res.status(400).json({
          error: result.errors.join(' '),
          errors: result.errors,
        });
      }

      return res.json({
        success: true,
        changedFields: result.changedFields,
        config: result.config,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Backups] Błąd zapisu konfiguracji kopii zapasowych:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się zapisać konfiguracji kopii zapasowych.' });
    }
  });

  // GET /api/admin/backups — lista lokalnych migawek i statusów celów
  app.get('/api/admin/backups', requireAdmin, async (_req, res) => {
    try {
      const payload = await backupService.listBackups();
      res.json({
        success: true,
        ...payload,
      });
    } catch (err: any) {
      logger.error('[Backups] Błąd odczytu listy kopii zapasowych:', err?.message || err);
      res.status(500).json({ error: 'Nie udało się pobrać listy lokalnych kopii zapasowych.' });
    }
  });

  // POST /api/admin/backups/run — ręczne wykonanie pełnej migawki i wysyłka na aktywne cele
  app.post('/api/admin/backups/run', requireAdmin, async (req, res) => {
    try {
      if (!(await enforceSameOriginIfPresent(req, res, stateStore))) return;

      const caller = (req as any).user;
      const clientIp = getClientIp(req);
      const rateCheck = backupActionLimiter.hit(`backup_run:${caller.id}:${clientIp}`);
      if (!rateCheck.allowed) {
        res.setHeader('Retry-After', rateCheck.retryAfterSeconds.toString());
        return res.status(429).json({
          error: 'Zbyt wiele prób ręcznego wykonania kopii zapasowej. Spróbuj ponownie później.',
          retryAfter: rateCheck.retryAfterSeconds,
        });
      }

      const confirmed = await verifyAdminPasswordConfirmation(req, res, stateStore);
      if (!confirmed) return;

      const report = await backupService.runBackupNow(confirmed.audit);
      return res.json({
        success: true,
        ...report,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Backups] Błąd ręcznego tworzenia kopii zapasowej:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się utworzyć kopii zapasowej.' });
    }
  });

  // POST /api/admin/backups/targets/:id/test — test połączenia, zapisu, odczytu i usunięcia pliku testowego
  app.post('/api/admin/backups/targets/:id/test', requireAdmin, async (req, res) => {
    try {
      if (!(await enforceSameOriginIfPresent(req, res, stateStore))) return;

      const caller = (req as any).user;
      const clientIp = getClientIp(req);
      const rateCheck = backupActionLimiter.hit(`backup_test:${caller.id}:${clientIp}`);
      if (!rateCheck.allowed) {
        res.setHeader('Retry-After', rateCheck.retryAfterSeconds.toString());
        return res.status(429).json({
          error: 'Zbyt wiele prób testowania celów kopii zapasowych. Odczekaj i spróbuj ponownie.',
          retryAfter: rateCheck.retryAfterSeconds,
        });
      }

      const confirmed = await verifyAdminPasswordConfirmation(req, res, stateStore);
      if (!confirmed) return;

      const targetId = String(req.params.id || '').trim();
      const result = await backupService.testTarget(targetId, confirmed.audit);
      if (!result) {
        return res.status(404).json({ error: 'Nie znaleziono wskazanego celu kopii zapasowej.' });
      }

      return res.json({
        success: result.ok,
        ...result,
      });
    } catch (err: any) {
      logger.error('[Backups] Błąd testu celu kopii zapasowej:', err?.message || err);
      return res.status(500).json({ error: 'Wystąpił błąd podczas testowania celu kopii zapasowej.' });
    }
  });

  // POST /api/admin/backups/targets/:id/approve-host-key — zatwierdzenie nowego klucza hosta SFTP (TOFU)
  app.post('/api/admin/backups/targets/:id/approve-host-key', requireAdmin, async (req, res) => {
    try {
      if (!(await enforceSameOriginIfPresent(req, res, stateStore))) return;

      const caller = (req as any).user;
      const clientIp = getClientIp(req);
      const rateCheck = adminSettingsLimiter.hit(`backup_hostkey:${caller.id}:${clientIp}`);
      if (!rateCheck.allowed) {
        res.setHeader('Retry-After', rateCheck.retryAfterSeconds.toString());
        return res.status(429).json({
          error: 'Zbyt wiele żądań zatwierdzenia klucza hosta. Spróbuj ponownie później.',
          retryAfter: rateCheck.retryAfterSeconds,
        });
      }

      const confirmed = await verifyAdminPasswordConfirmation(req, res, stateStore);
      if (!confirmed) return;

      const targetId = String(req.params.id || '').trim();
      const result = await backupService.approveHostKey(targetId, confirmed.audit);
      if (!result.ok) {
        return res.status(result.status).json({ error: result.error });
      }

      return res.json({
        success: true,
        target: result.target,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Backups] Błąd zatwierdzania klucza hosta SFTP:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się zatwierdzić klucza hosta SFTP.' });
    }
  });

  // GET /api/admin/backups/:name/download — bezpieczne pobieranie lokalnego archiwum kopii
  app.get('/api/admin/backups/:name/download', requireAdmin, async (req, res) => {
    try {
      const requestedName = String(req.params.name || '');
      const resolvedPath = backupService.resolveDownloadPath(requestedName);
      if (!resolvedPath) {
        return res.status(400).json({ error: 'Nieprawidłowa nazwa pliku kopii zapasowej.' });
      }

      const st = await fs.promises.stat(resolvedPath).catch(() => null);
      if (!st || !st.isFile()) {
        return res.status(404).json({ error: 'Nie znaleziono wskazanego pliku kopii zapasowej.' });
      }

      const safeFilename = path.basename(resolvedPath).replace(/["\r\n]/g, '');
      res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
      res.setHeader(
        'Content-Type',
        safeFilename.endsWith('.enc') ? 'application/octet-stream' : 'application/gzip'
      );
      res.setHeader('Content-Length', st.size.toString());

      const stream = fs.createReadStream(resolvedPath);
      stream.on('error', (err) => {
        logger.error('[Backups] Błąd strumieniowania pliku kopii:', escapeHtml(String(err?.message || err)));
        if (!res.headersSent) {
          res.status(500).json({ error: 'Nie udało się pobrać pliku kopii zapasowej.' });
        } else {
          res.end();
        }
      });
      stream.pipe(res);
    } catch (err: any) {
      logger.error('[Backups] Błąd pobierania pliku kopii zapasowej:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się pobrać pliku kopii zapasowej.' });
    }
  });
}
