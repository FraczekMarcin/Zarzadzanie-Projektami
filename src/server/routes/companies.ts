import express from 'express';
import crypto from 'crypto';
import type { Company, ProjectNumberingScope, VatExemptionLimit } from '../../types/index.js';
import { filterCompaniesForUser, hasForbiddenKeys } from '../../utils/access.js';
import {
  getDefaultCompanyColor,
  isValidCompanyColor,
  normalizeCompanyColor,
} from '../../utils/colorContrast.js';
import { sanitizeVatExemptionLimits, validateVatExemptionLimits } from '../../utils/vatLimit.js';
import { getClientIp } from '../security.js';
import { DISK_FULL_ERROR_MESSAGE, isDiskFullError, StateStore } from '../state.js';
import { SessionStore } from '../sessions.js';
import { logger } from '../logger.js';

export const MAX_COMPANIES_COUNT = 26;
export const COMPANY_NAME_MAX_LENGTH = 200;
export const COMPANY_VAT_BASIS_MAX_LENGTH = 200;
export const COMPANY_LETTER_REGEX = /^[A-Z]$/;

const ALLOWED_COMPANY_CREATE_KEYS = new Set<string>([
  'name',
  'letter',
  'color',
  'nip',
  'address',
  'isActive',
  'vatPayer',
  'vatExemptionBasis',
  'vatExemptionLimits',
]);

const ALLOWED_COMPANY_UPDATE_KEYS = new Set<string>([
  'id',
  ...ALLOWED_COMPANY_CREATE_KEYS,
]);

function findUnknownBodyKey(body: Record<string, unknown>, allowedKeys: ReadonlySet<string>): string | null {
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) return key;
  }
  return null;
}

function areVatExemptionLimitsEqual(
  a?: readonly VatExemptionLimit[],
  b?: readonly VatExemptionLimit[]
): boolean {
  const listA = Array.isArray(a) ? a : [];
  const listB = Array.isArray(b) ? b : [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i++) {
    if (listA[i].year !== listB[i].year || listA[i].limitPln !== listB[i].limitPln) {
      return false;
    }
  }
  return true;
}

export function companyHasProjects(appState: any, companyId: string): boolean {
  const projects = Array.isArray(appState?.projects) ? appState.projects : [];
  if (projects.some((p: any) => p && p.companyId === companyId)) {
    return true;
  }

  const trash = Array.isArray(appState?.trash) ? appState.trash : [];
  if (
    trash.some(
      (entry: any) =>
        entry &&
        entry.type === 'project' &&
        entry.payload?.project?.companyId === companyId
    )
  ) {
    return true;
  }

  return false;
}

export function sanitizeImportedCompanies(rawCompanies: unknown): Company[] {
  if (!Array.isArray(rawCompanies)) return [];
  const result: Company[] = [];
  const usedLetters = new Set<string>();
  const usedIds = new Set<string>();

  for (const item of rawCompanies) {
    if (result.length >= MAX_COMPANIES_COUNT) break;
    if (!item || typeof item !== 'object') continue;

    const rawName = typeof (item as any).name === 'string' ? (item as any).name.trim() : '';
    const rawLetter = typeof (item as any).letter === 'string' ? (item as any).letter.trim().toUpperCase() : '';
    if (!rawName || rawName.length > COMPANY_NAME_MAX_LENGTH) continue;
    if (!COMPANY_LETTER_REGEX.test(rawLetter) || usedLetters.has(rawLetter)) continue;

    const rawId = typeof (item as any).id === 'string' && (item as any).id.trim()
      ? (item as any).id.trim()
      : crypto.randomUUID();
    if (usedIds.has(rawId)) continue;

    const rawNip = typeof (item as any).nip === 'string' ? (item as any).nip.trim().slice(0, 50) : '';
    const rawAddress = typeof (item as any).address === 'string' ? (item as any).address.trim().slice(0, 200) : '';
    const isActive = typeof (item as any).isActive === 'boolean' ? (item as any).isActive : true;
    const vatPayer = typeof (item as any).vatPayer === 'boolean' ? (item as any).vatPayer : true;
    const rawBasis =
      typeof (item as any).vatExemptionBasis === 'string'
        ? (item as any).vatExemptionBasis.trim().slice(0, COMPANY_VAT_BASIS_MAX_LENGTH)
        : '';
    const vatExemptionLimits = sanitizeVatExemptionLimits((item as any).vatExemptionLimits);
    const normalizedColor = normalizeCompanyColor((item as any).color);

    usedLetters.add(rawLetter);
    usedIds.add(rawId);

    result.push({
      id: rawId,
      name: rawName,
      letter: rawLetter,
      ...(normalizedColor ? { color: normalizedColor } : {}),
      ...(rawNip ? { nip: rawNip } : {}),
      ...(rawAddress ? { address: rawAddress } : {}),
      isActive,
      vatPayer,
      ...(rawBasis ? { vatExemptionBasis: rawBasis } : {}),
      ...(vatExemptionLimits && vatExemptionLimits.length > 0 ? { vatExemptionLimits } : {}),
    });
  }

  return result;
}

export function registerCompanyRoutes(
  app: express.Express,
  deps: { stateStore: StateStore; sessionStore: SessionStore }
): void {
  const { stateStore, sessionStore } = deps;
  const { requireAuth, requireAdmin } = sessionStore;
  const { securityLogger } = stateStore;

  // GET /api/companies — widoczne dla wszystkich zalogowanych (nip, address, vatPayer, vatExemptionLimits wg uprawnień i własności projektów)
  app.get('/api/companies', requireAuth, (req, res) => {
    const appState = stateStore.ensureStateStructure();
    const caller = (req as any).user;
    const companies = filterCompaniesForUser(
      appState.companies || [],
      caller,
      appState.projects || [],
      appState.permissionConfig
    );
    const projectNumbering = appState.projectNumbering || { scope: 'year' as ProjectNumberingScope };

    return res.json({
      companies,
      projectNumbering,
    });
  });

  // PUT /api/companies/settings — tryb numeracji ('year' | 'company') oraz domyślna firma (tylko admin)
  app.put('/api/companies/settings', requireAdmin, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const caller = (req as any).user;

      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }

      const body = req.body || {};
      const currentSettings = appState.projectNumbering || { scope: 'year' as ProjectNumberingScope };
      const nextSettings: { scope: ProjectNumberingScope; defaultCompanyId?: string } = {
        scope: currentSettings.scope === 'company' ? 'company' : 'year',
        ...(currentSettings.defaultCompanyId ? { defaultCompanyId: currentSettings.defaultCompanyId } : {}),
      };

      if (body.scope !== undefined) {
        if (body.scope !== 'year' && body.scope !== 'company') {
          return res.status(400).json({ error: 'Nieprawidłowy tryb numeracji projektów (dozwolone: year lub company).' });
        }
        nextSettings.scope = body.scope;
      }

      if (Object.prototype.hasOwnProperty.call(body, 'defaultCompanyId')) {
        if (body.defaultCompanyId === null || body.defaultCompanyId === '') {
          delete nextSettings.defaultCompanyId;
        } else if (typeof body.defaultCompanyId === 'string') {
          const cid = body.defaultCompanyId.trim();
          const comp = (appState.companies || []).find((c: Company) => c.id === cid);
          if (!comp || !comp.isActive) {
            return res.status(400).json({ error: 'Domyślna firma musi istnieć i być aktywna.' });
          }
          nextSettings.defaultCompanyId = cid;
        } else {
          return res.status(400).json({ error: 'Nieprawidłowy identyfikator domyślnej firmy.' });
        }
      }

      appState.projectNumbering = nextSettings;
      const newRev = stateStore.bumpStateRevision();
      await stateStore.saveStateAtomicAsync();

      await securityLogger
        .record('settings_changed', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: { section: 'projectNumbering', scope: nextSettings.scope },
        })
        .catch(() => {});

      return res.json({
        success: true,
        projectNumbering: appState.projectNumbering,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd aktualizacji ustawień numeracji firm:', err);
      return res.status(500).json({ error: err.message });
    }
  });

  // POST /api/companies — tworzenie firmy (tylko admin)
  app.post('/api/companies', requireAdmin, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const caller = (req as any).user;

      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({ error: 'Treść żądania musi być obiektem JSON.' });
      }

      const unknownKey = findUnknownBodyKey(req.body, ALLOWED_COMPANY_CREATE_KEYS);
      if (unknownKey) {
        return res.status(400).json({ error: `Nieznane pole "${unknownKey}" w żądaniu.` });
      }

      const companies: Company[] = Array.isArray(appState.companies) ? appState.companies : [];
      if (companies.length >= MAX_COMPANIES_COUNT) {
        return res.status(400).json({ error: 'Osiągnięto maksymalny limit 26 firm (A–Z).' });
      }

      const body = req.body;
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) {
        return res.status(400).json({ error: 'Wymagana nazwa firmy.' });
      }
      if (name.length > COMPANY_NAME_MAX_LENGTH) {
        return res.status(400).json({ error: `Nazwa firmy może mieć maksymalnie ${COMPANY_NAME_MAX_LENGTH} znaków.` });
      }

      const letter = typeof body.letter === 'string' ? body.letter.trim().toUpperCase() : '';
      if (!COMPANY_LETTER_REGEX.test(letter)) {
        return res.status(400).json({ error: 'Litera firmy musi być pojedynczą wielką literą A–Z.' });
      }

      if (companies.some((c) => c.letter.toUpperCase() === letter)) {
        return res.status(409).json({ error: `Litera "${letter}" jest już przypisana do innej firmy.` });
      }

      if (body.nip !== undefined && body.nip !== null && typeof body.nip !== 'string') {
        return res.status(400).json({ error: 'NIP musi być ciągiem znaków.' });
      }
      if (body.address !== undefined && body.address !== null && typeof body.address !== 'string') {
        return res.status(400).json({ error: 'Adres musi być ciągiem znaków.' });
      }
      if (body.isActive !== undefined && typeof body.isActive !== 'boolean') {
        return res.status(400).json({ error: 'Pole isActive musi być wartością logiczną.' });
      }
      if (body.vatPayer !== undefined && typeof body.vatPayer !== 'boolean') {
        return res.status(400).json({ error: 'Pole vatPayer musi być wartością logiczną.' });
      }
      if (
        body.vatExemptionBasis !== undefined &&
        body.vatExemptionBasis !== null &&
        typeof body.vatExemptionBasis !== 'string'
      ) {
        return res.status(400).json({ error: 'Podstawa zwolnienia z VAT musi być ciągiem znaków.' });
      }

      let vatExemptionLimits: VatExemptionLimit[] | undefined;
      if (body.vatExemptionLimits !== undefined) {
        const limitsValidation = validateVatExemptionLimits(body.vatExemptionLimits);
        if (!limitsValidation.valid) {
          return res.status(400).json({
            error: limitsValidation.error,
            ...(limitsValidation.field ? { field: limitsValidation.field } : {}),
          });
        }
        if (limitsValidation.limits && limitsValidation.limits.length > 0) {
          vatExemptionLimits = limitsValidation.limits;
        }
      }

      const nip = typeof body.nip === 'string' ? body.nip.trim() : '';
      if (nip.length > 50) {
        return res.status(400).json({ error: 'NIP może mieć maksymalnie 50 znaków.' });
      }

      const address = typeof body.address === 'string' ? body.address.trim() : '';
      if (address.length > COMPANY_NAME_MAX_LENGTH) {
        return res.status(400).json({ error: `Adres może mieć maksymalnie ${COMPANY_NAME_MAX_LENGTH} znaków.` });
      }

      const vatExemptionBasis =
        typeof body.vatExemptionBasis === 'string' ? body.vatExemptionBasis.trim() : '';
      if (vatExemptionBasis.length > COMPANY_VAT_BASIS_MAX_LENGTH) {
        return res.status(400).json({
          error: `Podstawa zwolnienia z VAT może mieć maksymalnie ${COMPANY_VAT_BASIS_MAX_LENGTH} znaków.`,
        });
      }

      let color = getDefaultCompanyColor(letter);
      if (body.color !== undefined && body.color !== null && body.color !== '') {
        if (typeof body.color !== 'string' || !isValidCompanyColor(body.color)) {
          return res.status(400).json({
            error: 'Kolor firmy musi być zapisany w formacie heksadecymalnym #RRGGBB (np. #1D4ED8).',
            field: 'color',
          });
        }
        color = normalizeCompanyColor(body.color) || color;
      }

      const newCompany: Company = {
        id: crypto.randomUUID(),
        name,
        letter,
        color,
        ...(nip ? { nip } : {}),
        ...(address ? { address } : {}),
        isActive: body.isActive !== undefined ? body.isActive : true,
        vatPayer: body.vatPayer !== undefined ? body.vatPayer : true,
        ...(vatExemptionBasis ? { vatExemptionBasis } : {}),
        ...(vatExemptionLimits ? { vatExemptionLimits } : {}),
      };

      companies.push(newCompany);
      appState.companies = companies;

      const newRev = stateStore.bumpStateRevision();
      await stateStore.saveStateAtomicAsync();

      await securityLogger
        .record('company_created', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: {
            companyId: newCompany.id,
            name: newCompany.name,
            letter: newCompany.letter,
            ...(newCompany.vatExemptionLimits
              ? { vatExemptionLimitsCount: newCompany.vatExemptionLimits.length }
              : {}),
          },
        })
        .catch(() => {});

      return res.status(201).json({
        success: true,
        company: newCompany,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd tworzenia firmy:', err);
      return res.status(500).json({ error: err.message });
    }
  });

  // Wspólna obsługa aktualizacji firmy dla PATCH i PUT /api/companies/:id (tylko admin)
  const handleUpdateCompany: express.RequestHandler = async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const caller = (req as any).user;

      if (hasForbiddenKeys(req.body)) {
        return res.status(400).json({ error: 'Niedozwolony klucz w żądaniu (__proto__, constructor, prototype).' });
      }
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({ error: 'Treść żądania musi być obiektem JSON.' });
      }

      const unknownKey = findUnknownBodyKey(req.body, ALLOWED_COMPANY_UPDATE_KEYS);
      if (unknownKey) {
        return res.status(400).json({ error: `Nieznane pole "${unknownKey}" w żądaniu.` });
      }

      const { id } = req.params;
      if (req.body.id !== undefined && req.body.id !== id) {
        return res.status(400).json({ error: 'Pole id nie zgadza się z identyfikatorem firmy w adresie.' });
      }

      const companies: Company[] = Array.isArray(appState.companies) ? appState.companies : [];
      const company = companies.find((c) => c.id === id);
      if (!company) {
        return res.status(404).json({ error: `Firma o ID "${id}" nie istnieje.` });
      }

      const body = req.body;

      // Walidacja wszystkich pól przed modyfikacją stanu w pamięci
      let nextName: string | undefined;
      if (body.name !== undefined) {
        if (typeof body.name !== 'string') {
          return res.status(400).json({ error: 'Nazwa firmy musi być ciągiem znaków.' });
        }
        const trimmedName = body.name.trim();
        if (!trimmedName) {
          return res.status(400).json({ error: 'Wymagana nazwa firmy.' });
        }
        if (trimmedName.length > COMPANY_NAME_MAX_LENGTH) {
          return res.status(400).json({ error: `Nazwa firmy może mieć maksymalnie ${COMPANY_NAME_MAX_LENGTH} znaków.` });
        }
        nextName = trimmedName;
      }

      let nextLetter: string | undefined;
      if (body.letter !== undefined) {
        if (typeof body.letter !== 'string') {
          return res.status(400).json({ error: 'Litera firmy musi być pojedynczą wielką literą A–Z.' });
        }
        const candidateLetter = body.letter.trim().toUpperCase();
        if (!COMPANY_LETTER_REGEX.test(candidateLetter)) {
          return res.status(400).json({ error: 'Litera firmy musi być pojedynczą wielką literą A–Z.' });
        }
        if (candidateLetter !== company.letter.toUpperCase()) {
          if (companyHasProjects(appState, company.id)) {
            return res.status(409).json({
              error: 'Nie można zmienić litery firmy, ponieważ posiada przypisane projekty.',
            });
          }
          if (companies.some((c) => c.id !== company.id && c.letter.toUpperCase() === candidateLetter)) {
            return res.status(409).json({ error: `Litera "${candidateLetter}" jest już przypisana do innej firmy.` });
          }
          nextLetter = candidateLetter;
        }
      }

      if (Object.prototype.hasOwnProperty.call(body, 'nip')) {
        if (body.nip !== null && body.nip !== '' && typeof body.nip !== 'string') {
          return res.status(400).json({ error: 'NIP musi być ciągiem znaków.' });
        }
        if (typeof body.nip === 'string' && body.nip.trim().length > 50) {
          return res.status(400).json({ error: 'NIP może mieć maksymalnie 50 znaków.' });
        }
      }

      if (Object.prototype.hasOwnProperty.call(body, 'address')) {
        if (body.address !== null && body.address !== '' && typeof body.address !== 'string') {
          return res.status(400).json({ error: 'Adres musi być ciągiem znaków.' });
        }
        if (typeof body.address === 'string' && body.address.trim().length > COMPANY_NAME_MAX_LENGTH) {
          return res.status(400).json({ error: `Adres może mieć maksymalnie ${COMPANY_NAME_MAX_LENGTH} znaków.` });
        }
      }

      if (body.isActive !== undefined && typeof body.isActive !== 'boolean') {
        return res.status(400).json({ error: 'Pole isActive musi być wartością logiczną.' });
      }

      if (body.vatPayer !== undefined && typeof body.vatPayer !== 'boolean') {
        return res.status(400).json({ error: 'Pole vatPayer musi być wartością logiczną.' });
      }

      if (Object.prototype.hasOwnProperty.call(body, 'vatExemptionBasis')) {
        if (
          body.vatExemptionBasis !== null &&
          body.vatExemptionBasis !== '' &&
          typeof body.vatExemptionBasis !== 'string'
        ) {
          return res.status(400).json({ error: 'Podstawa zwolnienia z VAT musi być ciągiem znaków.' });
        }
        if (
          typeof body.vatExemptionBasis === 'string' &&
          body.vatExemptionBasis.trim().length > COMPANY_VAT_BASIS_MAX_LENGTH
        ) {
          return res.status(400).json({
            error: `Podstawa zwolnienia z VAT może mieć maksymalnie ${COMPANY_VAT_BASIS_MAX_LENGTH} znaków.`,
          });
        }
      }

      let hasVatLimitsPatch = false;
      let nextVatLimits: VatExemptionLimit[] | undefined;
      if (Object.prototype.hasOwnProperty.call(body, 'vatExemptionLimits') && body.vatExemptionLimits !== undefined) {
        const limitsValidation = validateVatExemptionLimits(body.vatExemptionLimits);
        if (!limitsValidation.valid) {
          return res.status(400).json({
            error: limitsValidation.error,
            ...(limitsValidation.field ? { field: limitsValidation.field } : {}),
          });
        }
        hasVatLimitsPatch = true;
        nextVatLimits =
          limitsValidation.limits && limitsValidation.limits.length > 0
            ? limitsValidation.limits
            : undefined;
      }

      let nextColorPatch: { provided: boolean; value: string | undefined } = {
        provided: false,
        value: undefined,
      };
      if (Object.prototype.hasOwnProperty.call(body, 'color')) {
        if (body.color === null || body.color === '') {
          nextColorPatch = { provided: true, value: getDefaultCompanyColor(nextLetter || company.letter) };
        } else if (typeof body.color === 'string' && isValidCompanyColor(body.color)) {
          nextColorPatch = { provided: true, value: normalizeCompanyColor(body.color) };
        } else {
          return res.status(400).json({
            error: 'Kolor firmy musi być zapisany w formacie heksadecymalnym #RRGGBB (np. #1D4ED8).',
            field: 'color',
          });
        }
      }

      // Zastosowanie zwalidowanych zmian
      const previousVatPayer = company.vatPayer !== false;
      const previousVatLimits = Array.isArray(company.vatExemptionLimits)
        ? company.vatExemptionLimits.map((l) => ({ ...l }))
        : undefined;

      if (nextName !== undefined) {
        company.name = nextName;
      }
      if (nextLetter !== undefined) {
        company.letter = nextLetter;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'nip')) {
        if (body.nip === null || body.nip === '') {
          delete company.nip;
        } else if (typeof body.nip === 'string') {
          const trimmedNip = body.nip.trim();
          if (trimmedNip) company.nip = trimmedNip;
          else delete company.nip;
        }
      }
      if (Object.prototype.hasOwnProperty.call(body, 'address')) {
        if (body.address === null || body.address === '') {
          delete company.address;
        } else if (typeof body.address === 'string') {
          const trimmedAddress = body.address.trim();
          if (trimmedAddress) company.address = trimmedAddress;
          else delete company.address;
        }
      }
      if (body.isActive !== undefined) {
        company.isActive = body.isActive;
        if (!body.isActive && appState.projectNumbering?.defaultCompanyId === company.id) {
          delete appState.projectNumbering.defaultCompanyId;
        }
      }
      if (body.vatPayer !== undefined) {
        company.vatPayer = body.vatPayer;
      } else if (typeof company.vatPayer !== 'boolean') {
        company.vatPayer = true;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'vatExemptionBasis')) {
        if (body.vatExemptionBasis === null || body.vatExemptionBasis === '') {
          delete company.vatExemptionBasis;
        } else if (typeof body.vatExemptionBasis === 'string') {
          const trimmedBasis = body.vatExemptionBasis.trim();
          if (trimmedBasis) company.vatExemptionBasis = trimmedBasis;
          else delete company.vatExemptionBasis;
        }
      }
      if (hasVatLimitsPatch) {
        if (nextVatLimits && nextVatLimits.length > 0) {
          company.vatExemptionLimits = nextVatLimits;
        } else {
          delete company.vatExemptionLimits;
        }
      }
      if (nextColorPatch.provided) {
        if (nextColorPatch.value) {
          company.color = nextColorPatch.value;
        } else {
          delete company.color;
        }
      }

      const vatPayerChanged = company.vatPayer !== previousVatPayer;
      const vatExemptionLimitsChanged =
        hasVatLimitsPatch && !areVatExemptionLimitsEqual(previousVatLimits, company.vatExemptionLimits);

      const newRev = stateStore.bumpStateRevision();
      await stateStore.saveStateAtomicAsync();

      await securityLogger
        .record('company_updated', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: {
            companyId: company.id,
            name: company.name,
            letter: company.letter,
            isActive: company.isActive,
            vatPayer: company.vatPayer,
            ...(vatPayerChanged ? { vatPayerChanged: true, previousVatPayer } : {}),
            ...(vatExemptionLimitsChanged
              ? {
                  vatExemptionLimitsChanged: true,
                  vatExemptionLimitsCount: company.vatExemptionLimits?.length ?? 0,
                }
              : {}),
          },
        })
        .catch(() => {});

      return res.json({
        success: true,
        company,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd aktualizacji firmy:', err);
      return res.status(500).json({ error: err.message });
    }
  };

  app.patch('/api/companies/:id', requireAdmin, handleUpdateCompany);
  app.put('/api/companies/:id', requireAdmin, handleUpdateCompany);

  // DELETE /api/companies/:id — usunięcie firmy (409 gdy są projekty, tylko admin)
  app.delete('/api/companies/:id', requireAdmin, async (req, res) => {
    try {
      const appState = stateStore.ensureStateStructure();
      const caller = (req as any).user;
      const { id } = req.params;

      const companies: Company[] = Array.isArray(appState.companies) ? appState.companies : [];
      const idx = companies.findIndex((c) => c.id === id);
      if (idx === -1) {
        return res.status(404).json({ error: `Firma o ID "${id}" nie istnieje.` });
      }

      if (companyHasProjects(appState, id)) {
        return res.status(409).json({
          error: 'Nie można usunąć firmy, ponieważ posiada przypisane projekty. Zmień status firmy na nieaktywną.',
        });
      }

      const [removed] = companies.splice(idx, 1);
      appState.companies = companies;

      if (appState.projectNumbering?.defaultCompanyId === id) {
        delete appState.projectNumbering.defaultCompanyId;
      }

      const newRev = stateStore.bumpStateRevision();
      await stateStore.saveStateAtomicAsync();

      await securityLogger
        .record('company_deleted', {
          userId: caller.id,
          ip: getClientIp(req),
          userAgent: (req.headers['user-agent'] || '').slice(0, 100),
          details: { companyId: removed.id, name: removed.name, letter: removed.letter },
        })
        .catch(() => {});

      return res.json({
        success: true,
        revision: newRev,
      });
    } catch (err: any) {
      if (isDiskFullError(err)) {
        return res.status(507).json({ error: DISK_FULL_ERROR_MESSAGE });
      }
      logger.error('[Server API] Błąd usuwania firmy:', err);
      return res.status(500).json({ error: err.message });
    }
  });
}
