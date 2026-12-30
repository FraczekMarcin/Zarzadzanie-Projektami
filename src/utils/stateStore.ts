import fs from 'fs';
import path from 'path';
import { encryptSecret, decryptUserSecrets } from './secretBox.js';
import { TrustedDeviceRecord } from './trustedDevices.js';
import { normalizeVariablesState, ServerVariablesState } from './variablesSchema.js';
import { migrateLegacyTemplate } from './templateValidation.js';
import { normalizeCompanyColor } from './colorContrast.js';
import { logger } from '../server/logger.js';

import {
  normalizePermissionConfig,
  sanitizePermissionArray,
  sanitizeStringIdArray,
} from './permissions.js';
import { calcGrossFromNet, calcNetFromGross, roundMoney } from './money.js';
import { clearOrphanedDeliverableTrancheLinks } from './deliverables.js';
import { resolveTypeAndSubtypeBySubtypeId } from './projectMeta.js';
import { sanitizeVatExemptionLimits } from './vatLimit.js';
import { normalizeEntitiesDurationDays } from './deadlines.js';
import { normalizeProjectContractTerms } from './contractAnnexes.js';
import { capUncompletedTasksProgress } from './progress.js';

import type {
  Client,
  Company,
  Contractor,
  PermissionConfig,
  ProjectNumberingSettings,
  ProjectTemplate,
  Tender,
} from '../types/index.js';

export interface AppState {
  initialized?: boolean;
  revision: number;
  tasks: any[];
  projects: any[];
  clients?: Client[];
  contractors?: Contractor[];
  tenders?: Tender[];
  projectTemplates?: ProjectTemplate[];
  companies?: Company[];
  projectNumbering?: ProjectNumberingSettings;
  permissionConfig?: PermissionConfig;
  users: any[];
  comments: any[];
  activityLogs: any[];
  trash?: any[];
  reminderState?: any;
  weeklySummaryState?: any;
  tenderReminderState?: any;
  contractorReminderState?: any;
  backupState?: any;
  trustedDevices?: TrustedDeviceRecord[];
  variables?: ServerVariablesState;
  updatedAt?: string;
  [key: string]: any;
}

export interface StateStore {
  load(): Promise<AppState | null>;
  save(state: AppState): Promise<void>;
}

export function normalizeStateStructure(raw?: any): AppState {
  const state: AppState = raw && typeof raw === 'object'
    ? raw
    : {
        initialized: true,
        revision: 0,
        tasks: [],
        projects: [],
        clients: [],
        contractors: [],
        tenders: [],
        projectTemplates: [],
        companies: [],
        projectNumbering: { scope: 'year' },
        users: [],
        comments: [],
        activityLogs: [],
        trash: [],
        updatedAt: new Date().toISOString(),
      };

  if (typeof state.revision !== 'number') {
    state.revision = 0;
  }
  if (!Array.isArray(state.tasks)) state.tasks = [];
  if (!Array.isArray(state.projects)) state.projects = [];
  if (!Array.isArray(state.clients)) state.clients = [];
  if (!Array.isArray(state.contractors)) state.contractors = [];
  if (!Array.isArray(state.tenders)) state.tenders = [];
  if (!Array.isArray(state.projectTemplates)) state.projectTemplates = [];
  if (!Array.isArray(state.companies)) state.companies = [];
  if (!state.projectNumbering || typeof state.projectNumbering !== 'object') {
    state.projectNumbering = { scope: 'year' };
  } else {
    state.projectNumbering = {
      scope: state.projectNumbering.scope === 'company' ? 'company' : 'year',
      ...(typeof state.projectNumbering.defaultCompanyId === 'string' && state.projectNumbering.defaultCompanyId
        ? { defaultCompanyId: state.projectNumbering.defaultCompanyId }
        : {}),
    };
  }
  if (!Array.isArray(state.users)) state.users = [];
  if (!Array.isArray(state.comments)) state.comments = [];
  if (!Array.isArray(state.activityLogs)) state.activityLogs = [];
  if (!Array.isArray(state.trash)) state.trash = [];
  if (!Array.isArray(state.trustedDevices)) state.trustedDevices = [];
  state.variables = normalizeVariablesState(state.variables);
  state.permissionConfig = normalizePermissionConfig(state.permissionConfig);

  const validGroupIds = new Set(state.permissionConfig.permissionGroups.map((g) => g.id));
  const validCompanyIds = new Set(
    state.companies.filter((c: any) => c && typeof c.id === 'string').map((c: any) => c.id)
  );
  for (const u of state.users) {
    if (!u || typeof u !== 'object') continue;
    if (u.groupIds !== undefined) {
      const cleaned = sanitizeStringIdArray(u.groupIds).filter((gid) => validGroupIds.has(gid));
      if (cleaned.length > 0) u.groupIds = cleaned;
      else delete u.groupIds;
    }
    if (u.companyIds !== undefined) {
      const cleaned = sanitizeStringIdArray(u.companyIds).filter((cid) => validCompanyIds.has(cid));
      if (cleaned.length > 0) u.companyIds = cleaned;
      else delete u.companyIds;
    }
    if (u.permissionGrants !== undefined) {
      const cleaned = sanitizePermissionArray(u.permissionGrants);
      if (cleaned.length > 0) u.permissionGrants = cleaned;
      else delete u.permissionGrants;
    }
    if (u.permissionDenials !== undefined) {
      const cleaned = sanitizePermissionArray(u.permissionDenials);
      if (cleaned.length > 0) u.permissionDenials = cleaned;
      else delete u.permissionDenials;
    }
  }

  for (const c of state.companies) {
    if (!c || typeof c !== 'object') continue;
    if (typeof c.vatPayer !== 'boolean') {
      c.vatPayer = true;
    }
    if (typeof c.vatExemptionBasis === 'string') {
      const trimmedBasis = c.vatExemptionBasis.trim().slice(0, 200);
      if (trimmedBasis) {
        c.vatExemptionBasis = trimmedBasis;
      } else {
        delete c.vatExemptionBasis;
      }
    } else if (c.vatExemptionBasis !== undefined) {
      delete c.vatExemptionBasis;
    }
    if (c.vatExemptionLimits !== undefined) {
      const sanitizedLimits = sanitizeVatExemptionLimits(c.vatExemptionLimits);
      if (sanitizedLimits && sanitizedLimits.length > 0) {
        c.vatExemptionLimits = sanitizedLimits;
      } else {
        delete c.vatExemptionLimits;
      }
    }
    if (c.color !== undefined) {
      const normalizedColor = normalizeCompanyColor(c.color);
      if (normalizedColor) {
        c.color = normalizedColor;
      } else {
        delete c.color;
      }
    }
  }
  if (
    state.serverSettings &&
    typeof state.serverSettings === 'object' &&
    state.serverSettings.vatExemptionLimits !== undefined
  ) {
    if (Array.isArray(state.serverSettings.vatExemptionLimits)) {
      state.serverSettings.vatExemptionLimits =
        sanitizeVatExemptionLimits(state.serverSettings.vatExemptionLimits) ?? [];
    } else {
      delete state.serverSettings.vatExemptionLimits;
    }
  }
  const companyById = new Map<string, any>();
  for (const comp of state.companies) {
    if (comp && typeof comp.id === 'string') {
      companyById.set(comp.id, comp);
    }
  }
  const configuredTypes = state.variables?.projectTypes;

  for (const t of state.tasks) {
    if (t && typeof t.revision !== 'number') t.revision = 1;
  }
  capUncompletedTasksProgress(state.tasks, {
    taskStatuses: state.variables?.taskStatuses,
  });
  for (const p of state.projects) {
    if (!p || typeof p !== 'object') continue;
    if (typeof p.revision !== 'number') p.revision = 1;
    if (Array.isArray(p.valueComponents)) {
      if (!Array.isArray(p.milestones) || p.milestones.length === 0) {
        const comp = p.companyId ? companyById.get(p.companyId) : undefined;
        const isVatExempt = comp?.vatPayer === false;
        const vatRate =
          isVatExempt
            ? 0
            : typeof p.projectVatRate === 'number' && Number.isFinite(p.projectVatRate)
              ? p.projectVatRate
              : 23;
        const rawComps = p.valueComponents.filter((vc: any) => vc && typeof vc === 'object');
        const compSum = roundMoney(
          rawComps.reduce((sum: number, vc: any) => sum + (Number(vc.amount) || 0), 0)
        );
        const matchesGrossCloser =
          !isVatExempt &&
          typeof p.projectValue === 'number' &&
          typeof p.projectValueGross === 'number' &&
          p.projectValueGross > p.projectValue &&
          Math.abs(compSum - p.projectValueGross) < Math.abs(compSum - p.projectValue);

        p.milestones = rawComps.map((vc: any, idx: number) => {
          const rawAmount = roundMoney(Number(vc.amount) || 0);
          const amountNet = matchesGrossCloser
            ? calcNetFromGross(rawAmount, vatRate)
            : rawAmount;
          const amountGross = isVatExempt
            ? amountNet
            : matchesGrossCloser
              ? rawAmount
              : calcGrossFromNet(amountNet, vatRate);
          const { typeId, subtypeId } = resolveTypeAndSubtypeBySubtypeId(
            vc.subtypeId,
            configuredTypes
          );
          return {
            id: typeof vc.id === 'string' && vc.id.trim() ? vc.id.trim() : `ms-migrated-${idx + 1}`,
            name:
              typeof vc.name === 'string' && vc.name.trim()
                ? vc.name.trim().slice(0, 200)
                : `Element ${idx + 1}`,
            ...(typeId ? { typeId } : {}),
            ...(subtypeId ? { subtypeId } : {}),
            amountNet,
            amountGross,
            isAccepted: false,
            ...(typeof vc.notes === 'string' && vc.notes.trim()
              ? { notes: vc.notes.trim().slice(0, 2000) }
              : {}),
            source: 'tender' as const,
          };
        });
      }
      delete p.valueComponents;
    } else if ('valueComponents' in p) {
      delete p.valueComponents;
    }
    if (
      Array.isArray(p.deliverables) &&
      p.deliverables.some((d: any) => d && typeof d.trancheId === 'string' && d.trancheId.trim())
    ) {
      const validTrancheIds = new Set<string>(
        (Array.isArray(p.paymentTranches) ? p.paymentTranches : [])
          .filter((t: any) => t && typeof t.id === 'string' && Boolean(t.id.trim()))
          .map((t: any) => String(t.id).trim())
      );
      p.deliverables = clearOrphanedDeliverableTrancheLinks(p.deliverables, validTrancheIds);
    }
    normalizeProjectContractTerms(p);
  }
  for (const td of state.tenders) {
    if (td && typeof td.revision !== 'number') td.revision = 1;
  }

  state.projectTemplates = state.projectTemplates
    .filter((tpl: any) => tpl && typeof tpl === 'object')
    .map((tpl: any) => {
      if (!tpl.typeId || 'category' in tpl) {
        const migrated = migrateLegacyTemplate(tpl, {
          builtIn: Boolean(tpl.builtIn),
          allowedProjectTypes: state.variables?.projectTypes,
        });
        return migrated;
      }
      return tpl;
    });

  normalizeEntitiesDurationDays(state);

  return state;
}

export function serializeStateForDisk(state: AppState | null | undefined, appSecret: string): string {
  if (!state) return JSON.stringify(state);
  const stateCopy = {
    ...state,
    users: (state.users || []).map((u: any) => {
      const uCopy = { ...u };
      if (uCopy.twoFactorSecret && typeof uCopy.twoFactorSecret === 'string') {
        uCopy.twoFactorSecret = encryptSecret(uCopy.twoFactorSecret, appSecret);
      }
      if (uCopy.pending2FA && typeof uCopy.pending2FA.secret === 'string') {
        uCopy.pending2FA = {
          ...uCopy.pending2FA,
          secret: encryptSecret(uCopy.pending2FA.secret, appSecret),
        };
      }
      return uCopy;
    }),
  };
  return JSON.stringify(stateCopy);
}

export interface JsonFileStateStoreOptions {
  filePath: string;
  appSecret: string;
  isProduction?: boolean;
  reset2faOnStart?: boolean;
}

export class JsonFileStateStore implements StateStore {
  private readonly filePath: string;
  private readonly appSecret: string;
  private readonly isProduction: boolean;
  private readonly reset2faOnStart: boolean;

  constructor(options: JsonFileStateStoreOptions) {
    this.filePath = options.filePath;
    this.appSecret = options.appSecret;
    this.isProduction = options.isProduction ?? true;
    this.reset2faOnStart = options.reset2faOnStart ?? false;
  }

  async load(): Promise<AppState | null> {
    if (!fs.existsSync(this.filePath)) {
      return null;
    }

    const raw = await fs.promises.readFile(this.filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    const state = normalizeStateStructure(parsed);

    const decryptResult = decryptUserSecrets(state.users, this.appSecret, {
      resetOnFailure: this.reset2faOnStart,
    });

    state.users = decryptResult.users;

    if (decryptResult.failed.length > 0) {
      const affectedUserIds = Array.from(
        new Set(decryptResult.failed.map((f) => f.userId || 'nieznany'))
      );
      if (this.reset2faOnStart) {
        logger.warn(
          `[Server WARN] Uruchomiono z RESET_2FA_ON_START=true: zresetowano 2FA u ${affectedUserIds.length} użytkowników, których sekretów nie można było odszyfrować (userId: ${affectedUserIds.join(', ')}).`
        );
        await this.save(state);
      } else if (this.isProduction) {
        logger.error(
          'APP_SECRET nie pasuje do danych w app_state.json; przywróć poprawny APP_SECRET z .env sprzed zmiany albo, ostatecznie, uruchom z RESET_2FA_ON_START=true.'
        );
        throw new Error('APP_SECRET nie pasuje do danych w app_state.json');
      } else {
        logger.warn(
          `[Server WARN] APP_SECRET nie pasuje do danych 2FA użytkowników (userId: ${affectedUserIds.join(', ')}) (tryb development - kontynuacja).`
        );
      }
    } else if (decryptResult.migrated) {
      logger.info(
        '[Server] Wykryto niezaszyfrowane sekrety 2FA w app_state.json - zostaną zaszyfrowane przy zapisie.'
      );
      await this.save(state);
    }

    return state;
  }

  async save(state: AppState): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmpFile = `${this.filePath}.tmp`;
    const content = serializeStateForDisk(state, this.appSecret);
    let handle: fs.promises.FileHandle | null = null;
    try {
      handle = await fs.promises.open(tmpFile, 'w', 0o600);
      await handle.writeFile(content, 'utf-8');
      await handle.chmod(0o600);
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.promises.rename(tmpFile, this.filePath);
    } catch (err) {
      if (handle) {
        await handle.close().catch(() => {});
      }
      await fs.promises.unlink(tmpFile).catch(() => {});
      throw err;
    }
  }
}

function cloneAppState(state: AppState): AppState {
  return JSON.parse(JSON.stringify(state));
}

export class MemoryStateStore implements StateStore {
  private snapshot: AppState | null;

  constructor(initialState: AppState | null = null) {
    this.snapshot = initialState ? cloneAppState(initialState) : null;
  }

  async load(): Promise<AppState | null> {
    if (!this.snapshot) return null;
    return cloneAppState(this.snapshot);
  }

  async save(state: AppState): Promise<void> {
    this.snapshot = cloneAppState(state);
  }
}
