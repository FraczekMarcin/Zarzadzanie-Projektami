import type { Company, Project, TrashEntry, User } from '../types';
import { canAccessProject } from './access';
import type { PermissionCheckContext } from './permissions';
import { getProjectDisplayName, matchesProjectSearch } from './projectMeta';

export const MAX_HEADER_PROJECT_SEARCH_RESULTS = 8;

export interface HeaderProjectSearchResultItem {
  project: Project;
  code: string;
  displayName: string;
  fullName: string;
  isArchived: boolean;
  company?: Company;
  companyLetter?: string;
  companyColor?: string;
}

export interface HeaderProjectSearchOptions {
  companies?: readonly Company[];
  trashedProjectIds?: Iterable<string>;
  trash?: readonly TrashEntry[];
  limit?: number;
  permissionContext?: PermissionCheckContext;
}

type SearchableProject = Project & {
  isDeleted?: boolean;
  deletedAt?: string;
  inTrash?: boolean;
};

type SearchUserLike = Pick<
  User,
  'id' | 'role' | 'groupIds' | 'companyIds' | 'permissionGrants' | 'permissionDenials' | 'effectivePermissions'
>;

export function selectHeaderProjectSearchResults(
  projects: readonly Project[] | null | undefined,
  query: string,
  currentUser: SearchUserLike | null | undefined,
  options?: HeaderProjectSearchOptions
): HeaderProjectSearchResultItem[] {
  if (!currentUser || !Array.isArray(projects) || projects.length === 0) {
    return [];
  }

  const rawLimit = options?.limit ?? MAX_HEADER_PROJECT_SEARCH_RESULTS;
  const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : MAX_HEADER_PROJECT_SEARCH_RESULTS;
  if (limit === 0) {
    return [];
  }

  const trashedIds = new Set<string>();
  if (options?.trashedProjectIds) {
    for (const id of options.trashedProjectIds) {
      if (typeof id === 'string' && id) {
        trashedIds.add(id);
      }
    }
  }
  if (Array.isArray(options?.trash)) {
    for (const entry of options.trash) {
      if (!entry || entry.type !== 'project') continue;
      if (typeof entry.projectId === 'string' && entry.projectId) {
        trashedIds.add(entry.projectId);
      }
      const payloadProjectId =
        entry.payload && 'project' in entry.payload ? entry.payload.project?.id : undefined;
      if (typeof payloadProjectId === 'string' && payloadProjectId) {
        trashedIds.add(payloadProjectId);
      }
    }
  }

  const companyById = new Map<string, Company>();
  if (Array.isArray(options?.companies)) {
    for (const company of options.companies) {
      if (company && typeof company.id === 'string' && company.id) {
        companyById.set(company.id, company);
      }
    }
  }

  const results: HeaderProjectSearchResultItem[] = [];
  for (const project of projects) {
    if (!project || typeof project.id !== 'string' || !project.id) continue;

    const candidate = project as SearchableProject;
    if (
      trashedIds.has(project.id) ||
      Boolean(candidate.isDeleted) ||
      Boolean(candidate.deletedAt) ||
      Boolean(candidate.inTrash)
    ) {
      continue;
    }

    if (!canAccessProject(currentUser, project, options?.permissionContext)) {
      continue;
    }

    if (!matchesProjectSearch(project, query)) {
      continue;
    }

    const company = project.companyId ? companyById.get(project.companyId) : undefined;
    results.push({
      project,
      code: project.key || '',
      displayName: getProjectDisplayName(project),
      fullName: project.name || '',
      isArchived: Boolean(project.isArchived),
      company,
      companyLetter: company?.letter,
      companyColor: company?.color,
    });

    if (results.length >= limit) {
      break;
    }
  }

  return results;
}

export interface SlashShortcutTargetLike {
  tagName?: string | null;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

export interface SlashShortcutKeyEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  target?: SlashShortcutTargetLike | EventTarget | null;
}

export function shouldFocusSearchOnSlashKey(
  event: SlashShortcutKeyEventLike,
  options?: { openDialogCount?: number }
): boolean {
  if (!event || event.key !== '/') return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if ((options?.openDialogCount ?? 0) > 0) return false;

  const target = event.target as SlashShortcutTargetLike | null | undefined;
  if (!target) return true;

  const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return false;
  }

  if (target.isContentEditable) {
    return false;
  }

  if (typeof target.closest === 'function') {
    if (target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]')) {
      return false;
    }
  }

  return true;
}
