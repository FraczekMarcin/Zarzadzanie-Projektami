import {
  PersistedTenderReminderSentRecord,
  PersistedTenderReminderState,
  buildTenderReminderDigests,
  computeNextTenderRemindersAt,
  renderTenderReminderDigestEmail,
  shouldRunTenderRemindersNow,
} from '../utils/tenderReminders.js';
import { can, canUserUseCompanyPermission } from '../utils/permissions.js';
import { escapeHtml, localDateString } from '../utils/reminders.js';
import { isValidEmail } from '../utils/settingsSchema.js';
import { logger } from './logger.js';
import { MailerService, formatSmtpErrorPolish } from './mailer.js';
import { REMINDER_DEFAULT_SEND_DELAY_MS } from './reminders.js';
import type { SettingsService } from './settings.js';
import type { StateStore } from './state.js';

export const MAX_PERSISTED_TENDER_REMINDER_RECORDS = 5000;

export interface TenderReminderStatusPayload {
  enabled: boolean;
  lastRunDate: string | null;
  lastRunAt: string | null;
  sentCount: number;
  skippedCount: number;
  errorCount: number;
  lastError: string | null;
  nextScheduledAt: string | null;
  smtpConfigured: boolean;
}

export interface TenderReminderRunResult {
  executed: boolean;
  alreadyRanToday: boolean;
  smtpConfigured: boolean;
  date: string;
  sentCount: number;
  skippedCount: number;
  errorCount: number;
  lastError: string | null;
}

export interface TenderReminderPreviewResult {
  to: string;
  tenderCount: number;
  date: string;
}

export interface TenderReminderService {
  stop: () => void;
  getStatus: () => TenderReminderStatusPayload;
  tick: () => Promise<TenderReminderRunResult | null>;
  runNow: (options?: { force?: boolean }) => Promise<TenderReminderRunResult>;
  sendPreview: (caller: {
    id: string;
    name?: string;
    email?: string;
    role?: string;
    groupIds?: string[];
    companyIds?: string[];
    permissionGrants?: any[];
    permissionDenials?: any[];
  }) => Promise<TenderReminderPreviewResult>;
}

function defaultDelay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getOrInitTenderReminderState(appState: any): PersistedTenderReminderState {
  const existing =
    appState && appState.tenderReminderState && typeof appState.tenderReminderState === 'object'
      ? appState.tenderReminderState
      : {};

  const sentRecords: PersistedTenderReminderSentRecord[] = Array.isArray(existing.sentRecords)
    ? existing.sentRecords.filter(
        (r: any): r is PersistedTenderReminderSentRecord =>
          Boolean(
            r &&
              typeof r === 'object' &&
              typeof r.key === 'string' &&
              typeof r.tenderId === 'string' &&
              typeof r.userId === 'string' &&
              typeof r.daysBefore === 'number'
          )
      )
    : [];

  return {
    lastRunDate: typeof existing.lastRunDate === 'string' ? existing.lastRunDate : null,
    lastRunAt: typeof existing.lastRunAt === 'string' ? existing.lastRunAt : null,
    sentCount: typeof existing.sentCount === 'number' ? existing.sentCount : 0,
    skippedCount: typeof existing.skippedCount === 'number' ? existing.skippedCount : 0,
    errorCount: typeof existing.errorCount === 'number' ? existing.errorCount : 0,
    lastError: typeof existing.lastError === 'string' ? existing.lastError : null,
    sentUserIdsDate:
      typeof existing.sentUserIdsDate === 'string' ? existing.sentUserIdsDate : null,
    sentUserIdsToday: Array.isArray(existing.sentUserIdsToday)
      ? existing.sentUserIdsToday.filter((id: unknown): id is string => typeof id === 'string')
      : [],
    sentRecords,
  };
}

export function createTenderReminderService(deps: {
  stateStore: StateStore;
  settingsService: SettingsService;
  mailer: MailerService;
  now?: () => number;
  delayFn?: (ms: number) => Promise<void>;
  sendDelayMs?: number;
}): TenderReminderService {
  const { stateStore, settingsService, mailer } = deps;
  const now = deps.now ?? (() => Date.now());
  const delayFn = deps.delayFn ?? defaultDelay;
  const sendDelayMs =
    typeof deps.sendDelayMs === 'number' && deps.sendDelayMs >= 0
      ? deps.sendDelayMs
      : REMINDER_DEFAULT_SEND_DELAY_MS;

  let stopped = false;
  let activeRunPromise: Promise<TenderReminderRunResult> | null = null;
  let lastMissingSmtpLoggedDate: string | null = null;

  async function persistTenderReminderState(nextState: PersistedTenderReminderState): Promise<void> {
    const appState = stateStore.ensureStateStructure();
    const boundedRecords =
      nextState.sentRecords.length > MAX_PERSISTED_TENDER_REMINDER_RECORDS
        ? nextState.sentRecords.slice(-MAX_PERSISTED_TENDER_REMINDER_RECORDS)
        : nextState.sentRecords;
    appState.tenderReminderState = {
      ...nextState,
      sentRecords: boundedRecords,
    };
    stateStore.setAppState(appState);
    await stateStore.saveStateAtomicAsync();
  }

  function getStatus(): TenderReminderStatusPayload {
    const appState = stateStore.ensureStateStructure();
    const persisted = getOrInitTenderReminderState(appState);
    const settings = settingsService.getEffectiveTenderReminderSettings();
    const currentMs = now();

    return {
      enabled: settings.enabled,
      lastRunDate: persisted.lastRunDate,
      lastRunAt: persisted.lastRunAt,
      sentCount: persisted.sentCount,
      skippedCount: persisted.skippedCount,
      errorCount: persisted.errorCount,
      lastError: persisted.lastError,
      nextScheduledAt: computeNextTenderRemindersAt(currentMs, settings, persisted.lastRunDate),
      smtpConfigured: mailer.isMailConfigured(),
    };
  }

  async function executeRun(options: {
    force: boolean;
    isManual: boolean;
  }): Promise<TenderReminderRunResult> {
    if (activeRunPromise) {
      return await activeRunPromise;
    }

    const runPromise = (async (): Promise<TenderReminderRunResult> => {
      const currentMs = now();
      const currentIso = new Date(currentMs).toISOString();
      const settings = settingsService.getEffectiveTenderReminderSettings();
      const todayStr = localDateString(currentMs, settings.timezone);
      const appState = stateStore.ensureStateStructure();
      const persisted = getOrInitTenderReminderState(appState);

      if (persisted.sentUserIdsDate !== todayStr) {
        persisted.sentUserIdsDate = todayStr;
        persisted.sentUserIdsToday = [];
      }

      if (
        !options.force &&
        !options.isManual &&
        !shouldRunTenderRemindersNow(currentMs, settings, persisted.lastRunDate)
      ) {
        return {
          executed: false,
          alreadyRanToday: persisted.lastRunDate === todayStr,
          smtpConfigured: mailer.isMailConfigured(),
          date: todayStr,
          sentCount: 0,
          skippedCount: 0,
          errorCount: 0,
          lastError: persisted.lastError,
        };
      }

      if (!mailer.isMailConfigured()) {
        const msg = 'Serwer SMTP nie jest skonfigurowany — nie wysłano przypomnień o przetargach.';
        persisted.lastRunAt = currentIso;
        persisted.sentCount = 0;
        persisted.skippedCount = 0;
        persisted.errorCount = 1;
        persisted.lastError = msg;
        await persistTenderReminderState(persisted);

        if (options.isManual || lastMissingSmtpLoggedDate !== todayStr) {
          lastMissingSmtpLoggedDate = todayStr;
          await stateStore.securityLogger
            .record('tender_reminders_failed', {
              details: { sentCount: 0, skippedCount: 0, errorCount: 1, reason: 'smtp_not_configured' },
            })
            .catch(() => {});
          logger.warn('[TenderReminders] Pominięto wysyłkę: serwer SMTP nie jest skonfigurowany.');
        }

        return {
          executed: false,
          alreadyRanToday: false,
          smtpConfigured: false,
          date: todayStr,
          sentCount: 0,
          skippedCount: 0,
          errorCount: 1,
          lastError: msg,
        };
      }

      const alreadyRanToday = !options.force && persisted.lastRunDate === todayStr;
      const users = Array.isArray(appState.users) ? appState.users : [];
      const tenders = Array.isArray(appState.tenders) ? appState.tenders : [];
      const permConfig = appState.permissionConfig;

      const sentRecordKeys = new Set(persisted.sentRecords.map((r) => r.key));
      const digests = buildTenderReminderDigests({
        tenders,
        users,
        permissionConfig: permConfig,
        now: currentMs,
        settings,
        sentRecordKeys,
        force: options.force,
      });

      const eligibleRecipientsCount = users.filter(
        (u: any) =>
          u &&
          u.id &&
          u.isApproved !== false &&
          typeof u.email === 'string' &&
          isValidEmail(u.email) &&
          (can(u, 'tenders.view', undefined, permConfig) ||
            canUserUseCompanyPermission(u, 'tenders.view', permConfig))
      ).length;
      const digestUserIds = new Set(digests.map((d) => d.user.id));
      let skippedCount = users.filter(
        (u: any) =>
          u &&
          u.id &&
          u.isApproved !== false &&
          typeof u.email === 'string' &&
          isValidEmail(u.email) &&
          !digestUserIds.has(u.id) &&
          (can(u, 'tenders.view', undefined, permConfig) ||
            canUserUseCompanyPermission(u, 'tenders.view', permConfig))
      ).length;
      if (skippedCount === 0 && eligibleRecipientsCount > digestUserIds.size) {
        skippedCount = eligibleRecipientsCount - digestUserIds.size;
      }

      const alreadySentTodaySet = new Set(persisted.sentUserIdsToday);
      const smtpPassword = settingsService.getRuntimeSmtpConfig().password;

      let sentCount = 0;
      let errorCount = 0;
      let lastError: string | null = null;
      let attemptIndex = 0;

      for (const digest of digests) {
        if (!options.force && alreadySentTodaySet.has(digest.user.id)) {
          skippedCount += 1;
          continue;
        }

        if (attemptIndex > 0) {
          await delayFn(sendDelayMs);
        }
        attemptIndex += 1;

        const rendered = renderTenderReminderDigestEmail(digest, settings.appBaseUrl);

        try {
          await mailer.sendMail({
            to: digest.user.email,
            subject: rendered.subject,
            text: rendered.text,
            html: rendered.html,
          });
          sentCount += 1;
          if (!alreadySentTodaySet.has(digest.user.id)) {
            alreadySentTodaySet.add(digest.user.id);
            persisted.sentUserIdsToday.push(digest.user.id);
          }
          for (const item of digest.items) {
            if (!sentRecordKeys.has(item.recordKey)) {
              sentRecordKeys.add(item.recordKey);
              persisted.sentRecords.push({
                key: item.recordKey,
                tenderId: item.tenderId,
                userId: digest.user.id,
                daysBefore: item.daysBefore,
                kind: item.kind,
                targetDate: item.targetDate,
                sentAt: currentIso,
              });
            }
          }
          await persistTenderReminderState(persisted);
        } catch (err: any) {
          errorCount += 1;
          lastError = formatSmtpErrorPolish(err, smtpPassword);
          logger.warn(
            `[TenderReminders] Nie udało się wysłać przypomnienia do użytkownika (${digest.user.id}): ${lastError}`
          );
        }
      }

      persisted.lastRunDate = todayStr;
      persisted.lastRunAt = currentIso;
      persisted.sentCount = sentCount;
      persisted.skippedCount = skippedCount;
      persisted.errorCount = errorCount;
      persisted.lastError = lastError;
      await persistTenderReminderState(persisted);

      const logDetails = { sentCount, skippedCount, errorCount };
      if (sentCount > 0 || errorCount === 0) {
        await stateStore.securityLogger
          .record('tender_reminders_sent', { details: logDetails })
          .catch(() => {});
      }
      if (errorCount > 0) {
        await stateStore.securityLogger
          .record('tender_reminders_failed', { details: logDetails })
          .catch(() => {});
      }

      logger.info(
        `[TenderReminders] Zakończono przebieg (${todayStr}): wysłano=${sentCount}, pominięto=${skippedCount}, błędy=${errorCount}.`
      );

      return {
        executed: true,
        alreadyRanToday,
        smtpConfigured: true,
        date: todayStr,
        sentCount,
        skippedCount,
        errorCount,
        lastError,
      };
    })();

    activeRunPromise = runPromise;
    try {
      return await runPromise;
    } finally {
      if (activeRunPromise === runPromise) {
        activeRunPromise = null;
      }
    }
  }

  async function tick(): Promise<TenderReminderRunResult | null> {
    if (stopped) return null;
    const settings = settingsService.getEffectiveTenderReminderSettings();
    const appState = stateStore.ensureStateStructure();
    const persisted = getOrInitTenderReminderState(appState);
    if (!shouldRunTenderRemindersNow(now(), settings, persisted.lastRunDate)) {
      return null;
    }
    return await executeRun({ force: false, isManual: false });
  }

  async function runNow(options: { force?: boolean } = {}): Promise<TenderReminderRunResult> {
    return await executeRun({
      force: Boolean(options.force),
      isManual: true,
    });
  }

  async function sendPreview(caller: {
    id: string;
    name?: string;
    email?: string;
    role?: string;
    groupIds?: string[];
    companyIds?: string[];
    permissionGrants?: any[];
    permissionDenials?: any[];
  }): Promise<TenderReminderPreviewResult> {
    if (!mailer.isMailConfigured()) {
      throw new Error('Serwer SMTP nie jest skonfigurowany. Uzupełnij i zapisz ustawienia SMTP.');
    }
    const cleanEmail = typeof caller.email === 'string' ? caller.email.trim() : '';
    if (!cleanEmail || !isValidEmail(cleanEmail)) {
      throw new Error('Twoje konto nie ma przypisanego prawidłowego adresu e-mail.');
    }

    const currentMs = now();
    const settings = settingsService.getEffectiveTenderReminderSettings();
    const appState = stateStore.ensureStateStructure();
    const tenders = Array.isArray(appState.tenders) ? appState.tenders : [];
    const todayStr = localDateString(currentMs, settings.timezone);

    const previewUser = {
      id: caller.id,
      name: caller.name || cleanEmail,
      email: cleanEmail,
      role: (caller.role || 'admin') as any,
      department: '',
      initials: '',
      isApproved: true,
      tenderReminders: true,
      ...(caller.groupIds ? { groupIds: caller.groupIds } : {}),
      ...(caller.companyIds ? { companyIds: caller.companyIds } : {}),
      ...(caller.permissionGrants ? { permissionGrants: caller.permissionGrants } : {}),
      ...(caller.permissionDenials ? { permissionDenials: caller.permissionDenials } : {}),
    };

    const digests = buildTenderReminderDigests({
      tenders,
      users: [previewUser],
      permissionConfig: appState.permissionConfig,
      now: currentMs,
      settings,
      force: true,
    });

    if (digests.length > 0) {
      const digest = digests[0];
      const rendered = renderTenderReminderDigestEmail(digest, settings.appBaseUrl);
      await mailer.sendMail({
        to: cleanEmail,
        subject: `[PODGLĄD] ${rendered.subject}`,
        text: rendered.text,
        html: rendered.html,
      });
      return {
        to: cleanEmail,
        tenderCount: digest.items.length,
        date: digest.date,
      };
    }

    const safeName = previewUser.name;
    const emptySubject = `[PODGLĄD] Przypomnienie o terminach przetargów (0) — ${todayStr}`;
    const emptyText = [
      `Dzień dobry, ${safeName}!`,
      '',
      `To jest podgląd przypomnienia o terminach przetargów (stan na ${todayStr}, strefa ${settings.timezone}).`,
      'Obecnie żadne ogłoszone postępowanie nie przypada w wybranym oknie dni przed terminem.',
      '',
      '---',
      'Aby wyłączyć przypomnienia o terminach przetargów, zaloguj się do aplikacji Zarządzanie Projektami i zmień preferencję w ustawieniach swojego konta.',
    ].join('\n');
    const emptyHtml = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:640px;margin:0 auto;padding:24px;color:#1e293b;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;">
      <h2 style="margin:0 0 8px 0;font-size:18px;color:#0f172a;">[PODGLĄD] Zarządzanie Projektami — przypomnienie o przetargach</h2>
      <p style="margin:0 0 12px 0;font-size:13px;color:#475569;">
        Dzień dobry, <strong>${escapeHtml(safeName)}</strong>! Stan na dzień <strong>${escapeHtml(todayStr)}</strong> (${escapeHtml(settings.timezone)}).
      </p>
      <p style="margin:0;padding:12px;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;font-size:13px;color:#334155;">
        Obecnie żadne ogłoszone postępowanie nie przypada w skonfigurowanych progach dni (${escapeHtml(settings.daysBefore.join(', ') || 'brak')}).
      </p>
    </div>`;

    await mailer.sendMail({
      to: cleanEmail,
      subject: emptySubject,
      text: emptyText,
      html: emptyHtml,
    });

    return {
      to: cleanEmail,
      tenderCount: 0,
      date: todayStr,
    };
  }

  function stop(): void {
    stopped = true;
  }

  return {
    stop,
    getStatus,
    tick,
    runNow,
    sendPreview,
  };
}
