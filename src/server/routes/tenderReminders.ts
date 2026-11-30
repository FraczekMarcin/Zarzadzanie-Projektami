import express from 'express';
import { formatSmtpErrorPolish, MailerService } from '../mailer.js';
import { TenderReminderService } from '../tenderReminders.js';
import { SecurityContext, getClientIp } from '../security.js';
import { SessionStore } from '../sessions.js';
import { SettingsService } from '../settings.js';
import { DISK_FULL_ERROR_MESSAGE, isDiskFullError } from '../state.js';
import { logger } from '../logger.js';

export interface TenderReminderRoutesDeps {
  sessionStore: SessionStore;
  security: SecurityContext;
  settingsService: SettingsService;
  mailer: MailerService;
  tenderReminderService: TenderReminderService;
}

export function registerTenderReminderRoutes(
  app: express.Express,
  deps: TenderReminderRoutesDeps
): void {
  const { sessionStore, security, settingsService, mailer, tenderReminderService } = deps;
  const { requireAdmin } = sessionStore;
  const { remindersPreviewLimiter } = security;

  // GET /api/admin/tender-reminders/status
  app.get('/api/admin/tender-reminders/status', requireAdmin, (_req, res) => {
    try {
      const status = tenderReminderService.getStatus();
      res.json(status);
    } catch (err: any) {
      logger.error('[TenderReminders] Błąd pobierania statusu:', err?.message || err);
      res.status(500).json({ error: 'Nie udało się pobrać statusu przypomnień o przetargach.' });
    }
  });

  // POST /api/admin/tender-reminders/preview
  app.post('/api/admin/tender-reminders/preview', requireAdmin, async (req, res) => {
    const caller = (req as any).user;
    const clientIp = getClientIp(req);
    const rateCheck = remindersPreviewLimiter.hit(
      `tender_reminders_preview:${caller.id}:${clientIp}`
    );
    if (!rateCheck.allowed) {
      res.setHeader('Retry-After', rateCheck.retryAfterSeconds.toString());
      return res.status(429).json({
        error: 'Przekroczono limit wysyłki podglądu przypomnień (maksymalnie 3 na godzinę).',
        retryAfter: rateCheck.retryAfterSeconds,
      });
    }

    if (!mailer.isMailConfigured()) {
      return res.status(400).json({
        error: 'Serwer SMTP nie jest skonfigurowany. Skonfiguruj i zapisz ustawienia SMTP przed wysłaniem podglądu.',
      });
    }

    try {
      const result = await tenderReminderService.sendPreview(caller);
      return res.json({
        success: true,
        message: `Wysłano wiadomość podglądu przypomnienia o przetargach na adres ${result.to}.`,
        ...result,
      });
    } catch (err: any) {
      const smtpPass = settingsService.getRuntimeSmtpConfig().password;
      const friendlyError = formatSmtpErrorPolish(err, smtpPass);
      logger.warn(`[TenderReminders] Błąd wysyłki podglądu (${caller.id}): ${friendlyError}`);
      return res.status(502).json({ error: friendlyError });
    }
  });

  // POST /api/admin/tender-reminders/run-now
  app.post('/api/admin/tender-reminders/run-now', requireAdmin, async (req, res) => {
    if (!mailer.isMailConfigured()) {
      return res.status(400).json({
        error: 'Serwer SMTP nie jest skonfigurowany. Skonfiguruj i zapisz ustawienia SMTP przed uruchomieniem wysyłki.',
      });
    }

    const force = Boolean(req.body?.force);
    try {
      const result = await tenderReminderService.runNow({ force });
      return res.json({
        success: true,
        ...result,
        status: tenderReminderService.getStatus(),
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[TenderReminders] Błąd ręcznego uruchomienia wysyłki:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się uruchomić wysyłki przypomnień o przetargach.' });
    }
  });
}
