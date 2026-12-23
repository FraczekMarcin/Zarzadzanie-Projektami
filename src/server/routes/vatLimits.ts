import express from 'express';
import { hasForbiddenKeys } from '../../utils/access.js';
import { getTodayIsoInTimezone } from '../../utils/deadlines.js';
import { parseMoney, toGrosze } from '../../utils/money.js';
import type { Permission, TenderParticipation } from '../../types/index.js';
import { can, canUserUseCompanyPermission } from '../../utils/permissions.js';
import { isValidIsoDate, TENDER_PARTICIPATIONS } from '../../utils/tenders.js';
import {
  getGlobalVatLimitsForState,
  VAT_LIMIT_MAX_PLN,
  validateVatExemptionLimits,
} from '../../utils/vatLimit.js';
import {
  computeVatLimitUsageWithTenders,
  MAX_SIMULATE_ENTRIES,
  simulateVatLimit,
  type SimulateVatLimitEntry,
} from '../../utils/vatLimitTenders.js';
import { getClientIp, SecurityContext } from '../security.js';
import { SessionStore } from '../sessions.js';
import { DISK_FULL_ERROR_MESSAGE, isDiskFullError, StateStore } from '../state.js';
import { logger } from '../logger.js';

const PUT_ALLOWED_KEYS = new Set<string>(['limits', 'expectedRevision']);
const SIMULATE_ALLOWED_KEYS = new Set<string>([
  'companyId',
  'entries',
  'excludeProjectId',
  'excludeTenderId',
  'participation',
]);
const SIMULATE_ENTRY_ALLOWED_KEYS = new Set<string>(['date', 'amountNet']);

function isPlainObject(val: unknown): val is Record<string, unknown> {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function hasAnyGlobalOrCompanyPermission(
  caller: any,
  perms: readonly Permission[],
  permConfig: any
): boolean {
  return perms.some(
    (p) => can(caller, p, undefined, permConfig) || canUserUseCompanyPermission(caller, p, permConfig)
  );
}

export function registerVatLimitRoutes(
  app: express.Express,
  deps: {
    stateStore: StateStore;
    sessionStore: SessionStore;
    security: SecurityContext;
  }
): void {
  const { stateStore, sessionStore, security } = deps;
  const { requireAuth, requireAdmin } = sessionStore;
  const { adminSettingsLimiter } = security;
  const { securityLogger } = stateStore;

  // GET /api/vat-limits — globalne roczne limity zwolnienia z VAT (nieujawniane w GET /api/state)
  app.get('/api/vat-limits', requireAuth, (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      const allowed = hasAnyGlobalOrCompanyPermission(
        caller,
        ['projects.view', 'tenders.view', 'economy.view'],
        permConfig
      );
      if (!allowed) {
        return res.status(403).json({
          error: 'Brak uprawnień do odczytu limitów zwolnienia z VAT.',
        });
      }

      const limits = getGlobalVatLimitsForState(appState);
      return res.json({
        limits,
        revision: appState.revision || 0,
      });
    } catch (err: any) {
      logger.error('[VatLimits] Błąd odczytu globalnych limitów VAT:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się odczytać limitów zwolnienia z VAT.' });
    }
  });

  // PUT /api/vat-limits — zapis globalnych limitów zwolnienia z VAT (wyłącznie admin, z kontrolą wersji If-Match)
  app.put('/api/vat-limits', requireAdmin, async (req, res) => {
    try {
      const caller = (req as any).user;
      const clientIp = getClientIp(req);
      const rateCheck = adminSettingsLimiter.hit(`vat-limits:${caller.id}:${clientIp}`);
      if (!rateCheck.allowed) {
        res.setHeader('Retry-After', rateCheck.retryAfterSeconds.toString());
        return res.status(429).json({
          error: 'Zbyt wiele prób zmiany limitów zwolnienia z VAT. Spróbuj ponownie później.',
          retryAfter: rateCheck.retryAfterSeconds,
        });
      }

      const body = req.body;
      if (!isPlainObject(body) || hasForbiddenKeys(body)) {
        return res.status(400).json({ error: 'Nieprawidłowy format danych limitów VAT.' });
      }

      for (const key of Object.keys(body)) {
        if (!PUT_ALLOWED_KEYS.has(key)) {
          return res.status(400).json({
            error: `Nieznane pole "${key}" w żądaniu zapisu limitów VAT.`,
            field: key,
          });
        }
      }

      const appState = stateStore.ensureStateStructure();
      const rawIfMatch =
        req.headers['if-match'] ||
        (body.expectedRevision !== undefined ? String(body.expectedRevision) : null);
      if (rawIfMatch) {
        const cleanMatch = String(rawIfMatch).replace(/["W\/]/g, '').trim();
        const currentRev = String(appState.revision || 0);
        if (cleanMatch !== '*' && cleanMatch !== currentRev) {
          return res.status(409).json({
            error: 'Konflikt wersji limitów VAT. Dane zostały zmienione przez inną sesję — odśwież i spróbuj ponownie.',
            code: 'REVISION_CONFLICT',
            currentRevision: appState.revision || 0,
          });
        }
      }

      if (!Object.prototype.hasOwnProperty.call(body, 'limits')) {
        return res.status(400).json({
          error: 'Wymagane pole "limits" (tablica rocznych limitów zwolnienia z VAT).',
          field: 'limits',
        });
      }

      const validation = validateVatExemptionLimits(body.limits);
      if (!validation.valid) {
        return res.status(400).json({
          error: validation.error,
          ...(validation.field ? { field: validation.field } : {}),
        });
      }

      const nextLimits = validation.limits ?? [];
      const previousLimits = getGlobalVatLimitsForState(appState);

      if (!appState.serverSettings || typeof appState.serverSettings !== 'object') {
        appState.serverSettings = {};
      }
      // Zapisujemy również pustą tablicę `[]`, aby wyczyszczenie limitów przez admina nie uruchamiało ponownej migracji.
      appState.serverSettings.vatExemptionLimits = nextLimits;

      const newRev = stateStore.bumpStateRevision();
      await stateStore.saveStateAtomicAsync();

      await securityLogger
        .record('vat_limits_changed', {
          userId: caller.id,
          ip: clientIp,
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: {
            previousCount: previousLimits.length,
            nextCount: nextLimits.length,
            years: nextLimits.map((l) => l.year),
          },
        })
        .catch(() => {});

      return res.json({
        success: true,
        limits: nextLimits,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[VatLimits] Błąd zapisu globalnych limitów VAT:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się zapisać limitów zwolnienia z VAT.' });
    }
  });

  // POST /api/vat-limits/simulate — symulacja wpływu dodatkowych kwot na limit (na pełnym stanie serwera)
  app.post('/api/vat-limits/simulate', requireAuth, (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      const body = req.body;
      if (!isPlainObject(body) || hasForbiddenKeys(body)) {
        return res.status(400).json({ error: 'Nieprawidłowy format danych symulacji limitu VAT.' });
      }

      for (const key of Object.keys(body)) {
        if (!SIMULATE_ALLOWED_KEYS.has(key)) {
          return res.status(400).json({
            error: `Nieznane pole "${key}" w żądaniu symulacji limitu VAT.`,
            field: key,
          });
        }
      }

      const simPerms: readonly Permission[] = [
        'projects.create',
        'projects.edit',
        'tenders.edit',
        'finance.view',
      ];
      const hasRoleBypass = caller.role === 'admin' || caller.role === 'project_manager';
      const hasAnyAccess =
        hasRoleBypass || hasAnyGlobalOrCompanyPermission(caller, simPerms, permConfig);
      if (!hasAnyAccess) {
        return res.status(403).json({
          error: 'Brak uprawnień do wykonania symulacji limitu zwolnienia z VAT.',
        });
      }

      if (typeof body.companyId !== 'string' || !body.companyId.trim()) {
        return res.status(400).json({
          error: 'Wymagany identyfikator firmy (companyId).',
          field: 'companyId',
        });
      }
      const companyId = body.companyId.trim();

      if (!hasRoleBypass) {
        const callerCompanyIds = Array.isArray(caller.companyIds)
          ? caller.companyIds.filter((cid: unknown): cid is string => typeof cid === 'string' && cid.trim().length > 0)
          : [];
        const hasGlobalScopedPerm = (['projects.edit', 'tenders.edit', 'finance.view'] as const).some((p) =>
          can(caller, p, undefined, permConfig)
        );
        if (!hasGlobalScopedPerm && callerCompanyIds.length > 0 && !callerCompanyIds.includes(companyId)) {
          return res.status(403).json({
            error: 'Brak uprawnień do symulacji limitu zwolnienia z VAT dla wskazanej firmy.',
          });
        }
        const hasAccessForCompany = simPerms.some((p) =>
          can(caller, p, { companyId }, permConfig)
        );
        if (!hasAccessForCompany) {
          return res.status(403).json({
            error: 'Brak uprawnień do symulacji limitu zwolnienia z VAT dla wskazanej firmy.',
          });
        }
      }

      const companies = Array.isArray(appState.companies) ? appState.companies : [];
      if (!companies.some((c: any) => c && c.id === companyId)) {
        return res.status(404).json({ error: 'Wskazana firma nie istnieje.' });
      }

      if (!Array.isArray(body.entries)) {
        return res.status(400).json({
          error: 'Pole "entries" musi być tablicą pozycji symulacji.',
          field: 'entries',
        });
      }
      if (body.entries.length > MAX_SIMULATE_ENTRIES) {
        return res.status(400).json({
          error: `Symulacja może zawierać maksymalnie ${MAX_SIMULATE_ENTRIES} pozycji.`,
          field: 'entries',
        });
      }

      const maxGrosze = toGrosze(VAT_LIMIT_MAX_PLN);
      const normalizedEntries: SimulateVatLimitEntry[] = [];
      for (let i = 0; i < body.entries.length; i++) {
        const item = body.entries[i];
        const fieldPrefix = `entries[${i}]`;
        if (!isPlainObject(item) || hasForbiddenKeys(item)) {
          return res.status(400).json({
            error: `Pozycja nr ${i + 1} w symulacji musi być poprawnym obiektem.`,
            field: fieldPrefix,
          });
        }
        for (const key of Object.keys(item)) {
          if (!SIMULATE_ENTRY_ALLOWED_KEYS.has(key)) {
            return res.status(400).json({
              error: `Nieznane pole "${key}" w pozycji nr ${i + 1} symulacji.`,
              field: `${fieldPrefix}.${key}`,
            });
          }
        }
        if (!isValidIsoDate(item.date)) {
          return res.status(400).json({
            error: `Nieprawidłowa data w pozycji nr ${i + 1} symulacji (oczekiwano RRRR-MM-DD).`,
            field: `${fieldPrefix}.date`,
          });
        }
        if (typeof item.amountNet !== 'number' || !Number.isFinite(item.amountNet)) {
          return res.status(400).json({
            error: `Kwota netto w pozycji nr ${i + 1} symulacji musi być liczbą.`,
            field: `${fieldPrefix}.amountNet`,
          });
        }
        const parsedAmount = parseMoney(item.amountNet);
        if (parsedAmount === null || toGrosze(parsedAmount) > maxGrosze) {
          return res.status(400).json({
            error: `Kwota netto w pozycji nr ${i + 1} symulacji musi być nieujemna (maks. 2 miejsca po przecinku, do 999 999 999,99 zł).`,
            field: `${fieldPrefix}.amountNet`,
          });
        }
        normalizedEntries.push({
          date: item.date.trim(),
          amountNet: parsedAmount,
        });
      }

      let excludeProjectId: string | undefined;
      if (body.excludeProjectId !== undefined && body.excludeProjectId !== null && body.excludeProjectId !== '') {
        if (typeof body.excludeProjectId !== 'string') {
          return res.status(400).json({
            error: 'Pole "excludeProjectId" musi być tekstem.',
            field: 'excludeProjectId',
          });
        }
        excludeProjectId = body.excludeProjectId.trim();
      }

      let excludeTenderId: string | undefined;
      if (body.excludeTenderId !== undefined && body.excludeTenderId !== null && body.excludeTenderId !== '') {
        if (typeof body.excludeTenderId !== 'string') {
          return res.status(400).json({
            error: 'Pole "excludeTenderId" musi być tekstem.',
            field: 'excludeTenderId',
          });
        }
        excludeTenderId = body.excludeTenderId.trim();
      }

      let participation: TenderParticipation = 'bidding';
      if (body.participation !== undefined && body.participation !== null && body.participation !== '') {
        if (
          typeof body.participation !== 'string' ||
          !TENDER_PARTICIPATIONS.includes(body.participation as TenderParticipation)
        ) {
          return res.status(400).json({
            error: 'Nieprawidłowy tryb udziału w przetargu (dozwolone: bidding, watching).',
            field: 'participation',
          });
        }
        participation = body.participation as TenderParticipation;
      }

      const limits = getGlobalVatLimitsForState(appState);
      const todayIso = getTodayIsoInTimezone(appState.serverSettings?.reminders?.timezone || 'Europe/Warsaw');

      const rows = simulateVatLimit({
        companyId,
        extraEntries: participation === 'watching' ? [] : normalizedEntries,
        excludeProjectId,
        excludeTenderId,
        todayIso,
        projects: appState.projects,
        tenders: appState.tenders,
        companies,
        limits,
        vatRates: appState.variables?.vatRates,
      });

      return res.json({
        companyId,
        rows,
      });
    } catch (err: any) {
      logger.error('[VatLimits] Błąd symulacji limitu VAT:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się wykonać symulacji limitu VAT.' });
    }
  });

  // GET /api/vat-limits/usage — zestawienie wykorzystania limitów (projekty + aktywne przetargi, na pełnym stanie serwera)
  app.get('/api/vat-limits/usage', requireAuth, (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      const hasGlobalEconomy = can(caller, 'economy.view', undefined, permConfig);
      const hasGlobalFinance = can(caller, 'finance.view', undefined, permConfig);
      const hasCompanyEconomy = canUserUseCompanyPermission(caller, 'economy.view', permConfig);
      const hasCompanyFinance = canUserUseCompanyPermission(caller, 'finance.view', permConfig);

      if (!hasGlobalEconomy && !hasGlobalFinance && !hasCompanyEconomy && !hasCompanyFinance) {
        return res.status(403).json({
          error: 'Brak uprawnień do odczytu wykorzystania limitów zwolnienia z VAT.',
        });
      }

      let requestedCompanyId: string | undefined;
      if (req.query.companyId !== undefined) {
        if (typeof req.query.companyId !== 'string') {
          return res.status(400).json({ error: 'Nieprawidłowy parametr companyId.' });
        }
        const trimmed = req.query.companyId.trim();
        if (trimmed) {
          requestedCompanyId = trimmed;
        }
      }

      const hasGlobal = hasGlobalEconomy || hasGlobalFinance;
      if (!hasGlobal && requestedCompanyId) {
        const canViewRequested =
          can(caller, 'economy.view', { companyId: requestedCompanyId }, permConfig) ||
          can(caller, 'finance.view', { companyId: requestedCompanyId }, permConfig);
        if (!canViewRequested) {
          return res.status(403).json({
            error: 'Brak uprawnień do odczytu wykorzystania limitów VAT dla wskazanej firmy.',
          });
        }
      }

      const companies = Array.isArray(appState.companies) ? appState.companies : [];
      const limits = getGlobalVatLimitsForState(appState);
      const todayIso = getTodayIsoInTimezone(appState.serverSettings?.reminders?.timezone || 'Europe/Warsaw');

      let rows = computeVatLimitUsageWithTenders({
        projects: appState.projects,
        tenders: appState.tenders,
        companies,
        limits,
        vatRates: appState.variables?.vatRates,
        todayIso,
        companyId: requestedCompanyId,
      });

      if (!hasGlobal) {
        rows = rows.filter(
          (row) =>
            can(caller, 'economy.view', { companyId: row.companyId }, permConfig) ||
            can(caller, 'finance.view', { companyId: row.companyId }, permConfig)
        );
      }

      return res.json({ rows, revision: appState.revision || 0 });
    } catch (err: any) {
      logger.error('[VatLimits] Błąd odczytu wykorzystania limitów VAT:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się odczytać wykorzystania limitów VAT.' });
    }
  });
}
