import express from 'express';
import { canAccessProject } from '../../utils/access.js';
import { filterContractorsForUser } from '../../utils/contractors.js';
import { can, canUserUseCompanyPermission } from '../../utils/permissions.js';
import { ContractorReminderService } from '../contractorReminders.js';
import { logger } from '../logger.js';
import { formatSmtpErrorPolish, MailerService } from '../mailer.js';
import { getClientIp, SecurityContext } from '../security.js';
import { SessionStore } from '../sessions.js';
import { SettingsService } from '../settings.js';
import { DISK_FULL_ERROR_MESSAGE, isDiskFullError, StateStore } from '../state.js';

export interface ContractorReminderRoutesDeps {
  stateStore: StateStore;
  sessionStore: SessionStore;
  security: SecurityContext;
  settingsService: SettingsService;
  mailer: MailerService;
  contractorReminderService: ContractorReminderService;
}

export function registerContractorReminderRoutes(
  app: express.Express,
  deps: ContractorReminderRoutesDeps
): void {
  const {
    stateStore,
    sessionStore,
    security,
    settingsService,
    mailer,
    contractorReminderService,
  } = deps;
  const { requireAuth } = sessionStore;
  const { remindersPreviewLimiter } = security;

  const requireContractorRemindersAccess: express.RequestHandler = (req, res, next) => {
    const caller = (req as any).user;
    if (!caller) {
      return res.status(401).json({ error: 'Wymagane uwierzytelnienie.' });
    }
    const appState = stateStore.ensureStateStructure();
    const permConfig = appState.permissionConfig;
    const allowed =
      caller.role === 'admin' ||
      can(caller, 'contractors.edit', undefined, permConfig) ||
      canUserUseCompanyPermission(caller, 'contractors.edit', permConfig);
    if (!allowed) {
      return res.status(403).json({
        error: 'Brak uprawnień do zarządzania przypomnieniami dla kontrahentów.',
      });
    }
    return next();
  };

  const handleStatus: express.RequestHandler = (_req, res) => {
    try {
      const status = contractorReminderService.getStatus();
      return res.json(status);
    } catch (err: any) {
      logger.error('[ContractorReminders] Błąd pobierania statusu:', err?.message || err);
      return res
        .status(500)
        .json({ error: 'Nie udało się pobrać statusu przypomnień dla kontrahentów.' });
    }
  };

  const handlePreview: express.RequestHandler = async (req, res) => {
    const caller = (req as any).user;
    const clientIp = getClientIp(req);
    const rateCheck = remindersPreviewLimiter.hit(
      `contractor_reminders_preview:${caller.id}:${clientIp}`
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
        error:
          'Serwer SMTP nie jest skonfigurowany. Skonfiguruj i zapisz ustawienia SMTP przed wysłaniem podglądu.',
      });
    }

    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const hasGlobalEdit =
        caller.role === 'admin' || can(caller, 'contractors.edit', undefined, permConfig);
      const scope = hasGlobalEdit
        ? undefined
        : {
            projects: (Array.isArray(appState.projects) ? appState.projects : []).filter(
              (p: any) => p && canAccessProject(caller, p, permConfig)
            ),
            contractors: filterContractorsForUser(
              appState.contractors,
              caller,
              appState,
              permConfig
            ),
          };
      const result = await contractorReminderService.sendPreview(caller, scope);
      return res.json({
        success: true,
        message: `Wysłano wiadomość podglądu przypomnienia dla kontrahenta na adres ${result.to}.`,
        ...result,
      });
    } catch (err: any) {
      const smtpPass = settingsService.getRuntimeSmtpConfig().password;
      const friendlyError = formatSmtpErrorPolish(err, smtpPass);
      logger.warn(`[ContractorReminders] Błąd wysyłki podglądu (${caller.id}): ${friendlyError}`);
      return res.status(502).json({ error: friendlyError });
    }
  };

  const handleRunNow: express.RequestHandler = async (req, res) => {
    const caller = (req as any).user;
    if (!mailer.isMailConfigured()) {
      return res.status(400).json({
        error:
          'Serwer SMTP nie jest skonfigurowany. Skonfiguruj i zapisz ustawienia SMTP przed uruchomieniem wysyłki.',
      });
    }

    const force = Boolean(req.body?.force);
    try {
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;
      const hasGlobalEdit =
        caller?.role === 'admin' || can(caller, 'contractors.edit', undefined, permConfig);
      const result = hasGlobalEdit
        ? await contractorReminderService.runNow({ force })
        : await contractorReminderService.runNow({
            force,
            scoped: true,
            projects: (Array.isArray(appState.projects) ? appState.projects : []).filter(
              (p: any) => p && canAccessProject(caller, p, permConfig)
            ),
            contractors: filterContractorsForUser(
              appState.contractors,
              caller,
              appState,
              permConfig
            ),
          });
      return res.json({
        success: true,
        ...result,
        status: contractorReminderService.getStatus(),
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error(
        '[ContractorReminders] Błąd ręcznego uruchomienia wysyłki:',
        err?.message || err
      );
      return res
        .status(500)
        .json({ error: 'Nie udało się uruchomić wysyłki przypomnień do kontrahentów.' });
    }
  };

  for (const prefix of ['/api/contractor-reminders', '/api/admin/contractor-reminders']) {
    app.get(`${prefix}/status`, requireAuth, requireContractorRemindersAccess, handleStatus);
    app.post(`${prefix}/preview`, requireAuth, requireContractorRemindersAccess, handlePreview);
    app.post(`${prefix}/run-now`, requireAuth, requireContractorRemindersAccess, handleRunNow);
  }
}
