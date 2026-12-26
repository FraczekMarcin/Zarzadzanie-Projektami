import express from 'express';
import { getTodayIsoInTimezone } from '../../utils/deadlines.js';
import {
  buildPaymentsSummary,
  isValidPaymentIsoDate,
  PAYMENT_DIRECTIONS,
  PAYMENT_STATUSES,
  PAYMENTS_DEFAULT_TIMEZONE,
  type PaymentDirection,
  type PaymentStatus,
} from '../../utils/paymentsSummary.js';
import { can, canUserUseCompanyPermission } from '../../utils/permissions.js';
import { logger } from '../logger.js';
import { SessionStore } from '../sessions.js';
import { StateStore } from '../state.js';

export function registerEconomyRoutes(
  app: express.Express,
  deps: {
    stateStore: StateStore;
    sessionStore: SessionStore;
  }
): void {
  const { stateStore, sessionStore } = deps;
  const { requireAuth } = sessionStore;

  // GET /api/economy/payments — lista i zestawienie płatności planowanych, potwierdzonych i zaległych (wyłącznie po stronie serwera)
  app.get('/api/economy/payments', requireAuth, (req, res) => {
    try {
      const caller = (req as any).user;
      const appState = stateStore.ensureStateStructure();
      const permConfig = appState.permissionConfig;

      const hasGlobalEconomy = can(caller, 'economy.view', undefined, permConfig);
      const hasGlobalFinance = can(caller, 'finance.view', undefined, permConfig);
      const hasCompanyEconomy = canUserUseCompanyPermission(caller, 'economy.view', permConfig);
      const hasCompanyFinance = canUserUseCompanyPermission(caller, 'finance.view', permConfig);
      const hasGlobal = hasGlobalEconomy || hasGlobalFinance;

      if (!hasGlobal && !hasCompanyEconomy && !hasCompanyFinance) {
        return res.status(403).json({
          error: 'Brak uprawnień do odczytu zestawienia płatności.',
        });
      }

      // Walidacja parametrów zapytania
      let od: string | undefined;
      if (req.query.od !== undefined) {
        if (typeof req.query.od !== 'string' || !req.query.od.trim()) {
          return res.status(400).json({ error: 'Nieprawidłowy parametr "od" (wymagany format YYYY-MM-DD).' });
        }
        const trimmed = req.query.od.trim();
        if (!isValidPaymentIsoDate(trimmed)) {
          return res.status(400).json({ error: 'Nieprawidłowy parametr "od" (wymagany format YYYY-MM-DD).' });
        }
        od = trimmed;
      }

      let doDate: string | undefined;
      if (req.query.do !== undefined) {
        if (typeof req.query.do !== 'string' || !req.query.do.trim()) {
          return res.status(400).json({ error: 'Nieprawidłowy parametr "do" (wymagany format YYYY-MM-DD).' });
        }
        const trimmed = req.query.do.trim();
        if (!isValidPaymentIsoDate(trimmed)) {
          return res.status(400).json({ error: 'Nieprawidłowy parametr "do" (wymagany format YYYY-MM-DD).' });
        }
        doDate = trimmed;
      }

      let firmaId: string | undefined;
      if (req.query.firmaId !== undefined) {
        if (typeof req.query.firmaId !== 'string') {
          return res.status(400).json({ error: 'Nieprawidłowy parametr "firmaId".' });
        }
        const trimmed = req.query.firmaId.trim();
        if (trimmed) {
          firmaId = trimmed;
        }
      }

      let kierunek: PaymentDirection | undefined;
      if (req.query.kierunek !== undefined) {
        if (typeof req.query.kierunek !== 'string') {
          return res.status(400).json({ error: 'Nieprawidłowy parametr "kierunek".' });
        }
        const trimmed = req.query.kierunek.trim();
        if (trimmed) {
          if (!PAYMENT_DIRECTIONS.includes(trimmed as PaymentDirection)) {
            return res.status(400).json({
              error: 'Nieprawidłowy parametr "kierunek" (dozwolone: wplyw, wydatek).',
            });
          }
          kierunek = trimmed as PaymentDirection;
        }
      }

      let status: PaymentStatus | undefined;
      if (req.query.status !== undefined) {
        if (typeof req.query.status !== 'string') {
          return res.status(400).json({ error: 'Nieprawidłowy parametr "status".' });
        }
        const trimmed = req.query.status.trim();
        if (trimmed) {
          if (!PAYMENT_STATUSES.includes(trimmed as PaymentStatus)) {
            return res.status(400).json({
              error: 'Nieprawidłowy parametr "status" (dozwolone: zaplanowana, potwierdzona, zalegla).',
            });
          }
          status = trimmed as PaymentStatus;
        }
      }

      const timezone = PAYMENTS_DEFAULT_TIMEZONE;
      const todayIso = getTodayIsoInTimezone(timezone);
      const effectiveOd = od ?? `${todayIso.slice(0, 4)}-01-01`;
      const effectiveDo = doDate ?? `${todayIso.slice(0, 4)}-12-31`;

      if (effectiveOd > effectiveDo) {
        return res.status(400).json({
          error: 'Data początkowa "od" nie może być późniejsza niż data końcowa "do".',
        });
      }

      // Zakres firmowy dla użytkowników bez uprawnień globalnych
      if (!hasGlobal && firmaId) {
        if (firmaId === 'none') {
          return res.status(403).json({
            error: 'Brak uprawnień do odczytu płatności projektów bez przypisanej firmy.',
          });
        }
        const canViewCompany =
          can(caller, 'economy.view', { companyId: firmaId }, permConfig) ||
          can(caller, 'finance.view', { companyId: firmaId }, permConfig);
        if (!canViewCompany) {
          return res.status(403).json({
            error: 'Brak uprawnień do odczytu zestawienia płatności dla wskazanej firmy.',
          });
        }
      }

      let projektId: string | undefined;
      if (req.query.projektId !== undefined) {
        if (typeof req.query.projektId !== 'string') {
          return res.status(400).json({ error: 'Nieprawidłowy parametr "projektId".' });
        }
        const trimmed = req.query.projektId.trim();
        if (trimmed) {
          projektId = trimmed;
        }
      }

      const allProjects = Array.isArray(appState.projects) ? appState.projects : [];
      const companies = Array.isArray(appState.companies) ? appState.companies : [];

      const rbacVisibleProjects = hasGlobal
        ? allProjects
        : allProjects.filter((p: any) => {
            if (!p || !p.companyId) return false;
            return (
              can(caller, 'economy.view', { companyId: p.companyId }, permConfig) ||
              can(caller, 'finance.view', { companyId: p.companyId }, permConfig)
            );
          });

      const visibleProjects = projektId
        ? rbacVisibleProjects.filter((p: any) => p && p.id === projektId)
        : rbacVisibleProjects;

      const result = buildPaymentsSummary({
        projects: visibleProjects,
        companies,
        od: effectiveOd,
        do: effectiveDo,
        firmaId,
        kierunek,
        status,
        todayIso,
        timezone,
      });

      return res.json(result);
    } catch (err: any) {
      logger.error('[Economy] Błąd odczytu zestawienia płatności:', err?.message || err);
      return res.status(500).json({ error: 'Nie udało się odczytać zestawienia płatności.' });
    }
  });
}
