import React, { useState, useEffect, useMemo, useRef, Suspense, lazy } from 'react';
import { ViewShell } from './ViewShell';
import {
  Client,
  Contractor,
  Project,
  ProjectDeliverable,
  Task,
  User,
  Priority,
  ProjectTemplate,
  ProjectTemplateSummary,
  Company,
  ProjectNumberingSettings,
} from '../types';
import { downloadIcsFile } from '../utils/calendar';
import { getNextProjectCode, isProjectCodeAvailable, isValidProjectCodeFormat } from '../utils/projectCode';
import { fetchTemplatesList, fetchTemplateById } from '../utils/projectTemplates';
import {
  buildTreeOrderedTasks,
  type OrderedTemplateTaskNode,
} from '../utils/templateEditor';
import {
  addDaysUtc,
  computeTemplateSelectionSummary,
  filterBlueprintsWithParentCascade,
  isValidIsoDateString,
} from '../utils/templateInstantiation';
import { ProjectDetailModal } from './ProjectDetailModal';
import { ProjectNameLabel } from './ProjectNameLabel';
import { ClientCombobox } from './ClientCombobox';
import { FIELD_LIMITS, canEditFinance, canViewFinance } from '../utils/access';
import { can, canUserUseCompanyPermission } from '../utils/permissions';
import { calcGrossFromNet, formatMoney } from '../utils/money';
import { getTodayIso } from '../utils/today';
import { getTodayIsoInTimezone } from '../utils/deadlines';
import {
  copyTemplateDeliverablesToProject,
  DELIVERABLE_LIMITS,
  getDefaultProjectPriorityId,
  getDefaultProjectStatusId,
  getDeliverablesSummary,
  getOrderedProjectPriorities,
  getOrderedProjectStatuses,
  getOrderedProjectSubtypes,
  getOrderedProjectTypes,
  getProjectDisplayName,
  hasDistinctShortName,
  isProjectStatusClosed,
  matchesProjectSearch,
  resolveProjectPriority,
  resolveProjectStatus,
  resolveProjectSubtype,
  resolveProjectType,
  SHORT_NAME_MAX,
  validateProjectDeliverables,
} from '../utils/projectMeta';
import { useAppTimezone, useVariables } from '../hooks/useVariables';
import type { FinancePatchSaveResult } from '../hooks/useServerSync';
import { useFormSubmit, type FormSubmitResult } from '../hooks/useFormSubmit';
import { FormError } from './FormError';
import { useFocusTrap } from '../utils/useFocusTrap';
import { useDismissOnOutsideClick } from '../hooks/useDismissOnOutsideClick';
import { DiscardChangesModal } from './DiscardChangesModal';
import { ProjectTile } from './projects/ProjectTile';
import { ProjectRow } from './projects/ProjectRow';
import {
  loadProjectsViewPref,
  saveProjectsViewPref,
  sortProjectsList,
  ProjectsViewMode,
  ProjectListSortKey,
  ProjectListSortDirection,
} from './projects/projectsViewUtils';

const AdminTemplateManagerModal = lazy(() =>
  import('./AdminTemplateManagerModal').then((m) => ({ default: m.AdminTemplateManagerModal }))
);
const ProjectFinancialsModal = lazy(() =>
  import('./ProjectFinancialsModal').then((m) => ({ default: m.ProjectFinancialsModal }))
);
import {
  FolderPlus,
  AlertTriangle,
  Layers,
  X,
  Check,
  Building2,
  Trash2,
  DollarSign,
  Folder,
  Archive,
  Filter,
  LayoutGrid,
  List,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  Search,
  Download,
  Plus,
  PackageCheck,
} from 'lucide-react';

const getTodayIsoDate = (): string => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

const calculateDueDate = (start: string, days: number): string => {
  try {
    const d = new Date(start + 'T00:00:00');
    d.setDate(d.getDate() + Math.max(1, days) - 1);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  } catch {
    return start;
  }
};

const calculateDays = (start: string, end: string): number => {
  try {
    const d1 = new Date(start + 'T00:00:00').getTime();
    const d2 = new Date(end + 'T00:00:00').getTime();
    const diff = Math.round((d2 - d1) / (1000 * 60 * 60 * 24)) + 1;
    return Math.max(1, diff);
  } catch {
    return 1;
  }
};

function escapeCsvCell(value: unknown): string {
  const str = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (safe.includes(';') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function createClientDeliverableId(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return `del-${globalThis.crypto.randomUUID()}`;
  }
  return `del-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

interface ProjectsOverviewProps {
  projects: Project[];
  companies?: Company[];
  clients?: Client[];
  onClientCreated?: (client: Client) => void;
  contractors?: Contractor[];
  onContractorCreated?: (contractor: Contractor) => void;
  projectNumbering?: ProjectNumberingSettings;
  tasks: Task[];
  users: User[];
  currentUser: User;
  onSelectProject: (projectId: string) => void;
  onAddProject: (
    newProject: Omit<Project, 'id' | 'key'> & {
      key?: string;
      templateId?: string;
      templateTaskKeys?: string[];
    },
    selectedTemplate?: ProjectTemplate
  ) => Promise<FormSubmitResult<{ project: Project; tasks?: Task[] }> | void> | void;
  onUpdateProject?: (
    updatedProject: Project
  ) => Promise<FormSubmitResult<Project> | void> | void;
  onUpdateProjectDeliverables?: (
    projectId: string,
    deliverables: ProjectDeliverable[],
    expectedRevision?: number
  ) => Promise<FormSubmitResult<Project> | void> | void;
  onUpdateProjectFinance?: (projectId: string, patch: Partial<Project>, expectedRevision?: number) => Promise<FinancePatchSaveResult>;
  onApplyFreshProject?: (freshProject: Project) => void;
  onDeleteProject?: (projectId: string) => void;
  onDeleteAllDemoData?: () => void;
  trashRetentionDays?: number;
  pendingDetailProjectId?: string | null;
  onConsumePendingDetailProject?: () => void;
}

export const ProjectsOverview: React.FC<ProjectsOverviewProps> = ({
  projects,
  companies = [],
  clients = [],
  onClientCreated,
  contractors = [],
  onContractorCreated,
  projectNumbering = { scope: 'year' },
  tasks,
  users,
  currentUser,
  onSelectProject,
  onAddProject,
  onUpdateProject,
  onUpdateProjectDeliverables,
  onUpdateProjectFinance,
  onApplyFreshProject,
  onDeleteProject,
  onDeleteAllDemoData,
  trashRetentionDays = 30,
  pendingDetailProjectId = null,
  onConsumePendingDetailProject,
}) => {
  const {
    vatRates: availableVatRates,
    projectStatuses,
    projectPriorities,
    projectTypes,
  } = useVariables();
  const appTimezone = useAppTimezone();
  const orderedStatuses = useMemo(
    () => getOrderedProjectStatuses(projectStatuses),
    [projectStatuses]
  );
  const orderedPriorities = useMemo(
    () => getOrderedProjectPriorities(projectPriorities),
    [projectPriorities]
  );
  const orderedProjectTypes = useMemo(
    () => getOrderedProjectTypes(projectTypes),
    [projectTypes]
  );
  const activeProjectTypes = useMemo(
    () => getOrderedProjectTypes(projectTypes, { activeOnly: true }),
    [projectTypes]
  );
  const defaultStatusId = useMemo(
    () => getDefaultProjectStatusId(projectStatuses),
    [projectStatuses]
  );
  const defaultPriorityId = useMemo(
    () => getDefaultProjectPriorityId(projectPriorities),
    [projectPriorities]
  );
  const defaultNonExemptVatRate = useMemo(() => {
    const defNonExempt = availableVatRates.find(
      (v) => v.isDefault && !v.isExempt && (v.value ?? v.rate) > 0
    );
    if (defNonExempt) return defNonExempt.value ?? defNonExempt.rate;
    const rate23 = availableVatRates.find((v) => !v.isExempt && (v.value ?? v.rate) === 23);
    if (rate23) return rate23.value ?? rate23.rate;
    const anyNonExempt = availableVatRates.find((v) => !v.isExempt);
    return anyNonExempt ? (anyNonExempt.value ?? anyNonExempt.rate) : 23;
  }, [availableVatRates]);

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingProject, setEditingProject] = useState<Project | null>(null);
  const [isTemplateManagerOpen, setIsTemplateManagerOpen] = useState(false);
  const [availableTemplates, setAvailableTemplates] = useState<ProjectTemplateSummary[]>([]);
  const templateDetailsRef = useRef<Record<string, ProjectTemplate>>({});
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('none');
  const latestTemplateIdRef = useRef<string>('none');
  const [selectedTemplateDetail, setSelectedTemplateDetail] = useState<ProjectTemplate | null>(null);
  const [selectedTemplateTaskKeys, setSelectedTemplateTaskKeys] = useState<Set<string>>(() => new Set());
  const [isLoadingTemplateDetail, setIsLoadingTemplateDetail] = useState(false);
  const {
    isSubmitting: isSubmittingForm,
    submitError,
    alertRef: formErrorAlertRef,
    submit: submitProjectForm,
    clearError: clearSubmitError,
    setValidationError: setFormValidationError,
    getFieldA11yProps,
  } = useFormSubmit();

  // Financials modal state
  const [financialsProject, setFinancialsProject] = useState<Project | null>(null);

  // Delete project confirmation state
  const [projectToDelete, setProjectToDelete] = useState<Project | null>(null);

  // Tab filter: Active vs Archived projects
  const [activeTab, setActiveTab] = useState<'active' | 'archived'>('active');
  const [projectStatusFilter, setProjectStatusFilter] = useState<'all' | 'critical' | 'blocked' | 'in_progress' | 'completed'>('all');
  const [exactStatusFilter, setExactStatusFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [subtypeFilter, setSubtypeFilter] = useState<string>('all');
  const [clientFilter, setClientFilter] = useState<string>('');

  // View mode (Kafelki vs Lista) & sorting
  const [viewMode, setViewMode] = useState<ProjectsViewMode>(() => loadProjectsViewPref());
  const [sortKey, setSortKey] = useState<ProjectListSortKey | null>(null);
  const [sortDir, setSortDir] = useState<ProjectListSortDirection>('asc');

  // Read-only project details viewer
  const [viewingProject, setViewingProject] = useState<Project | null>(null);

  useEffect(() => {
    if (!pendingDetailProjectId) return;
    const matched = projects.find((p) => p.id === pendingDetailProjectId);
    if (matched) {
      setActiveTab(matched.isArchived ? 'archived' : 'active');
      setViewingProject(matched);
    }
    onConsumePendingDetailProject?.();
  }, [pendingDetailProjectId, projects, onConsumePendingDetailProject]);

  // Admin archive confirmation modal & restore error state
  const [projectToArchive, setProjectToArchive] = useState<{
    project: Project;
    incompleteCount: number;
  } | null>(null);
  const archiveSubmit = useFormSubmit<Project>();
  const restoreSubmit = useFormSubmit<Project>();

  // Form fields
  const [projectCode, setProjectCode] = useState('');
  const [companyId, setCompanyId] = useState<string>('');
  const [useAutoCode, setUseAutoCode] = useState<boolean>(true);
  const [name, setName] = useState('');
  const [shortName, setShortName] = useState('');
  const [typeId, setTypeId] = useState('');
  const [subtypeId, setSubtypeId] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState<Project['priority']>(() => getDefaultProjectPriorityId());
  const [status, setStatus] = useState<Project['status']>(() => getDefaultProjectStatusId());
  const [startDate, setStartDate] = useState(getTodayIsoDate);
  const [durationDays, setDurationDays] = useState<number>(60);
  const [dueDate, setDueDate] = useState(() => calculateDueDate(getTodayIsoDate(), 60));
  const [budget, setBudget] = useState('');
  const [projectValueStr, setProjectValueStr] = useState<string>('');
  const [projectVatRate, setProjectVatRate] = useState<number>(23);
  const [ownerId, setOwnerId] = useState<string>('');
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>(['usr-1', 'usr-2']);
  const [deliverables, setDeliverables] = useState<ProjectDeliverable[]>([]);
  const [deliverablesEditedManually, setDeliverablesEditedManually] = useState(false);
  const [newDelName, setNewDelName] = useState('');
  const [newDelCopies, setNewDelCopies] = useState<number>(DELIVERABLE_LIMITS.defaultCopies);
  const [newDelUnit, setNewDelUnit] = useState<string>(DELIVERABLE_LIMITS.defaultUnit);
  const [newDelNotes, setNewDelNotes] = useState('');
  const [delDraftError, setDelDraftError] = useState<string | null>(null);

  // Client info fields
  const [clientId, setClientId] = useState('');
  const [clientName, setClientName] = useState('');
  const [clientContactPerson, setClientContactPerson] = useState('');
  const [clientPhone, setClientPhone] = useState('');
  const [clientEmail, setClientEmail] = useState('');
  const [clientNip, setClientNip] = useState('');
  const [diskPath, setDiskPath] = useState('');
  const [copiedProjectId, setCopiedProjectId] = useState<string | null>(null);

  const archiveModalRef = useRef<HTMLDivElement>(null);
  const deleteModalRef = useRef<HTMLDivElement>(null);
  const formModalRef = useRef<HTMLDivElement>(null);
  const formCancelRef = useRef<HTMLButtonElement>(null);
  const [formBaselineSnapshot, setFormBaselineSnapshot] = useState<string>('');

  const buildProjectFormSnapshot = (vals: {
    selectedTemplateId: string;
    companyId: string;
    projectCode: string;
    name: string;
    shortName: string;
    typeId: string;
    subtypeId: string;
    description: string;
    priority: Project['priority'];
    status: string;
    startDate: string;
    durationDays: number;
    dueDate: string;
    budget: string;
    projectValueStr: string;
    projectVatRate: number;
    ownerId: string;
    selectedMemberIds: string[];
    deliverables: ProjectDeliverable[];
    clientId: string;
    clientName: string;
    clientContactPerson: string;
    clientPhone: string;
    clientEmail: string;
    clientNip: string;
    diskPath: string;
  }) => JSON.stringify(vals);

  const currentFormSnapshot = buildProjectFormSnapshot({
    selectedTemplateId,
    companyId,
    projectCode,
    name,
    shortName,
    typeId,
    subtypeId,
    description,
    priority,
    status,
    startDate,
    durationDays,
    dueDate,
    budget,
    projectValueStr,
    projectVatRate,
    ownerId,
    selectedMemberIds,
    deliverables,
    clientId,
    clientName,
    clientContactPerson,
    clientPhone,
    clientEmail,
    clientNip,
    diskPath,
  });

  const isProjectFormDirty =
    isModalOpen && formBaselineSnapshot !== '' && currentFormSnapshot !== formBaselineSnapshot;

  const { backdropProps: archiveBackdropProps } = useDismissOnOutsideClick({
    isOpen: Boolean(projectToArchive),
    mode: 'form',
    panelRef: archiveModalRef,
    disabled: archiveSubmit.isSubmitting,
    onDismiss: () => setProjectToArchive(null),
  });

  const { backdropProps: deleteBackdropProps } = useDismissOnOutsideClick({
    isOpen: Boolean(projectToDelete),
    mode: 'form',
    panelRef: deleteModalRef,
    onDismiss: () => setProjectToDelete(null),
  });

  const {
    backdropProps: formBackdropProps,
    flashClassName: formFlashClassName,
    requestClose: requestCloseProjectForm,
    isDiscardModalOpen: isProjectDiscardOpen,
    confirmDiscard: confirmProjectDiscard,
    cancelDiscard: cancelProjectDiscard,
  } = useDismissOnOutsideClick({
    isOpen: isModalOpen,
    mode: 'form',
    panelRef: formModalRef,
    onDismiss: () => setIsModalOpen(false),
    isDirty: isProjectFormDirty,
    disabled: isSubmittingForm,
    cancelButtonRef: formCancelRef,
  });

  useFocusTrap({
    isOpen: Boolean(projectToArchive),
    containerRef: archiveModalRef,
    disableEscape: archiveSubmit.isSubmitting,
    onClose: () => setProjectToArchive(null),
  });

  useFocusTrap({
    isOpen: Boolean(projectToDelete),
    containerRef: deleteModalRef,
    onClose: () => setProjectToDelete(null),
  });

  useFocusTrap({
    isOpen: isModalOpen,
    containerRef: formModalRef,
    onClose: requestCloseProjectForm,
  });

  const canCreateProject =
    can(currentUser, 'projects.create') ||
    canUserUseCompanyPermission(currentUser, 'projects.create');

  useEffect(() => {
    if (!isModalOpen && !isTemplateManagerOpen) return;
    if (
      currentUser.role === 'viewer' &&
      !canCreateProject &&
      !can(currentUser, 'projects.edit')
    ) {
      return;
    }
    let cancelled = false;
    fetchTemplatesList()
      .then((list) => {
        if (!cancelled) {
          setAvailableTemplates(list);
        }
      })
      .catch(() => {
        // zachowaj ostatnią znaną listę lub pustą w przypadku błędu
      });
    return () => {
      cancelled = true;
    };
  }, [isModalOpen, isTemplateManagerOpen, currentUser, canCreateProject]);

  const activeCompanies = useMemo(
    () => companies.filter((c) => c.isActive).sort((a, b) => a.letter.localeCompare(b.letter)),
    [companies]
  );

  const isAdminOrPm =
    can(currentUser, 'projects.edit') ||
    canUserUseCompanyPermission(currentUser, 'projects.edit');
  const canEditSelectedProjectCompany = editingProject
    ? can(currentUser, 'projects.edit', editingProject)
    : canCreateProject;

  const autoPreviewInfo = useMemo(() => {
    if (editingProject || activeCompanies.length === 0) {
      return { code: '', error: null as string | null };
    }
    if (!companyId) {
      return { code: '', error: null as string | null };
    }
    try {
      const preview = getNextProjectCode(
        projects,
        [],
        companies,
        companyId,
        new Date().getFullYear(),
        projectNumbering.scope
      );
      return { code: preview, error: null as string | null };
    } catch (err: any) {
      return { code: '', error: err?.message || 'Błąd generowania numeru' };
    }
  }, [editingProject, activeCompanies.length, companyId, projects, companies, projectNumbering.scope]);

  // Check code availability
  const isAutoModeActive = !editingProject && activeCompanies.length > 0 && useAutoCode;
  const requiresCompanySelection = !editingProject && activeCompanies.length > 0;
  const isCodeAvailable = isAutoModeActive
    ? !autoPreviewInfo.error
    : isProjectCodeAvailable(projectCode, projects, editingProject?.id);
  const isCodeFormatValid = isAutoModeActive
    ? !autoPreviewInfo.error
    : isValidProjectCodeFormat(projectCode);
  const isFormValid =
    name.trim().length > 0 &&
    (!requiresCompanySelection || Boolean(companyId)) &&
    isCodeAvailable &&
    isCodeFormatValid;

  const handleStartDateChange = (newStart: string) => {
    setStartDate(newStart);
    setDueDate(calculateDueDate(newStart, durationDays));
  };

  const handleDurationDaysChange = (days: number) => {
    const val = Math.max(1, days);
    setDurationDays(val);
    setDueDate(calculateDueDate(startDate, val));
  };

  const handleDueDateChange = (newEnd: string) => {
    setDueDate(newEnd);
    setDurationDays(calculateDays(startDate, newEnd));
  };

  const getInitialVatForCompany = (cid: string): number => {
    const comp = cid ? companies.find((c) => c.id === cid) : undefined;
    if (comp?.vatPayer === false) return 0;
    return defaultNonExemptVatRate;
  };

  const openCreateModal = (preselectedTemplate?: ProjectTemplate) => {
    clearSubmitError();
    setEditingProject(null);
    const defaultCompany =
      projectNumbering.defaultCompanyId &&
      activeCompanies.some((c) => c.id === projectNumbering.defaultCompanyId)
        ? projectNumbering.defaultCompanyId
        : '';
    setCompanyId(defaultCompany);
    if (activeCompanies.length > 0) {
      setUseAutoCode(true);
      if (defaultCompany) {
        try {
          setProjectCode(
            getNextProjectCode(
              projects,
              [],
              companies,
              defaultCompany,
              new Date().getFullYear(),
              projectNumbering.scope
            )
          );
        } catch {
          setProjectCode('');
        }
      } else {
        setProjectCode('');
      }
    } else {
      setUseAutoCode(false);
      setProjectCode(getNextProjectCode(projects));
    }
    const today = getTodayIsoDate();
    let initTemplate = 'none';
    let initName = '';
    const initShortName = '';
    let initTypeId = '';
    const initSubtypeId = '';
    let initDesc = '';
    let initPriority: Project['priority'] = defaultPriorityId;
    const initStatus = defaultStatusId;
    let initDur = 60;
    let initDue = calculateDueDate(today, 60);
    let initBudget = '';
    let initDeliverables: ProjectDeliverable[] = [];
    const initValStr = '';
    const initVat = getInitialVatForCompany(defaultCompany);

    if (preselectedTemplate) {
      templateDetailsRef.current[preselectedTemplate.id] = preselectedTemplate;
      initTemplate = preselectedTemplate.id;
      initName = preselectedTemplate.name;
      initTypeId = preselectedTemplate.typeId || '';
      initDesc = preselectedTemplate.description;
      initPriority = preselectedTemplate.defaultPriority || defaultPriorityId;
      initDur = preselectedTemplate.defaultDurationDays;
      initDue = calculateDueDate(today, preselectedTemplate.defaultDurationDays);
      initBudget = preselectedTemplate.defaultBudget || '';
      initDeliverables = copyTemplateDeliverablesToProject(preselectedTemplate.deliverables);
    }

    let initCode = '';
    if (activeCompanies.length > 0) {
      if (defaultCompany) {
        try {
          initCode = getNextProjectCode(
            projects,
            [],
            companies,
            defaultCompany,
            new Date().getFullYear(),
            projectNumbering.scope
          );
        } catch {
          initCode = '';
        }
      }
    } else {
      initCode = getNextProjectCode(projects);
    }

    setSelectedTemplateId(initTemplate);
    latestTemplateIdRef.current = initTemplate;
    if (preselectedTemplate) {
      setSelectedTemplateDetail(preselectedTemplate);
      setSelectedTemplateTaskKeys(new Set(preselectedTemplate.tasks.map((t) => t.key)));
    } else {
      setSelectedTemplateDetail(null);
      setSelectedTemplateTaskKeys(new Set());
    }
    setIsLoadingTemplateDetail(false);
    setName(initName);
    setShortName(initShortName);
    setTypeId(initTypeId);
    setSubtypeId(initSubtypeId);
    setDescription(initDesc);
    setPriority(initPriority);
    setStatus(initStatus);
    setStartDate(today);
    setDurationDays(initDur);
    setDueDate(initDue);
    setBudget(initBudget);
    setProjectValueStr(initValStr);
    setProjectVatRate(initVat);
    setDeliverables(initDeliverables);
    setDeliverablesEditedManually(false);
    setNewDelName('');
    setNewDelCopies(DELIVERABLE_LIMITS.defaultCopies);
    setNewDelUnit(DELIVERABLE_LIMITS.defaultUnit);
    setNewDelNotes('');
    setDelDraftError(null);
    setClientId('');
    setClientName('');
    setClientContactPerson('');
    setClientPhone('');
    setClientEmail('');
    setClientNip('');
    setDiskPath('');
    setOwnerId('');
    setSelectedMemberIds(['usr-1', 'usr-2']);
    setFormBaselineSnapshot(
      buildProjectFormSnapshot({
        selectedTemplateId: initTemplate,
        companyId: defaultCompany,
        projectCode: initCode,
        name: initName,
        shortName: initShortName,
        typeId: initTypeId,
        subtypeId: initSubtypeId,
        description: initDesc,
        priority: initPriority,
        status: initStatus,
        startDate: today,
        durationDays: initDur,
        dueDate: initDue,
        budget: initBudget,
        projectValueStr: initValStr,
        projectVatRate: initVat,
        ownerId: '',
        selectedMemberIds: ['usr-1', 'usr-2'],
        deliverables: initDeliverables,
        clientId: '',
        clientName: '',
        clientContactPerson: '',
        clientPhone: '',
        clientEmail: '',
        clientNip: '',
        diskPath: '',
      })
    );
    setIsModalOpen(true);
  };

  const applyLoadedTemplateDetail = (full: ProjectTemplate) => {
    templateDetailsRef.current[full.id] = full;
    setSelectedTemplateDetail(full);
    setSelectedTemplateTaskKeys(new Set(full.tasks.map((t) => t.key)));
    if (!editingProject) {
      setTypeId(full.typeId || '');
      setSubtypeId('');
      if (!deliverablesEditedManually) {
        setDeliverables(copyTemplateDeliverablesToProject(full.deliverables));
      }
    }
  };

  const handleTemplateChange = (templateId: string) => {
    setSelectedTemplateId(templateId);
    latestTemplateIdRef.current = templateId;
    if (templateId === 'none') {
      setSelectedTemplateDetail(null);
      setSelectedTemplateTaskKeys(new Set());
      setIsLoadingTemplateDetail(false);
      if (!deliverablesEditedManually) {
        setDeliverables([]);
      }
      return;
    }
    const tpl = availableTemplates.find((t) => t.id === templateId);
    if (tpl) {
      setName(tpl.name);
      setTypeId(tpl.typeId || '');
      setSubtypeId('');
      setDescription(tpl.description);
      setPriority(tpl.defaultPriority);
      setDurationDays(tpl.defaultDurationDays);
      setDueDate(calculateDueDate(startDate, tpl.defaultDurationDays));
      if (tpl.defaultBudget) setBudget(tpl.defaultBudget);
    }
    const cached = templateDetailsRef.current[templateId];
    if (cached) {
      applyLoadedTemplateDetail(cached);
      setIsLoadingTemplateDetail(false);
      return;
    }
    setSelectedTemplateDetail(null);
    setSelectedTemplateTaskKeys(new Set());
    if (currentUser.role !== 'viewer' || canCreateProject) {
      setIsLoadingTemplateDetail(true);
      fetchTemplateById(templateId)
        .then((full) => {
          templateDetailsRef.current[full.id] = full;
          if (latestTemplateIdRef.current === templateId) {
            applyLoadedTemplateDetail(full);
          }
        })
        .catch(() => {
          // zostanie ponowione podczas zapisu projektu
        })
        .finally(() => {
          if (latestTemplateIdRef.current === templateId) {
            setIsLoadingTemplateDetail(false);
          }
        });
    }
  };

  const orderedTemplateNodes = useMemo(
    () => (selectedTemplateDetail ? buildTreeOrderedTasks(selectedTemplateDetail.tasks) : []),
    [selectedTemplateDetail]
  );

  const templateSelectionSummary = useMemo(
    () =>
      selectedTemplateDetail
        ? computeTemplateSelectionSummary(
            selectedTemplateDetail.tasks,
            startDate,
            selectedTemplateTaskKeys
          )
        : null,
    [selectedTemplateDetail, startDate, selectedTemplateTaskKeys]
  );

  const toggleTemplateTaskKey = (node: OrderedTemplateTaskNode, checked: boolean) => {
    setSelectedTemplateTaskKeys((prev) => {
      const next = new Set(prev);
      if (!checked) {
        next.delete(node.task.key);
        for (const dKey of node.descendantKeys) {
          next.delete(dKey);
        }
      } else {
        next.add(node.task.key);
        if (selectedTemplateDetail) {
          const byKey = new Map(selectedTemplateDetail.tasks.map((t) => [t.key, t]));
          const visited = new Set<string>([node.task.key]);
          let currParent = node.task.parentKey;
          while (currParent && !visited.has(currParent)) {
            visited.add(currParent);
            next.add(currParent);
            currParent = byKey.get(currParent)?.parentKey;
          }
        }
      }
      return next;
    });
  };

  const openEditModal = (project: Project) => {
    clearSubmitError();
    setEditingProject(project);
    const initCompany = project.companyId || '';
    const initCompObj = initCompany ? companies.find((c) => c.id === initCompany) : undefined;
    const initDur = project.durationDays || 30;
    const initBudget = project.budget || '';
    const initValStr =
      project.projectValue !== undefined && project.projectValue !== null
        ? String(project.projectValue)
        : '';
    const initVat =
      initCompObj?.vatPayer === false
        ? 0
        : project.projectVatRate !== undefined
        ? project.projectVatRate
        : defaultNonExemptVatRate;
    const initOwner = project.ownerId || '';
    const initMembers = project.memberIds || [];
    const initShortName = project.shortName || '';
    const initTypeId = project.typeId || '';
    const initSubtypeId = project.subtypeId || '';
    const initDeliverables = Array.isArray(project.deliverables)
      ? project.deliverables.map((d) => ({ ...d }))
      : [];
    const initClientId = project.clientId || '';
    const initClientName = project.clientName || '';
    const initClientContact = project.clientContactPerson || '';
    const initClientPhone = project.clientPhone || '';
    const initClientEmail = project.clientEmail || '';
    const initClientNip = project.clientNip || '';
    const initDiskPath = project.diskPath || '';

    setCompanyId(initCompany);
    setUseAutoCode(false);
    setProjectCode(project.key);
    setName(project.name);
    setShortName(initShortName);
    setTypeId(initTypeId);
    setSubtypeId(initSubtypeId);
    setDescription(project.description);
    setPriority(project.priority);
    setStatus(project.status);
    setStartDate(project.startDate);
    setDurationDays(initDur);
    setDueDate(project.dueDate);
    setBudget(initBudget);
    setProjectValueStr(initValStr);
    setProjectVatRate(initVat);
    setOwnerId(initOwner);
    setSelectedMemberIds(initMembers);
    setDeliverables(initDeliverables);
    setDeliverablesEditedManually(false);
    setNewDelName('');
    setNewDelCopies(DELIVERABLE_LIMITS.defaultCopies);
    setNewDelUnit(DELIVERABLE_LIMITS.defaultUnit);
    setNewDelNotes('');
    setDelDraftError(null);
    setClientId(initClientId);
    setClientName(initClientName);
    setClientContactPerson(initClientContact);
    setClientPhone(initClientPhone);
    setClientEmail(initClientEmail);
    setClientNip(initClientNip);
    setDiskPath(initDiskPath);
    setFormBaselineSnapshot(
      buildProjectFormSnapshot({
        selectedTemplateId,
        companyId: initCompany,
        projectCode: project.key,
        name: project.name,
        shortName: initShortName,
        typeId: initTypeId,
        subtypeId: initSubtypeId,
        description: project.description,
        priority: project.priority,
        status: project.status,
        startDate: project.startDate,
        durationDays: initDur,
        dueDate: project.dueDate,
        budget: initBudget,
        projectValueStr: initValStr,
        projectVatRate: initVat,
        ownerId: initOwner,
        selectedMemberIds: initMembers,
        deliverables: initDeliverables,
        clientId: initClientId,
        clientName: initClientName,
        clientContactPerson: initClientContact,
        clientPhone: initClientPhone,
        clientEmail: initClientEmail,
        clientNip: initClientNip,
        diskPath: initDiskPath,
      })
    );
    setIsModalOpen(true);
  };

  const selectedCompanyObj = companyId
    ? companies.find((c) => c.id === companyId)
    : undefined;
  const isSelectedCompanyVatExempt = selectedCompanyObj?.vatPayer === false;
  const effectiveVatRate = isSelectedCompanyVatExempt ? 0 : projectVatRate;

  const trimmedValueInput = projectValueStr.trim();
  const parsedProjectValue =
    trimmedValueInput === '' ? null : Number(trimmedValueInput.replace(',', '.'));
  const hasValidProjectValue =
    parsedProjectValue !== null &&
    Number.isFinite(parsedProjectValue) &&
    parsedProjectValue >= 0;

  const handleAddFormDeliverable = () => {
    const trimmedName = newDelName.trim();
    if (!trimmedName) {
      setDelDraftError('Podaj nazwę elementu do odbioru.');
      return;
    }
    if (trimmedName.length > DELIVERABLE_LIMITS.nameMax) {
      setDelDraftError(`Nazwa elementu nie może przekraczać ${DELIVERABLE_LIMITS.nameMax} znaków.`);
      return;
    }
    if (deliverables.length >= DELIVERABLE_LIMITS.maxItems) {
      setDelDraftError(`Maksymalnie ${DELIVERABLE_LIMITS.maxItems} elementów do odbioru.`);
      return;
    }
    const copiesInt = Number(newDelCopies);
    if (
      !Number.isInteger(copiesInt) ||
      copiesInt < DELIVERABLE_LIMITS.copiesMin ||
      copiesInt > DELIVERABLE_LIMITS.copiesMax
    ) {
      setDelDraftError(
        `Liczba egzemplarzy musi być liczbą całkowitą z zakresu ${DELIVERABLE_LIMITS.copiesMin}–${DELIVERABLE_LIMITS.copiesMax}.`
      );
      return;
    }
    const unitTrimmed = newDelUnit.trim() || DELIVERABLE_LIMITS.defaultUnit;
    if (unitTrimmed.length > DELIVERABLE_LIMITS.unitMax) {
      setDelDraftError(`Jednostka nie może przekraczać ${DELIVERABLE_LIMITS.unitMax} znaków.`);
      return;
    }
    const notesTrimmed = newDelNotes.trim();
    if (notesTrimmed.length > DELIVERABLE_LIMITS.notesMax) {
      setDelDraftError(`Notatka nie może przekraczać ${DELIVERABLE_LIMITS.notesMax} znaków.`);
      return;
    }
    setDelDraftError(null);
    setDeliverablesEditedManually(true);
    setDeliverables((prev) => [
      ...prev,
      {
        id: createClientDeliverableId(),
        name: trimmedName,
        copies: copiesInt,
        unit: unitTrimmed,
        isDone: false,
        ...(notesTrimmed ? { notes: notesTrimmed } : {}),
      },
    ]);
    setNewDelName('');
    setNewDelCopies(DELIVERABLE_LIMITS.defaultCopies);
    setNewDelUnit(DELIVERABLE_LIMITS.defaultUnit);
    setNewDelNotes('');
  };

  const handleMoveFormDeliverable = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= deliverables.length) return;
    setDeliverablesEditedManually(true);
    setDeliverables((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmittingForm) return;
    if (!name.trim()) {
      setFormValidationError('Nazwa pełna projektu jest wymagana.', 'name');
      return;
    }
    if (shortName.trim().length > SHORT_NAME_MAX) {
      setFormValidationError(
        `Nazwa skrócona projektu nie może przekraczać ${SHORT_NAME_MAX} znaków.`,
        'shortName'
      );
      return;
    }
    if (requiresCompanySelection && !companyId) {
      setFormValidationError('Wybierz firmę prowadzącą projekt.', 'companyId');
      return;
    }
    if (!isCodeFormatValid || !isCodeAvailable) {
      setFormValidationError('Podaj poprawny i dostępny kod projektu.', 'key');
      return;
    }
    if (trimmedValueInput !== '' && !hasValidProjectValue) {
      setFormValidationError('Kwota netto projektu musi być liczbą nieujemną.', 'projectValue');
      return;
    }
    const delCheck = validateProjectDeliverables(deliverables, {
      existingDeliverables: editingProject?.deliverables,
      actorName: currentUser.name,
    });
    if (!delCheck.ok) {
      setFormValidationError(delCheck.error, 'deliverables');
      return;
    }

    const result = await submitProjectForm(
      async () => {
        const valNet = hasValidProjectValue && parsedProjectValue !== null ? parsedProjectValue : undefined;
        const valGross =
          valNet !== undefined ? calcGrossFromNet(valNet, effectiveVatRate) : undefined;
        const budgetStr =
          valNet !== undefined
            ? `${formatMoney(valNet)} PLN`
            : budget.trim()
            ? budget.trim()
            : undefined;
        const trimmedShort = shortName.trim();
        const normalizedTypeId = typeId.trim();
        const normalizedSubtypeId = normalizedTypeId ? subtypeId.trim() : '';

        let res: FormSubmitResult | void;
        if (editingProject && onUpdateProject) {
          const updatedPayload: Project = {
            ...editingProject,
            key: editingProject.key !== projectCode ? projectCode : editingProject.key,
            ...(canEditSelectedProjectCompany
              ? { companyId: companyId || undefined }
              : {}),
            name: name.trim(),
            shortName: trimmedShort || (null as unknown as undefined),
            typeId: normalizedTypeId || (null as unknown as undefined),
            subtypeId: normalizedSubtypeId || (null as unknown as undefined),
            deliverables: delCheck.deliverables,
            description,
            priority,
            status,
            startDate,
            dueDate,
            durationDays,
            projectVatRate: effectiveVatRate,
            ...(valNet !== undefined
              ? {
                  budget: budgetStr,
                  projectValue: valNet,
                  projectValueGross: valGross,
                }
              : {
                  budget: null as unknown as undefined,
                  projectValue: null as unknown as undefined,
                  projectValueGross: null as unknown as undefined,
                }),
            ownerId: ownerId || undefined,
            memberIds: selectedMemberIds,
            clientId: clientId || (null as unknown as undefined),
            clientName: clientId ? clientName.trim() || undefined : (null as unknown as undefined),
            clientContactPerson: clientId
              ? clientContactPerson.trim() || undefined
              : (null as unknown as undefined),
            clientPhone: clientId ? clientPhone.trim() || undefined : (null as unknown as undefined),
            clientEmail: clientId ? clientEmail.trim() || undefined : (null as unknown as undefined),
            clientNip: clientId ? clientNip.trim() || undefined : (null as unknown as undefined),
            diskPath: diskPath.trim() || undefined,
          };
          res = await onUpdateProject(updatedPayload);
        } else {
          let template: ProjectTemplate | undefined;
          if (selectedTemplateId !== 'none') {
            template = templateDetailsRef.current[selectedTemplateId];
            if (!template) {
              try {
                template = await fetchTemplateById(selectedTemplateId);
                templateDetailsRef.current[selectedTemplateId] = template;
              } catch {
                template = undefined;
              }
            }
          }

          const customKeyPayload =
            activeCompanies.length === 0 || (!useAutoCode && isAdminOrPm && projectCode.trim())
              ? projectCode.trim().toUpperCase()
              : undefined;

          const templateTaskKeysPayload =
            selectedTemplateId !== 'none' &&
            template &&
            selectedTemplateDetail?.id === template.id
              ? filterBlueprintsWithParentCascade(
                  template.tasks,
                  selectedTemplateTaskKeys
                ).map((t) => t.key)
              : undefined;

          const createPayload: Omit<Project, 'id' | 'key'> & {
            key?: string;
            templateId?: string;
            templateTaskKeys?: string[];
          } = {
            ...(customKeyPayload ? { key: customKeyPayload } : {}),
            ...(companyId ? { companyId } : {}),
            ...(selectedTemplateId !== 'none' ? { templateId: selectedTemplateId } : {}),
            ...(templateTaskKeysPayload !== undefined
              ? { templateTaskKeys: templateTaskKeysPayload }
              : {}),
            name: name.trim(),
            ...(trimmedShort ? { shortName: trimmedShort } : {}),
            ...(normalizedTypeId ? { typeId: normalizedTypeId } : {}),
            ...(normalizedSubtypeId ? { subtypeId: normalizedSubtypeId } : {}),
            ...(delCheck.deliverables.length > 0 ? { deliverables: delCheck.deliverables } : {}),
            description,
            priority,
            status,
            startDate,
            dueDate,
            durationDays,
            progress: 0,
            ...(budgetStr ? { budget: budgetStr } : {}),
            ...(valNet !== undefined
              ? { projectValue: valNet, projectValueGross: valGross }
              : {}),
            projectVatRate: effectiveVatRate,
            ownerId: ownerId || undefined,
            spentHours: 0,
            memberIds: selectedMemberIds,
            color: '#0284c7',
            ...(clientId ? { clientId } : {}),
            clientName: clientId ? clientName.trim() || undefined : undefined,
            clientContactPerson: clientId ? clientContactPerson.trim() || undefined : undefined,
            clientPhone: clientId ? clientPhone.trim() || undefined : undefined,
            clientEmail: clientId ? clientEmail.trim() || undefined : undefined,
            clientNip: clientId ? clientNip.trim() || undefined : undefined,
            diskPath: diskPath.trim() || undefined,
          };

          res = await onAddProject(createPayload, template);
        }

        if (res && typeof res === 'object' && 'ok' in res && !res.ok) {
          return res;
        }

        return { ok: true };
      },
      { fallbackError: 'Nie udało się zapisać projektu na serwerze.' }
    );

    if (result.ok) {
      setIsModalOpen(false);
    }
  };

  const handleRequestArchive = (project: Project) => {
    archiveSubmit.clearError();
    const projectTasks = tasks.filter((t) => t.projectId === project.id);
    const incompleteCount = projectTasks.filter((t) => t.status !== 'done').length;
    setProjectToArchive({ project, incompleteCount });
  };

  const handleConfirmArchive = async () => {
    if (!projectToArchive || !onUpdateProject) return;
    const targetProject = projectToArchive.project;
    const res = await archiveSubmit.submit(
      () =>
        Promise.resolve(
          onUpdateProject({
            ...targetProject,
            isArchived: true,
            archivedAt: new Date().toISOString(),
            archivedBy: currentUser.name,
          })
        ),
      { fallbackError: 'Nie udało się zarchiwizować projektu na serwerze.' }
    );
    if (res.ok) {
      setProjectToArchive(null);
    }
  };

  const handleRestoreProject = async (project: Project) => {
    if (!onUpdateProject) return;
    await restoreSubmit.submit(
      () =>
        Promise.resolve(
          onUpdateProject({
            ...project,
            isArchived: false,
            archivedAt: undefined,
            archivedBy: undefined,
          })
        ),
      { fallbackError: 'Nie udało się przywrócić projektu z archiwum.' }
    );
  };

  const toggleMember = (userId: string) => {
    setSelectedMemberIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId]
    );
  };

  const demoProjectsCount = projects.filter((p) => p.isDemo).length;
  const activeProjects = useMemo(() => projects.filter((p) => !p.isArchived), [projects]);
  const archivedProjects = useMemo(() => projects.filter((p) => p.isArchived), [projects]);

  const criticalProjectsCount = useMemo(() => {
    return activeProjects.filter((p) => {
      const pTasks = tasks.filter((t) => t.projectId === p.id);
      return p.priority === 'critical' || pTasks.some((t) => t.priority === 'critical' && t.status !== 'done');
    }).length;
  }, [activeProjects, tasks]);

  const blockedProjectsCount = useMemo(() => {
    return activeProjects.filter((p) => {
      const pTasks = tasks.filter((t) => t.projectId === p.id);
      return p.status === 'on_hold' || pTasks.some((t) => t.status === 'blocked');
    }).length;
  }, [activeProjects, tasks]);

  const inProgressProjectsCount = useMemo(() => {
    return activeProjects.filter((p) => {
      const pTasks = tasks.filter((t) => t.projectId === p.id);
      return p.status === 'active' || pTasks.some((t) => t.status === 'in_progress');
    }).length;
  }, [activeProjects, tasks]);

  const completedProjectsCount = useMemo(() => {
    return activeProjects.filter((p) => {
      const pTasks = tasks.filter((t) => t.projectId === p.id);
      return (
        isProjectStatusClosed(p.status, projectStatuses) ||
        (pTasks.length > 0 && pTasks.every((t) => t.status === 'done'))
      );
    }).length;
  }, [activeProjects, tasks, projectStatuses]);

  const filterSelectedTypeObj = useMemo(
    () => (typeFilter !== 'all' && typeFilter !== 'none' ? orderedProjectTypes.find((t) => t.id === typeFilter) : undefined),
    [typeFilter, orderedProjectTypes]
  );

  const filterSubtypeOptions = useMemo(
    () => (filterSelectedTypeObj ? getOrderedProjectSubtypes(filterSelectedTypeObj) : []),
    [filterSelectedTypeObj]
  );

  const displayedProjects = useMemo(() => {
    let list = activeTab === 'active' ? activeProjects : archivedProjects;
    if (activeTab === 'active') {
      if (projectStatusFilter === 'critical') {
        list = list.filter((p) => {
          const pTasks = tasks.filter((t) => t.projectId === p.id);
          return p.priority === 'critical' || pTasks.some((t) => t.priority === 'critical' && t.status !== 'done');
        });
      } else if (projectStatusFilter === 'blocked') {
        list = list.filter((p) => {
          const pTasks = tasks.filter((t) => t.projectId === p.id);
          return p.status === 'on_hold' || pTasks.some((t) => t.status === 'blocked');
        });
      } else if (projectStatusFilter === 'in_progress') {
        list = list.filter((p) => {
          const pTasks = tasks.filter((t) => t.projectId === p.id);
          return p.status === 'active' || pTasks.some((t) => t.status === 'in_progress');
        });
      } else if (projectStatusFilter === 'completed') {
        list = list.filter((p) => {
          const pTasks = tasks.filter((t) => t.projectId === p.id);
          return (
            isProjectStatusClosed(p.status, projectStatuses) ||
            (pTasks.length > 0 && pTasks.every((t) => t.status === 'done'))
          );
        });
      }
    }
    if (exactStatusFilter !== 'all') {
      list = list.filter((p) => p.status === exactStatusFilter);
    }
    if (typeFilter === 'none') {
      list = list.filter((p) => !p.typeId);
    } else if (typeFilter !== 'all') {
      list = list.filter((p) => p.typeId === typeFilter);
      if (subtypeFilter === 'none') {
        list = list.filter((p) => !p.subtypeId);
      } else if (subtypeFilter !== 'all') {
        list = list.filter((p) => p.subtypeId === subtypeFilter);
      }
    }
    if (clientFilter) {
      list = list.filter((p) => p.clientId === clientFilter);
    }
    if (searchQuery.trim()) {
      list = list.filter((p) =>
        matchesProjectSearch(p, searchQuery, {
          includeClientName: canViewFinance(currentUser, p),
        })
      );
    }
    return list;
  }, [
    activeTab,
    activeProjects,
    archivedProjects,
    projectStatusFilter,
    exactStatusFilter,
    typeFilter,
    subtypeFilter,
    clientFilter,
    searchQuery,
    tasks,
    projectStatuses,
    currentUser,
  ]);

  const todayIso = getTodayIsoInTimezone(appTimezone);

  const sortedListProjects = useMemo(
    () =>
      sortProjectsList(displayedProjects, {
        sortKey,
        sortDir,
        companies,
        users,
        tasks,
        currentUser,
        todayIso,
        projectStatuses,
        projectPriorities,
        projectTypes,
      }),
    [
      displayedProjects,
      sortKey,
      sortDir,
      companies,
      users,
      tasks,
      currentUser,
      todayIso,
      projectStatuses,
      projectPriorities,
      projectTypes,
    ]
  );

  const handleExportCsv = () => {
    const header = [
      'Kod',
      'Nazwa skrócona',
      'Nazwa pełna',
      'Rodzaj',
      'Podrodzaj',
      'Status',
      'Priorytet',
      'Termin',
      'Postęp %',
      'Elementy do odbioru',
    ].map(escapeCsvCell);
    const rows = sortedListProjects.map((p) => {
      const tMeta = resolveProjectType(p.typeId, projectTypes);
      const sMeta = resolveProjectSubtype(p.typeId, p.subtypeId, projectTypes);
      const stMeta = resolveProjectStatus(p.status, projectStatuses);
      const prMeta = resolveProjectPriority(p.priority, projectPriorities);
      const delMeta = getDeliverablesSummary(p.deliverables);
      return [
        p.key || '',
        p.shortName || '',
        p.name || '',
        tMeta.hasType ? tMeta.label : 'Brak',
        sMeta?.label || '',
        stMeta.label,
        prMeta.label,
        p.dueDate || '',
        String(p.progress ?? 0),
        delMeta.total > 0 ? delMeta.label : '',
      ]
        .map(escapeCsvCell)
        .join(';');
    });
    const csvContent = `\uFEFF${header.join(';')}\r\n${rows.join('\r\n')}`;
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `projekty-${todayIso}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const showClientColumn = useMemo(
    () =>
      can(currentUser, 'finance.view') ||
      canUserUseCompanyPermission(currentUser, 'finance.view') ||
      displayedProjects.some((p) => canViewFinance(currentUser, p)),
    [currentUser, displayedProjects]
  );

  const companyById = useMemo(
    () => new Map(companies.map((c) => [c.id, c])),
    [companies]
  );

  const userById = useMemo(() => new Map(users.map((u) => [u.id, u])), [users]);

  const handleViewModeChange = (mode: ProjectsViewMode) => {
    setViewMode(mode);
    saveProjectsViewPref(mode);
  };

  const handleSort = (key: ProjectListSortKey) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir('asc');
    }
  };

  const getAriaSort = (key: ProjectListSortKey): 'ascending' | 'descending' | 'none' => {
    if (sortKey !== key) return 'none';
    return sortDir === 'asc' ? 'ascending' : 'descending';
  };

  const renderSortIcon = (key: ProjectListSortKey) => {
    if (sortKey !== key) {
      return <ArrowUpDown className="w-3 h-3 opacity-60 shrink-0" aria-hidden="true" />;
    }
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3 h-3 text-sky-700 dark:text-sky-400 shrink-0" aria-hidden="true" />
    ) : (
      <ArrowDown className="w-3 h-3 text-sky-700 dark:text-sky-400 shrink-0" aria-hidden="true" />
    );
  };

  const handleCopyDiskPath = (projectId: string) => {
    setCopiedProjectId(projectId);
    window.setTimeout(() => setCopiedProjectId(null), 2000);
  };

  const handleDownloadProjectIcs = (project: Project) => {
    const projectTasks = tasks.filter((t) => t.projectId === project.id);
    downloadIcsFile(projectTasks, `${project.key}-terminarz.ics`, getProjectDisplayName(project) || project.name);
  };

  const activeProjectsFiltersCount =
    (projectStatusFilter !== 'all' ? 1 : 0) +
    (exactStatusFilter !== 'all' ? 1 : 0) +
    (searchQuery.trim() ? 1 : 0) +
    (typeFilter !== 'all' ? 1 : 0) +
    (subtypeFilter !== 'all' ? 1 : 0) +
    (clientFilter ? 1 : 0) +
    (sortKey ? 1 : 0);

  return (
    <>
      <ViewShell
        label={viewMode === 'list' ? 'Tabela projektów' : 'Lista kafelków projektów'}
        activeFiltersCount={activeProjectsFiltersCount}
        header={
          <div className="space-y-2.5">
            {/* Top Section */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white dark:bg-slate-900 p-3.5 sm:p-4 rounded-xl border border-slate-200 dark:border-slate-800 shadow-xs">
              <div>
                <h2 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <Building2 className="w-5 h-5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                  <span>Katalog Tematów i Projektów Pracowni</span>
                  <span className="text-xs px-2.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-mono font-bold">
                    {projects.length}
                  </span>
                </h2>
                <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5 hidden sm:block">
                  Zarządzaj tematami projektowymi, zamawiającymi, wycenami ofertowymi oraz kosztorysem branżowym.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {demoProjectsCount > 0 && onDeleteAllDemoData && (
                  <button
                    type="button"
                    onClick={onDeleteAllDemoData}
                    className="flex items-center gap-1.5 border border-rose-200 dark:border-rose-900/40 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/60 text-xs font-semibold px-3 py-1.5 rounded transition-colors"
                    title="Usuń tematy wstawione pokazowo"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Usuń tematy demo ({demoProjectsCount})</span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={!canCreateProject}
                  title={
                    !canCreateProject
                      ? 'Brak uprawnienia: projects.create. Poproś administratora.'
                      : undefined
                  }
                  onClick={() => {
                    if (!canCreateProject) return;
                    openCreateModal();
                  }}
                  className="flex items-center gap-1.5 bg-slate-900 dark:bg-sky-700 hover:bg-slate-800 dark:hover:bg-sky-600 disabled:bg-slate-300 dark:disabled:bg-slate-800 text-white disabled:text-slate-600 dark:disabled:text-slate-400 disabled:cursor-not-allowed text-xs font-semibold px-3.5 py-1.5 rounded transition-colors shadow-xs"
                >
                  <FolderPlus className="w-4 h-4" aria-hidden="true" />
                  <span>Zarejestruj nowy projekt</span>
                </button>
              </div>
            </div>

            <FormError
              error={restoreSubmit.submitError}
              alertRef={restoreSubmit.alertRef}
              onDismiss={restoreSubmit.clearError}
            />

            {/* Tabs + Switcher */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-2">
              <div role="tablist" aria-label="Widoki projektów" className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'active'}
                  onClick={() => {
                    setActiveTab('active');
                    setProjectStatusFilter('all');
                  }}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                    activeTab === 'active'
                      ? 'bg-sky-700 text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <Building2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Aktywne projekty ({activeProjects.length})</span>
                </button>

                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'archived'}
                  onClick={() => setActiveTab('archived')}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                    activeTab === 'archived'
                      ? 'bg-purple-700 text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <Archive className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Projekty archiwalne ({archivedProjects.length})</span>
                </button>
              </div>

              {/* Switcher Kafelki / Lista */}
              <div
                role="group"
                aria-label="Widok listy projektów"
                className="inline-flex items-center rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 p-0.5 shrink-0 ml-auto"
              >
                <button
                  type="button"
                  aria-pressed={viewMode === 'tiles'}
                  onClick={() => handleViewModeChange('tiles')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    viewMode === 'tiles'
                      ? 'bg-sky-700 text-white shadow-2xs'
                      : 'text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                  }`}
                >
                  <LayoutGrid className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Kafelki</span>
                </button>
                <button
                  type="button"
                  aria-pressed={viewMode === 'list'}
                  onClick={() => handleViewModeChange('list')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                    viewMode === 'list'
                      ? 'bg-sky-700 text-white shadow-2xs'
                      : 'text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                  }`}
                >
                  <List className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Lista</span>
                </button>
              </div>
            </div>
          </div>
        }
        filters={
          <div className="space-y-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3 shadow-xs">
            {activeTab === 'active' ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-400 mr-1 flex items-center gap-1">
                  <Filter className="w-3 h-3" aria-hidden="true" />
                  <span>Filtruj stan projektów:</span>
                </span>

                <button
                  type="button"
                  aria-pressed={projectStatusFilter === 'all'}
                  onClick={() => setProjectStatusFilter('all')}
                  className={`px-3 py-1 rounded-full text-xs font-semibold transition-all ${
                    projectStatusFilter === 'all'
                      ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900 shadow-xs'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                  }`}
                >
                  Wszystkie ({activeProjects.length})
                </button>

                <button
                  type="button"
                  aria-pressed={projectStatusFilter === 'critical'}
                  onClick={() => setProjectStatusFilter('critical')}
                  className={`px-3 py-1 rounded-full text-xs font-semibold flex items-center gap-1 transition-all ${
                    projectStatusFilter === 'critical'
                      ? 'bg-rose-700 text-white shadow-xs'
                      : 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-900/40 hover:bg-rose-100'
                  }`}
                >
                  <span><span aria-hidden="true">🔴 </span>Krytyczne ({criticalProjectsCount})</span>
                </button>

                <button
                  type="button"
                  aria-pressed={projectStatusFilter === 'blocked'}
                  onClick={() => setProjectStatusFilter('blocked')}
                  className={`px-3 py-1 rounded-full text-xs font-semibold flex items-center gap-1 transition-all ${
                    projectStatusFilter === 'blocked'
                      ? 'bg-amber-700 text-white shadow-xs'
                      : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-900/40 hover:bg-amber-100'
                  }`}
                >
                  <span><span aria-hidden="true">🔒 </span>Zablokowane ({blockedProjectsCount})</span>
                </button>

                <button
                  type="button"
                  aria-pressed={projectStatusFilter === 'in_progress'}
                  onClick={() => setProjectStatusFilter('in_progress')}
                  className={`px-3 py-1 rounded-full text-xs font-semibold flex items-center gap-1 transition-all ${
                    projectStatusFilter === 'in_progress'
                      ? 'bg-sky-700 text-white shadow-xs'
                      : 'bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-900/40 hover:bg-sky-100'
                  }`}
                >
                  <span><span aria-hidden="true">⚡ </span>W toku ({inProgressProjectsCount})</span>
                </button>

                <button
                  type="button"
                  aria-pressed={projectStatusFilter === 'completed'}
                  onClick={() => setProjectStatusFilter('completed')}
                  className={`px-3 py-1 rounded-full text-xs font-semibold flex items-center gap-1 transition-all ${
                    projectStatusFilter === 'completed'
                      ? 'bg-emerald-700 text-white shadow-xs'
                      : 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-900/40 hover:bg-emerald-100'
                  }`}
                >
                  <span><span aria-hidden="true">✅ </span>Ukończone ({completedProjectsCount})</span>
                </button>
              </div>
            ) : (
              <div className="p-2.5 bg-purple-50/70 dark:bg-purple-950/30 border border-purple-200 dark:border-purple-900/50 rounded-lg flex items-center justify-between text-xs">
                <div className="flex items-center gap-2 text-purple-900 dark:text-purple-200">
                  <Archive className="w-4 h-4 text-purple-700 dark:text-purple-400 shrink-0" aria-hidden="true" />
                  <span>
                    <strong>Zakładka: Projekty archiwalne.</strong> Z poziomu tej zakładki możesz przywrócić projekt do aktywnych lub <strong>całkowicie i bezpowrotnie usunąć projekt z bazy</strong>.
                  </span>
                </div>
              </div>
            )}

            {/* Search, Type/Subtype Filter, Sort & CSV Export toolbar */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[200px] max-w-xs">
                <Search
                  className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  id="projects-search-input"
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  aria-label="Szukaj projektu po nazwie, nazwie skróconej lub kodzie"
                  placeholder="Szukaj projektu (nazwa, skrót, kod)..."
                  className="w-full pl-8 pr-2.5 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-600"
                />
              </div>

              <div className="flex items-center gap-1.5">
                <label htmlFor="projects-status-filter" className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                  Stan:
                </label>
                <select
                  id="projects-status-filter"
                  value={exactStatusFilter}
                  onChange={(e) => setExactStatusFilter(e.target.value)}
                  className="bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-900 dark:text-white"
                >
                  <option value="all">Wszystkie stany</option>
                  {orderedStatuses.map((st) => (
                    <option key={st.id} value={st.id}>
                      {st.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-1.5">
                <label htmlFor="projects-type-filter" className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                  Rodzaj:
                </label>
                <select
                  id="projects-type-filter"
                  value={typeFilter}
                  onChange={(e) => {
                    setTypeFilter(e.target.value);
                    setSubtypeFilter('all');
                  }}
                  className="bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-900 dark:text-white"
                >
                  <option value="all">Wszystkie rodzaje</option>
                  <option value="none">Brak rodzaju</option>
                  {orderedProjectTypes.map((pt) => (
                    <option key={pt.id} value={pt.id}>
                      {pt.label}
                    </option>
                  ))}
                </select>
              </div>

              {filterSubtypeOptions.length > 0 && (
                <div className="flex items-center gap-1.5">
                  <label htmlFor="projects-subtype-filter" className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                    Podrodzaj:
                  </label>
                  <select
                    id="projects-subtype-filter"
                    value={subtypeFilter}
                    onChange={(e) => setSubtypeFilter(e.target.value)}
                    className="bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-900 dark:text-white"
                  >
                    <option value="all">Wszystkie podrodzaje</option>
                    <option value="none">Brak podrodzaju</option>
                    {filterSubtypeOptions.map((st) => (
                      <option key={st.id} value={st.id}>
                        {st.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {showClientColumn && clients.length > 0 && (
                <div className="min-w-[210px] max-w-[260px]">
                  <ClientCombobox
                    id="projects-client-filter"
                    ariaLabel="Filtruj po zamawiającym"
                    clients={clients}
                    value={clientFilter}
                    kindFilter="all"
                    activeOnly={false}
                    allowClear
                    allLabel="Wszyscy zamawiający"
                    placeholder="Wszyscy zamawiający..."
                    compact
                    onChange={(cid) => setClientFilter(cid)}
                  />
                </div>
              )}

              <div className="flex items-center gap-1.5">
                <label htmlFor="projects-sort-select" className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                  Sortuj:
                </label>
                <select
                  id="projects-sort-select"
                  value={sortKey ? `${sortKey}:${sortDir}` : ''}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (!val) {
                      setSortKey(null);
                      setSortDir('asc');
                    } else {
                      const [k, d] = val.split(':') as [ProjectListSortKey, ProjectListSortDirection];
                      setSortKey(k);
                      setSortDir(d === 'desc' ? 'desc' : 'asc');
                    }
                  }}
                  className="bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-900 dark:text-white"
                >
                  <option value="">Domyślna kolejność</option>
                  <option value="name:asc">Nazwa (A–Z)</option>
                  <option value="name:desc">Nazwa (Z–A)</option>
                  <option value="key:asc">Numer (rosnąco)</option>
                  <option value="key:desc">Numer (malejąco)</option>
                  <option value="type:asc">Rodzaj (A–Z)</option>
                  <option value="dueDate:asc">Termin (najbliższe)</option>
                  <option value="progress:desc">Postęp (malejąco)</option>
                  <option value="priority:asc">Priorytet</option>
                  <option value="status:asc">Status</option>
                </select>
              </div>

              <button
                type="button"
                onClick={handleExportCsv}
                className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold text-slate-700 dark:text-slate-200 transition-colors"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Eksportuj CSV</span>
              </button>
            </div>
          </div>
        }
      >
        {/* Projects Content */}
        {sortedListProjects.length === 0 ? (
          <div className="p-12 bg-white dark:bg-slate-900 border border-dashed border-slate-300 dark:border-slate-800 rounded-xl text-center space-y-3">
            <Archive className="w-8 h-8 text-slate-500 dark:text-slate-400 mx-auto" aria-hidden="true" />
            <h3 className="font-bold text-slate-700 dark:text-slate-200 text-sm">
              {searchQuery.trim() || exactStatusFilter !== 'all' || typeFilter !== 'all' || clientFilter !== ''
                ? 'Brak projektów spełniających kryteria filtrowania'
                : activeTab === 'active'
                  ? 'Brak aktywnych projektów'
                  : 'Brak zarchiwizowanych projektów'}
            </h3>
            <p className="text-xs text-slate-600 dark:text-slate-400 max-w-md mx-auto">
              {searchQuery.trim() || exactStatusFilter !== 'all' || typeFilter !== 'all' || clientFilter !== ''
                ? 'Zmień wyszukiwaną frazę lub wyczyść aktywne filtry.'
                : activeTab === 'active'
                  ? 'Zarejestruj nowy projekt za pomocą przycisku powyżej.'
                  : 'Gdy ukończysz projekt, administrator może przenieść go do tego archiwum.'}
            </p>
          </div>
        ) : viewMode === 'tiles' ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5 pb-2">
            {sortedListProjects.map((project) => {
              const projectTasks = tasks.filter((t) => t.projectId === project.id);
              const members = users.filter((u) => project.memberIds?.includes(u.id));
              return (
                <ProjectTile
                  key={project.id}
                  project={project}
                  companies={companies}
                  projectTasks={projectTasks}
                  members={members}
                  currentUser={currentUser}
                  todayIso={todayIso}
                  copiedProjectId={copiedProjectId}
                  onCopyDiskPath={handleCopyDiskPath}
                  onOpen={onSelectProject}
                  onViewDetails={setViewingProject}
                  onOpenFinancials={setFinancialsProject}
                  onEdit={openEditModal}
                  onDownloadIcs={handleDownloadProjectIcs}
                  onArchive={handleRequestArchive}
                  onRestore={handleRestoreProject}
                  onDelete={onDeleteProject ? (p) => setProjectToDelete(p) : undefined}
                />
              );
            })}
          </div>
        ) : (
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-xs">
            <table className="w-full text-left border-collapse text-xs">
              <caption className="sr-only">
                Lista projektów ({sortedListProjects.length})
              </caption>
              <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200">
                <tr>
                  <th scope="col" aria-sort={getAriaSort('key')} className="px-2.5 py-2.5 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleSort('key')}
                      className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                    >
                      <span>Numer</span>
                      {renderSortIcon('key')}
                    </button>
                  </th>
                  <th scope="col" aria-sort={getAriaSort('name')} className="px-2.5 py-2.5 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleSort('name')}
                      className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                    >
                      <span>Nazwa</span>
                      {renderSortIcon('name')}
                    </button>
                  </th>
                  <th scope="col" aria-sort={getAriaSort('type')} className="px-2.5 py-2.5 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleSort('type')}
                      className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                    >
                      <span>Rodzaj</span>
                      {renderSortIcon('type')}
                    </button>
                  </th>
                  <th scope="col" aria-sort={getAriaSort('company')} className="px-2.5 py-2.5 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleSort('company')}
                      className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                    >
                      <span>Firma</span>
                      {renderSortIcon('company')}
                    </button>
                  </th>
                  {showClientColumn && (
                    <th scope="col" aria-sort={getAriaSort('clientName')} className="px-2.5 py-2.5 whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => handleSort('clientName')}
                        className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                      >
                        <span>Zamawiający</span>
                        {renderSortIcon('clientName')}
                      </button>
                    </th>
                  )}
                  <th scope="col" aria-sort={getAriaSort('status')} className="px-2.5 py-2.5 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleSort('status')}
                      className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                    >
                      <span>Status</span>
                      {renderSortIcon('status')}
                    </button>
                  </th>
                  <th scope="col" aria-sort={getAriaSort('priority')} className="px-2.5 py-2.5 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleSort('priority')}
                      className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                    >
                      <span>Priorytet</span>
                      {renderSortIcon('priority')}
                    </button>
                  </th>
                  <th scope="col" aria-sort={getAriaSort('dueDate')} className="px-2.5 py-2.5 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleSort('dueDate')}
                      className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                    >
                      <span>Termin</span>
                      {renderSortIcon('dueDate')}
                    </button>
                  </th>
                  <th scope="col" aria-sort={getAriaSort('progress')} className="px-2.5 py-2.5 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleSort('progress')}
                      className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                    >
                      <span>Postęp</span>
                      {renderSortIcon('progress')}
                    </button>
                  </th>
                  <th scope="col" className="px-2.5 py-2.5 whitespace-nowrap font-bold">
                    Odbiory
                  </th>
                  <th scope="col" aria-sort={getAriaSort('tasks')} className="px-2.5 py-2.5 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleSort('tasks')}
                      className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                      title="Zadania otwarte i zaległe"
                    >
                      <span>Zadania</span>
                      {renderSortIcon('tasks')}
                    </button>
                  </th>
                  <th scope="col" aria-sort={getAriaSort('owner')} className="px-2.5 py-2.5 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleSort('owner')}
                      className="inline-flex items-center gap-1 font-bold hover:text-sky-700 dark:hover:text-sky-400"
                    >
                      <span>Właściciel</span>
                      {renderSortIcon('owner')}
                    </button>
                  </th>
                  <th scope="col" className="px-2.5 py-2.5 whitespace-nowrap text-right font-bold">
                    Akcje
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {sortedListProjects.map((project) => (
                  <ProjectRow
                    key={project.id}
                    project={project}
                    company={project.companyId ? companyById.get(project.companyId) : undefined}
                    owner={project.ownerId ? userById.get(project.ownerId) : undefined}
                    tasks={tasks}
                    currentUser={currentUser}
                    todayIso={todayIso}
                    showClientColumn={showClientColumn}
                    onOpen={onSelectProject}
                    onViewDetails={setViewingProject}
                    onOpenFinancials={setFinancialsProject}
                    onEdit={openEditModal}
                    onDownloadIcs={handleDownloadProjectIcs}
                    onArchive={handleRequestArchive}
                    onRestore={handleRestoreProject}
                    onDelete={onDeleteProject ? (p) => setProjectToDelete(p) : undefined}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </ViewShell>

      {/* Financials Modal */}
      {financialsProject && (
        <Suspense fallback={null}>
          <ProjectFinancialsModal
            isOpen={true}
            onClose={() => setFinancialsProject(null)}
            project={financialsProject}
            companies={companies}
            clients={clients}
            onClientCreated={onClientCreated}
            contractors={contractors}
            onContractorCreated={onContractorCreated}
            tasks={tasks}
            currentUser={currentUser}
            isAdmin={currentUser?.role === 'admin'}
            onSaveFinancePatch={onUpdateProjectFinance}
            onRefreshProject={(fresh) => {
              onApplyFreshProject?.(fresh);
              setFinancialsProject(fresh);
            }}
            onSaveProject={async (updated) => {
              if (!onUpdateProject) {
                setFinancialsProject(null);
                return { ok: true };
              }
              const res = await onUpdateProject(updated);
              if (!res || res.ok) {
                setFinancialsProject(null);
              }
              return res;
            }}
          />
        </Suspense>
      )}

      {/* Project Detail Modal (Podgląd danych projektu bez wchodzenia w edycję) */}
      {viewingProject && (
        <ProjectDetailModal
          isOpen={true}
          onClose={() => setViewingProject(null)}
          project={projects.find((p) => p.id === viewingProject.id) || viewingProject}
          companies={companies}
          tasks={tasks}
          users={users}
          currentUser={currentUser}
          onUpdateDeliverables={
            onUpdateProjectDeliverables
              ? async (proj, nextDeliverables) => {
                  const res = await onUpdateProjectDeliverables(
                    proj.id,
                    nextDeliverables,
                    proj.revision
                  );
                  if (res && 'data' in res && res.data) {
                    setViewingProject(res.data);
                  }
                  return res;
                }
              : undefined
          }
          onEditProject={(p) => {
            setViewingProject(null);
            openEditModal(p);
          }}
          onOpenFinancials={(p) => {
            setViewingProject(null);
            setFinancialsProject(p);
          }}
          onArchiveProject={(p) => {
            setViewingProject(null);
            handleRequestArchive(p);
          }}
        />
      )}

      {/* Archive Warning & Confirmation Modal for Administrator */}
      {projectToArchive && (
        <div
          className="fixed inset-0 z-60 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="archive-project-modal-title"
          {...archiveBackdropProps}
        >
          <div ref={archiveModalRef} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 max-w-md w-full shadow-2xl space-y-4 animate-in fade-in zoom-in-95">
            <div className="flex items-center gap-2.5 text-purple-700 dark:text-purple-400">
              <div className="p-2 bg-purple-100 dark:bg-purple-950/60 rounded-lg">
                <Archive className="w-5 h-5" aria-hidden="true" />
              </div>
              <h3 id="archive-project-modal-title" className="text-sm font-bold text-slate-900 dark:text-white">
                Archiwizacja Projektu: [{projectToArchive.project.key}]{' '}
                <ProjectNameLabel project={projectToArchive.project} />
              </h3>
            </div>

            {projectToArchive.incompleteCount > 0 ? (
              <div className="p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 rounded-lg flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200">
                <AlertTriangle className="w-5 h-5 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
                <div className="space-y-1">
                  <span className="font-bold block">
                    Ostrzeżenie: Część zadań w projekcie nie jest jeszcze ukończona!
                  </span>
                  <p>
                    Projekt posiada <strong>{projectToArchive.incompleteCount} nieukończonych zadań</strong>.
                    Czy jako Administrator na pewno chcesz przenieść ten projekt do archiwum projektów?
                  </p>
                </div>
              </div>
            ) : (
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Wszystkie zadania zostały zrealizowane. Projekt zostanie przeniesiony do zakładki "Archiwum projektów" i wykluczony z bieżąących list operacyjnych.
              </p>
            )}

            <FormError
              error={archiveSubmit.submitError}
              alertRef={archiveSubmit.alertRef}
              onDismiss={archiveSubmit.clearError}
            />

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800 text-xs">
              <button
                type="button"
                disabled={archiveSubmit.isSubmitting}
                onClick={() => setProjectToArchive(null)}
                className="px-3.5 py-1.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 disabled:opacity-50 text-slate-700 dark:text-slate-300 rounded font-semibold transition-colors"
              >
                Anuluj
              </button>
              <button
                type="button"
                disabled={archiveSubmit.isSubmitting}
                onClick={handleConfirmArchive}
                className="px-4 py-1.5 bg-purple-700 hover:bg-purple-600 disabled:opacity-50 text-white rounded font-semibold transition-colors shadow-xs"
              >
                {archiveSubmit.isSubmitting ? 'Archiwizowanie...' : 'Potwierdź archiwizację'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {projectToDelete && (() => {
        const projTasks = tasks.filter((t) => t.projectId === projectToDelete.id);
        const incompleteCount = projTasks.filter((t) => t.status !== 'done').length;

        return (
          <div
            className="fixed inset-0 z-60 bg-black/60 backdrop-blur-2xs flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-project-modal-title"
            {...deleteBackdropProps}
          >
            <div ref={deleteModalRef} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 max-w-md w-full shadow-2xl space-y-3 animate-in fade-in zoom-in-95">
              <div className="flex items-center gap-2.5 text-rose-700 dark:text-rose-400">
                <Trash2 className="w-5 h-5 shrink-0" aria-hidden="true" />
                <h4 id="delete-project-modal-title" className="text-sm font-bold text-slate-900 dark:text-white">
                  {projectToDelete.isArchived ? 'Usunięcie projektu z archiwum' : 'Usuń projekt'}
                </h4>
              </div>

              {incompleteCount > 0 && (
                <div className="p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 rounded-lg flex items-start gap-2.5 text-xs text-rose-900 dark:text-rose-200">
                  <AlertTriangle className="w-5 h-5 text-rose-700 dark:text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
                  <div className="space-y-1">
                    <span className="font-bold block">
                      <span aria-hidden="true">⚠️ </span>Uwaga: Projekt posiada {incompleteCount} nieukończonych zadań!
                    </span>
                    <p>
                      Część zadań nie została oznaczona jako ukończona. Wszystkie powiązane zadania oraz komentarze zostaną przeniesione do kosza razem z projektem.
                    </p>
                  </div>
                </div>
              )}

              <p className="text-xs text-slate-600 dark:text-slate-400">
                Czy na pewno chcesz usunąć temat{' '}
                <strong>
                  {projectToDelete.key}: <ProjectNameLabel project={projectToDelete} />
                </strong>
                {hasDistinctShortName(projectToDelete) ? ` (${projectToDelete.name})` : ''}? Element trafi do kosza i będzie można go przywrócić przez {trashRetentionDays} dni.
              </p>
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setProjectToDelete(null)}
                  className="px-3 py-1.5 rounded text-xs text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 font-medium"
                >
                  Anuluj
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (onDeleteProject) onDeleteProject(projectToDelete.id);
                    setProjectToDelete(null);
                  }}
                  className="px-3.5 py-1.5 bg-rose-700 hover:bg-rose-600 text-white rounded text-xs font-semibold shadow-xs"
                >
                  Tak, przenieś do kosza
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Modal: Create or Edit Project */}
      {isModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="project-form-modal-title"
          {...formBackdropProps}
        >
          <div ref={formModalRef} className={`bg-white dark:bg-slate-900 rounded-xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full max-w-xl max-h-[90vh] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 ${formFlashClassName}`}>
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/70 flex items-center justify-between">
              <div>
                <h3 id="project-form-modal-title" className="text-sm font-bold text-slate-900 dark:text-white">
                  {editingProject ? 'Edycja Projektu' : 'Rejestracja Nowego Projektu'}
                </h3>
                <p className="text-xs text-slate-600 dark:text-slate-400">
                  Kod projektu, Zamawiający, terminy i przypisani projektanci.
                </p>
              </div>
              <button
                type="button"
                onClick={requestCloseProjectForm}
                className="text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 p-1"
                aria-label="Zamknij okno projektu"
              >
                <X className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="p-6 overflow-y-auto space-y-4 flex-1 text-xs">
              <FormError
                id="project-form-error"
                error={submitError}
                alertRef={formErrorAlertRef}
                onDismiss={clearSubmitError}
              />

              {/* TEMPLATE PICKER - only when creating new project */}
              {!editingProject && (
                <div className="p-3 bg-purple-50/70 dark:bg-purple-950/30 border border-purple-200 dark:border-purple-900/50 rounded-lg space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="project-template-select" className="font-bold text-purple-950 dark:text-purple-200 flex items-center gap-1.5">
                      <Layers className="w-4 h-4 text-purple-700 dark:text-purple-400" aria-hidden="true" />
                      <span>Użyj gotowego szablonu procesu</span>
                    </label>
                    <button
                      type="button"
                      onClick={() => setIsTemplateManagerOpen(true)}
                      className="text-[11px] font-semibold text-purple-800 dark:text-purple-300 hover:underline"
                    >
                      Podgląd katalogu
                    </button>
                  </div>

                  <select
                    id="project-template-select"
                    value={selectedTemplateId}
                    onChange={(e) => handleTemplateChange(e.target.value)}
                    className="w-full bg-white dark:bg-slate-900 border border-purple-300 dark:border-purple-800 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-white"
                  >
                    <option value="none">-- Czysty projekt (dodaj zadania ręcznie) --</option>
                    {availableTemplates.map((tpl) => (
                      <option key={tpl.id} value={tpl.id}>
                        {tpl.name} ({tpl.taskCount} zadań · {tpl.defaultDurationDays} dni)
                      </option>
                    ))}
                  </select>

                  {selectedTemplateId !== 'none' && (
                    <div className="pt-2 border-t border-purple-200 dark:border-purple-800/80 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <label
                            htmlFor="project-template-start-date"
                            className="text-[11px] font-semibold text-purple-950 dark:text-purple-200"
                          >
                            Start harmonogramu szablonu:
                          </label>
                          <input
                            id="project-template-start-date"
                            type="date"
                            value={startDate}
                            onChange={(e) => handleStartDateChange(e.target.value)}
                            className="bg-white dark:bg-slate-900 border border-purple-300 dark:border-purple-700 rounded px-2 py-1 text-[11px] font-mono text-slate-900 dark:text-white"
                          />
                        </div>

                        {templateSelectionSummary && (
                          <span
                            data-testid="template-selection-summary"
                            className="text-[11px] font-bold text-purple-950 dark:text-purple-100"
                          >
                            {templateSelectionSummary.selectedCount} zadań, {templateSelectionSummary.totalEstimatedHours} godzin
                          </span>
                        )}
                      </div>

                      {templateSelectionSummary?.firstTaskDate && templateSelectionSummary?.lastTaskDate && (
                        <p className="text-[11px] text-purple-900 dark:text-purple-200">
                          Start pierwszego zadania:{' '}
                          <span className="font-mono font-semibold">{templateSelectionSummary.firstTaskDate}</span>
                          {' · '}Koniec ostatniego:{' '}
                          <span className="font-mono font-semibold">{templateSelectionSummary.lastTaskDate}</span>
                        </p>
                      )}

                      {isLoadingTemplateDetail ? (
                        <p role="status" className="text-[11px] text-purple-800 dark:text-purple-300">
                          Wczytywanie struktury zadań szablonu...
                        </p>
                      ) : orderedTemplateNodes.length > 0 ? (
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-semibold text-purple-950 dark:text-purple-200">
                              Zadania do utworzenia w projekcie:
                            </span>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  selectedTemplateDetail &&
                                  setSelectedTemplateTaskKeys(
                                    new Set(selectedTemplateDetail.tasks.map((t) => t.key))
                                  )
                                }
                                className="text-[11px] font-semibold text-purple-800 dark:text-purple-300 hover:underline"
                              >
                                Zaznacz wszystkie
                              </button>
                              <button
                                type="button"
                                onClick={() => setSelectedTemplateTaskKeys(new Set())}
                                className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:underline"
                              >
                                Odznacz wszystkie
                              </button>
                            </div>
                          </div>

                          <div
                            tabIndex={0}
                            role="group"
                            aria-label="Lista zadań z szablonu do utworzenia"
                            className="max-h-52 overflow-y-auto rounded-lg border border-purple-200 dark:border-purple-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800 p-1.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-600"
                          >
                            {orderedTemplateNodes.map((node) => {
                              const isChecked = selectedTemplateTaskKeys.has(node.task.key);
                              const depthIdx = Math.min(5, Math.max(0, node.depth));
                              const padClasses = ['pl-1', 'pl-5', 'pl-9', 'pl-12', 'pl-16', 'pl-20'] as const;
                              const taskStart = isValidIsoDateString(startDate)
                                ? addDaysUtc(startDate, node.task.offsetDays || 0)
                                : `+${node.task.offsetDays || 0}d`;
                              const taskEnd = isValidIsoDateString(startDate)
                                ? addDaysUtc(
                                    startDate,
                                    (node.task.offsetDays || 0) + Math.max(1, node.task.durationDays || 1) - 1
                                  )
                                : `${node.task.durationDays}d`;

                              return (
                                <label
                                  key={node.task.key}
                                  className={`flex items-center justify-between gap-2 py-1.5 pr-2 ${padClasses[depthIdx]} rounded hover:bg-slate-50 dark:hover:bg-slate-800/70 cursor-pointer text-[11px]`}
                                >
                                  <span className="flex items-center gap-2 min-w-0">
                                    <input
                                      type="checkbox"
                                      checked={isChecked}
                                      onChange={(e) => toggleTemplateTaskKey(node, e.target.checked)}
                                      className="rounded border-slate-400 dark:border-slate-600 text-sky-700 focus:ring-sky-600 shrink-0"
                                    />
                                    <span
                                      className={`truncate font-medium ${
                                        isChecked
                                          ? 'text-slate-900 dark:text-slate-100'
                                          : 'line-through text-slate-500 dark:text-slate-400'
                                      }`}
                                    >
                                      {node.task.title}
                                    </span>
                                    {node.task.isOfficialDeadline && (
                                      <span className="text-[10px] font-bold px-1.5 py-0.2 rounded bg-rose-100 dark:bg-rose-950/70 text-rose-800 dark:text-rose-200 shrink-0">
                                        Termin urzędowy
                                      </span>
                                    )}
                                  </span>
                                  <span className="text-[10px] font-mono text-slate-600 dark:text-slate-300 shrink-0">
                                    {taskStart}–{taskEnd} · {node.task.durationDays}d
                                    {typeof node.task.estimatedHours === 'number'
                                      ? ` · ${node.task.estimatedHours}h`
                                      : ''}
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        </div>
                      ) : (
                        <p className="text-[11px] text-purple-800 dark:text-purple-300">
                          Wybrany szablon nie zawiera zadań początkowych.
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* COMPANY SELECTOR */}
              {(activeCompanies.length > 0 || Boolean(editingProject?.companyId)) && (
                <div className="p-3 bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-900/50 rounded-lg space-y-1.5">
                  <label htmlFor="project-company-select" className="font-bold text-indigo-950 dark:text-indigo-200 block">
                    Firma prowadząca projekt {!editingProject && activeCompanies.length > 0 ? '*' : ''}
                  </label>
                  <select
                    id="project-company-select"
                    value={companyId}
                    required={!editingProject && activeCompanies.length > 0}
                    disabled={Boolean(editingProject && !canEditSelectedProjectCompany)}
                    {...getFieldA11yProps('companyId', 'project-form-error')}
                    onChange={(e) => {
                      const nextCid = e.target.value;
                      const prevComp = companyId
                        ? companies.find((c) => c.id === companyId)
                        : undefined;
                      const nextComp = nextCid
                        ? companies.find((c) => c.id === nextCid)
                        : undefined;
                      setCompanyId(nextCid);
                      if (nextComp?.vatPayer === false) {
                        setProjectVatRate(0);
                      } else if (!editingProject || prevComp?.vatPayer === false || projectVatRate === 0) {
                        setProjectVatRate(defaultNonExemptVatRate);
                      }
                      // Przy edycji zmiana firmy NIE zmienia wydanego numeru projektu
                    }}
                    className="w-full bg-white dark:bg-slate-900 border border-indigo-300 dark:border-indigo-800 rounded px-3 py-2 text-xs font-semibold text-slate-900 dark:text-white disabled:opacity-60"
                  >
                    <option value="">
                      {editingProject
                        ? '-- Brak przypisanej firmy --'
                        : '-- Wybierz firmę prowadzącą --'}
                    </option>
                    {activeCompanies.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.letter} - {c.name}
                      </option>
                    ))}
                    {editingProject?.companyId &&
                      !activeCompanies.some((c) => c.id === editingProject.companyId) &&
                      (() => {
                        const inactiveComp = companies.find((c) => c.id === editingProject.companyId);
                        return inactiveComp ? (
                          <option value={inactiveComp.id}>
                            {inactiveComp.letter} - {inactiveComp.name} (nieaktywna)
                          </option>
                        ) : null;
                      })()}
                  </select>
                  {editingProject ? (
                    <p className="text-[11px] text-indigo-800 dark:text-indigo-300">
                      {canEditSelectedProjectCompany
                        ? 'Zmiana firmy istniejącego projektu nie zmienia nadanego wcześniej numeru projektu.'
                        : 'Zmiana firmy jest dostępna wyłącznie dla administratora i właściciela projektu.'}
                    </p>
                  ) : (
                    !companyId && (
                      <p className="text-[11px] text-amber-800 dark:text-amber-300">
                        Wybierz firmę, aby przygotować numer projektu w formacie RRRR-X_L.
                      </p>
                    )
                  )}
                </div>
              )}

              {/* PROJECT CODE FIELD */}
              <div className="p-3 bg-sky-50/70 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-900/50 rounded-lg space-y-1.5">
                {!editingProject && activeCompanies.length > 0 && useAutoCode ? (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-sky-950 dark:text-sky-200">
                        Numer projektu:{' '}
                        <span className="font-mono text-sky-800 dark:text-sky-300">
                          {autoPreviewInfo.code || (companyId ? '—' : 'wybierz firmę')}
                        </span>
                      </span>
                      {isAdminOrPm && (
                        <button
                          type="button"
                          onClick={() => {
                            setUseAutoCode(false);
                            setProjectCode(autoPreviewInfo.code || '');
                          }}
                          className="text-[11px] text-sky-700 dark:text-sky-400 hover:underline font-semibold"
                        >
                          Wpisz własny numer
                        </button>
                      )}
                    </div>
                    {autoPreviewInfo.error ? (
                      <p className="text-[11px] text-rose-700 dark:text-rose-400 font-semibold">
                        {autoPreviewInfo.error}
                      </p>
                    ) : (
                      <p className="text-[11px] text-sky-800 dark:text-sky-300">
                        Podgląd kolejnego numeru — ostateczny numer nadaje synchronicznie serwer przy zapisie.
                      </p>
                    )}
                  </>
                ) : (
                  <>
                    <div className="flex items-center justify-between">
                      <label htmlFor="project-code-input" className="font-bold text-sky-950 dark:text-sky-200 block">
                        KOD Projektu (schemat np. 2026-1_A lub 2026-01) *
                      </label>
                      <div className="flex items-center gap-2">
                        {!editingProject && activeCompanies.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setUseAutoCode(true)}
                            className="text-[11px] text-sky-700 dark:text-sky-400 hover:underline font-semibold"
                          >
                            Nadaj automatycznie
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            try {
                              setProjectCode(
                                getNextProjectCode(
                                  projects,
                                  [],
                                  companies,
                                  companyId || undefined,
                                  new Date().getFullYear(),
                                  projectNumbering.scope
                                )
                              );
                            } catch {
                              // ignore if year exhausted
                            }
                          }}
                          className="text-[11px] text-sky-700 dark:text-sky-400 hover:underline font-semibold"
                        >
                          Generuj kolejny nr
                        </button>
                      </div>
                    </div>

                    <div className="relative">
                      <input
                        id="project-code-input"
                        type="text"
                        required
                        disabled={Boolean(editingProject && !isAdminOrPm)}
                        value={projectCode}
                        onChange={(e) => setProjectCode(e.target.value.toUpperCase())}
                        maxLength={FIELD_LIMITS.key}
                        placeholder="np. 2026-1_A"
                        className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded px-3 py-2 text-xs font-mono font-bold uppercase tracking-wider text-slate-900 dark:text-white disabled:opacity-60"
                      />
                      <div className="absolute right-2.5 top-2.5">
                        {isCodeAvailable && isCodeFormatValid ? (
                          <span className="flex items-center gap-1 text-[11px] text-emerald-700 bg-emerald-100 px-1.5 py-0.5 rounded font-bold">
                            <Check className="w-3 h-3" aria-hidden="true" /> Wolny
                          </span>
                        ) : (
                          <span className="flex items-center gap-1 text-[11px] text-rose-700 bg-rose-100 px-1.5 py-0.5 rounded font-bold">
                            <X className="w-3 h-3" aria-hidden="true" /> Zajęty
                          </span>
                        )}
                      </div>
                    </div>
                  </>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="project-name-input" className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Nazwa pełna *
                  </label>
                  <input
                    id="project-name-input"
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={FIELD_LIMITS.name}
                    {...getFieldA11yProps('name', 'project-form-error')}
                    placeholder="np. Budynek Usługowo-Biurowy Kat. XIV"
                    className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded px-3 py-2 text-xs text-slate-900 dark:text-white"
                  />
                </div>

                <div>
                  <label htmlFor="project-short-name-input" className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Nazwa skrócona{' '}
                    <span className="font-normal text-slate-500 dark:text-slate-400">(opcjonalnie, do {SHORT_NAME_MAX} zn.)</span>
                  </label>
                  <input
                    id="project-short-name-input"
                    type="text"
                    value={shortName}
                    onChange={(e) => setShortName(e.target.value)}
                    maxLength={SHORT_NAME_MAX}
                    {...getFieldA11yProps('shortName', 'project-form-error')}
                    placeholder="np. Biurowiec XIV"
                    className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded px-3 py-2 text-xs text-slate-900 dark:text-white"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="project-type-select" className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Rodzaj projektu
                  </label>
                  <select
                    id="project-type-select"
                    value={typeId}
                    onChange={(e) => {
                      setTypeId(e.target.value);
                      setSubtypeId('');
                    }}
                    {...getFieldA11yProps('typeId', 'project-form-error')}
                    className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded px-3 py-2 text-xs text-slate-900 dark:text-white"
                  >
                    <option value="">-- Brak rodzaju --</option>
                    {activeProjectTypes.map((pt) => (
                      <option key={pt.id} value={pt.id}>
                        {pt.label}
                      </option>
                    ))}
                    {typeId && !activeProjectTypes.some((pt) => pt.id === typeId) && (
                      <option value={typeId}>
                        {resolveProjectType(typeId, projectTypes).label} (nieaktywny)
                      </option>
                    )}
                  </select>
                </div>

                <div>
                  <label htmlFor="project-subtype-select" className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Podrodzaj projektu
                  </label>
                  {(() => {
                    const selectedFormType = orderedProjectTypes.find((pt) => pt.id === typeId);
                    const activeFormSubtypes = getOrderedProjectSubtypes(selectedFormType, {
                      activeOnly: true,
                    });
                    const hasInactiveSelectedSub =
                      Boolean(subtypeId) && !activeFormSubtypes.some((s) => s.id === subtypeId);
                    const subDisabled =
                      !typeId || (activeFormSubtypes.length === 0 && !subtypeId);
                    return (
                      <select
                        id="project-subtype-select"
                        value={subtypeId}
                        disabled={subDisabled}
                        onChange={(e) => setSubtypeId(e.target.value)}
                        {...getFieldA11yProps('subtypeId', 'project-form-error')}
                        className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded px-3 py-2 text-xs text-slate-900 dark:text-white disabled:opacity-60"
                      >
                        <option value="">
                          {!typeId
                            ? '-- Najpierw wybierz rodzaj --'
                            : activeFormSubtypes.length === 0 && !subtypeId
                              ? '-- Brak zdefiniowanych podrodzajów --'
                              : '-- Brak podrodzaju --'}
                        </option>
                        {activeFormSubtypes.map((sub) => (
                          <option key={sub.id} value={sub.id}>
                            {sub.label}
                          </option>
                        ))}
                        {hasInactiveSelectedSub && (
                          <option value={subtypeId}>
                            {resolveProjectSubtype(typeId, subtypeId, projectTypes)?.label || subtypeId} (nieaktywny)
                          </option>
                        )}
                      </select>
                    );
                  })()}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="project-status-select" className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Stan projektu
                  </label>
                  <select
                    id="project-status-select"
                    value={status}
                    onChange={(e) => setStatus(e.target.value)}
                    {...getFieldA11yProps('status', 'project-form-error')}
                    className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded px-3 py-2 text-xs text-slate-900 dark:text-white"
                  >
                    {orderedStatuses.map((st) => (
                      <option key={st.id} value={st.id}>
                        {st.label}
                      </option>
                    ))}
                    {!orderedStatuses.some((st) => st.id === status) && status && (
                      <option value={status}>{status}</option>
                    )}
                  </select>
                  {status === 'waiting' && (
                    <p
                      data-testid="waiting-status-helper"
                      className="mt-1 text-[11px] text-purple-700 dark:text-purple-300 font-medium"
                    >
                      Czas projektu zacznie biec po przekroczeniu 1% postępu
                    </p>
                  )}
                </div>

                <div>
                  <label htmlFor="project-priority-select" className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                    Priorytet projektu
                  </label>
                  <select
                    id="project-priority-select"
                    value={priority}
                    onChange={(e) => setPriority(e.target.value)}
                    {...getFieldA11yProps('priority', 'project-form-error')}
                    className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded px-3 py-2 text-xs text-slate-900 dark:text-white"
                  >
                    {orderedPriorities.map((pr) => (
                      <option key={pr.id} value={pr.id}>
                        {pr.label}
                      </option>
                    ))}
                    {!orderedPriorities.some((pr) => pr.id === priority) && priority && (
                      <option value={priority}>{priority}</option>
                    )}
                  </select>
                </div>
              </div>

              <div>
                <label htmlFor="project-desc-input" className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Opis projektu</label>
                <textarea
                  id="project-desc-input"
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  maxLength={FIELD_LIMITS.description}
                  placeholder="Cel, zakres formalnoprawny, PZT, PAB, PT..."
                  className="w-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded px-3 py-2 text-xs text-slate-900 dark:text-white"
                />
              </div>

              {/* DANE ZAMAWIAJĄCEGO */}
              <div className="p-3 bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-800 dark:text-slate-200 text-[11px] uppercase tracking-wide flex items-center gap-1.5">
                    <Building2 className="w-3.5 h-3.5 text-sky-700 dark:text-sky-400" aria-hidden="true" />
                    <span>Zamawiający / Inwestor</span>
                  </span>
                  <span className="text-[10px] text-slate-600 dark:text-slate-400">
                    Wybór wyłącznie z bazy
                  </span>
                </div>

                <ClientCombobox
                  id="project-client-combobox"
                  label="Zamawiający"
                  clients={clients}
                  value={clientId}
                  kindFilter="all"
                  activeOnly={true}
                  allowClear
                  currentUser={currentUser}
                  onClientCreated={onClientCreated}
                  allLabel="Brak zamawiającego"
                  placeholder="Wyszukaj zamawiającego (nazwa, skrót, NIP)..."
                  onChange={(cid, selected) => {
                    setClientId(cid);
                    if (selected) {
                      setClientName(selected.name);
                      setClientContactPerson(selected.contactPerson || '');
                      setClientPhone(selected.phone || '');
                      setClientEmail(selected.email || '');
                      setClientNip(selected.nip || '');
                    } else {
                      setClientName('');
                      setClientContactPerson('');
                      setClientPhone('');
                      setClientEmail('');
                      setClientNip('');
                    }
                  }}
                />

                {clientId && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] pt-1">
                    <div className="p-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100">
                      <span className="block text-[10px] text-slate-600 dark:text-slate-400">NIP</span>
                      <span className="font-mono font-semibold">{clientNip || '—'}</span>
                    </div>
                    <div className="p-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100">
                      <span className="block text-[10px] text-slate-600 dark:text-slate-400">Osoba kontaktowa</span>
                      <span className="truncate block">{clientContactPerson || '—'}</span>
                    </div>
                    <div className="p-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100">
                      <span className="block text-[10px] text-slate-600 dark:text-slate-400">Telefon</span>
                      <span className="truncate block">{clientPhone || '—'}</span>
                    </div>
                    <div className="p-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100">
                      <span className="block text-[10px] text-slate-600 dark:text-slate-400">E-mail</span>
                      <span className="truncate block">{clientEmail || '—'}</span>
                    </div>
                  </div>
                )}
              </div>

              {/* LOKALIZACJA NA DYSKU / NAS */}
              <div className="p-3 bg-amber-50/50 dark:bg-amber-950/20 border border-amber-200/60 dark:border-amber-900/40 rounded-lg space-y-1.5">
                <label htmlFor="project-disk-path" className="font-semibold text-amber-900 dark:text-amber-200 block text-[11px] uppercase tracking-wide flex items-center gap-1.5">
                  <Folder className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400" aria-hidden="true" />
                  <span>Lokalizacja na dysku lokalnym lub serwerze NAS</span>
                </label>
                <input
                  id="project-disk-path"
                  type="text"
                  value={diskPath}
                  onChange={(e) => setDiskPath(e.target.value)}
                  placeholder="np. Z:\PROJEKTY\2026\2026-01-NordicTower lub /mnt/nas/projekty/..."
                  className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-white font-mono"
                />
              </div>

              {/* DURATION & DATES */}
              <div className="p-3 bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2">
                <span className="font-semibold text-slate-800 dark:text-slate-200 block text-[11px] uppercase tracking-wide">
                  Harmonogram i Czas trwania w dniach
                </span>

                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label htmlFor="project-start-date" className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Data startu *</label>
                    <input
                      id="project-start-date"
                      type="date"
                      required
                      value={startDate}
                      onChange={(e) => handleStartDateChange(e.target.value)}
                      className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-white font-mono"
                    />
                  </div>

                  <div>
                    <label htmlFor="project-duration-days" className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                      Czas trwania *
                    </label>
                    <div className="flex items-center">
                      <input
                        id="project-duration-days"
                        type="number"
                        min={1}
                        max={3650}
                        required
                        value={durationDays}
                        onChange={(e) => handleDurationDaysChange(Number(e.target.value))}
                        className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-white font-mono font-bold"
                      />
                      <span className="ml-1.5 font-mono text-slate-600 dark:text-slate-400">dni</span>
                    </div>
                  </div>

                  <div>
                    <label htmlFor="project-due-date" className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">Termin końcowy</label>
                    <input
                      id="project-due-date"
                      type="date"
                      required
                      value={dueDate}
                      onChange={(e) => handleDueDateChange(e.target.value)}
                      className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-white font-mono"
                    />
                  </div>
                </div>
              </div>

              {/* WARTOŚĆ PROJEKTU (KWOTA UMOWY GŁÓWNEJ) */}
              <div className="p-3 bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900/50 rounded-lg space-y-2">
                <span className="font-semibold text-emerald-950 dark:text-emerald-200 block text-[11px] uppercase tracking-wide flex items-center gap-1.5">
                  <DollarSign className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
                  <span>Wartość Projektu (kwota umowy głównej)</span>
                </span>
                <p className="text-[11px] text-emerald-800 dark:text-emerald-300">
                  Kwota ta uwzględniana jest jako podstawowy przychód w bilansie i rentowności projektu.
                </p>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <div>
                    <label htmlFor="project-value-net" className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">Kwota netto (PLN)</label>
                    <input
                      id="project-value-net"
                      type="number"
                      min="0"
                      step="0.01"
                      value={projectValueStr}
                      onChange={(e) => setProjectValueStr(e.target.value)}
                      {...getFieldA11yProps('projectValue', 'project-form-error')}
                      placeholder="0,00"
                      className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-white font-mono font-bold"
                    />
                  </div>
                  <div>
                    <label htmlFor="project-vat-rate" className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">Stawka VAT</label>
                    <select
                      id="project-vat-rate"
                      value={effectiveVatRate}
                      disabled={isSelectedCompanyVatExempt || isSubmittingForm}
                      onChange={(e) => setProjectVatRate(Number(e.target.value))}
                      {...getFieldA11yProps('projectVatRate', 'project-form-error')}
                      className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-white disabled:opacity-60"
                    >
                      {availableVatRates.map((v) => (
                        <option key={v.id} value={v.value ?? v.rate}>
                          {v.label}
                        </option>
                      ))}
                      {!availableVatRates.some((v) => (v.value ?? v.rate) === effectiveVatRate) && (
                        <option value={effectiveVatRate}>
                          {effectiveVatRate === 0 ? '0% (ZW)' : `${effectiveVatRate}%`}
                        </option>
                      )}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="project-value-gross" className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">Wartość brutto (PLN)</label>
                    <input
                      id="project-value-gross"
                      type="text"
                      disabled
                      placeholder="0,00 zł"
                      value={
                        hasValidProjectValue && parsedProjectValue !== null
                          ? `${formatMoney(calcGrossFromNet(parsedProjectValue, effectiveVatRate))} zł`
                          : ''
                      }
                      className="w-full bg-slate-100 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-700 dark:text-slate-300 font-mono font-bold"
                    />
                  </div>
                </div>
                {isSelectedCompanyVatExempt && (
                  <p className="text-[11px] text-amber-800 dark:text-amber-300">
                    Wybrana firma jest zwolniona z VAT — obowiązuje stawka 0% (ZW).
                  </p>
                )}
              </div>

              {/* Project Owner (uprawnienia finansowe) */}
              <div>
                <label htmlFor="project-owner-select" className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
                  Właściciel projektu (uprawnienia edycji finansów)
                </label>
                <select
                  id="project-owner-select"
                  value={ownerId}
                  onChange={(e) => setOwnerId(e.target.value)}
                  className="w-full bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-white"
                >
                  <option value="">Brak przypisanego właściciela (wszyscy kierownicy i administrator)</option>
                  {users
                    .filter((u) => u.role === 'admin' || u.role === 'project_manager')
                    .map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name} ({u.role === 'admin' ? 'Administrator' : 'Kierownik projektu'})
                      </option>
                    ))}
                </select>
              </div>

              {/* ELEMENTY DO ODBIORU */}
              <div
                id="project-deliverables-section"
                className="p-3 bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-800 dark:text-slate-200 text-[11px] uppercase tracking-wide flex items-center gap-1.5">
                    <PackageCheck className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" aria-hidden="true" />
                    <span>Elementy do odbioru ({deliverables.length}/{DELIVERABLE_LIMITS.maxItems})</span>
                  </span>
                  {deliverables.length > 0 && (
                    <span className="font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                      {getDeliverablesSummary(deliverables).label}
                    </span>
                  )}
                </div>

                {deliverables.length > 0 && (
                  <ul className="space-y-2" aria-label="Lista elementów do odbioru">
                    {deliverables.map((item, idx) => (
                      <li
                        key={item.id}
                        className="p-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 space-y-1.5"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <label className="inline-flex items-center gap-1.5 shrink-0 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={item.isDone}
                              aria-label={`Wykonano: ${item.name}`}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                setDeliverablesEditedManually(true);
                                setDeliverables((prev) =>
                                  prev.map((d, i) =>
                                    i === idx
                                      ? {
                                          ...d,
                                          isDone: checked,
                                          ...(checked
                                            ? {
                                                doneAt: d.doneAt || new Date().toISOString(),
                                                doneBy: d.doneBy || currentUser.name,
                                              }
                                            : { doneAt: undefined, doneBy: undefined }),
                                        }
                                      : d
                                  )
                                );
                              }}
                              className="rounded border-slate-400 dark:border-slate-600 text-emerald-700 focus:ring-emerald-600"
                            />
                            <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                              Wykonano
                            </span>
                          </label>

                          <input
                            type="text"
                            aria-label={`Nazwa elementu ${idx + 1}`}
                            value={item.name}
                            maxLength={DELIVERABLE_LIMITS.nameMax}
                            onChange={(e) => {
                              setDeliverablesEditedManually(true);
                              const val = e.target.value;
                              setDeliverables((prev) =>
                                prev.map((d, i) => (i === idx ? { ...d, name: val } : d))
                              );
                            }}
                            className={`flex-1 min-w-[160px] border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 rounded px-2 py-1 text-xs ${
                              item.isDone
                                ? 'line-through text-slate-500 dark:text-slate-400'
                                : 'text-slate-900 dark:text-white'
                            }`}
                          />

                          <input
                            type="number"
                            aria-label={`Liczba egzemplarzy dla ${item.name}`}
                            min={DELIVERABLE_LIMITS.copiesMin}
                            max={DELIVERABLE_LIMITS.copiesMax}
                            value={item.copies}
                            onChange={(e) => {
                              setDeliverablesEditedManually(true);
                              const parsed = Number(e.target.value);
                              setDeliverables((prev) =>
                                prev.map((d, i) =>
                                  i === idx
                                    ? {
                                        ...d,
                                        copies: Number.isInteger(parsed)
                                          ? Math.min(
                                              DELIVERABLE_LIMITS.copiesMax,
                                              Math.max(DELIVERABLE_LIMITS.copiesMin, parsed)
                                            )
                                          : DELIVERABLE_LIMITS.defaultCopies,
                                      }
                                    : d
                                )
                              );
                            }}
                            className="w-16 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 rounded px-2 py-1 text-xs font-mono text-slate-900 dark:text-white"
                          />

                          <input
                            type="text"
                            aria-label={`Jednostka dla ${item.name}`}
                            value={item.unit}
                            maxLength={DELIVERABLE_LIMITS.unitMax}
                            onChange={(e) => {
                              setDeliverablesEditedManually(true);
                              const val = e.target.value;
                              setDeliverables((prev) =>
                                prev.map((d, i) => (i === idx ? { ...d, unit: val } : d))
                              );
                            }}
                            className="w-16 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 rounded px-2 py-1 text-xs text-slate-900 dark:text-white"
                          />

                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => handleMoveFormDeliverable(idx, -1)}
                              aria-label={`Przesuń element "${item.name}" w górę`}
                              className="p-1 rounded border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                            >
                              <ArrowUp className="w-3 h-3" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === deliverables.length - 1}
                              onClick={() => handleMoveFormDeliverable(idx, 1)}
                              aria-label={`Przesuń element "${item.name}" w dół`}
                              className="p-1 rounded border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                            >
                              <ArrowDown className="w-3 h-3" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setDeliverablesEditedManually(true);
                                setDeliverables((prev) => prev.filter((_, i) => i !== idx));
                              }}
                              aria-label={`Usuń element "${item.name}"`}
                              className="p-1 rounded border border-rose-200 dark:border-rose-900/50 text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/50"
                            >
                              <Trash2 className="w-3 h-3" aria-hidden="true" />
                            </button>
                          </div>
                        </div>

                        {item.isDone && (item.doneAt || item.doneBy) && (
                          <div className="text-[10px] text-emerald-700 dark:text-emerald-300 pl-1">
                            Wykonano
                            {item.doneAt ? `: ${new Date(item.doneAt).toLocaleString('pl-PL')}` : ''}
                            {item.doneBy ? ` · ${item.doneBy}` : ''}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 pt-1">
                  <input
                    id="new-deliverable-name"
                    type="text"
                    aria-label="Nazwa nowego elementu do odbioru"
                    value={newDelName}
                    maxLength={DELIVERABLE_LIMITS.nameMax}
                    onChange={(e) => setNewDelName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddFormDeliverable();
                      }
                    }}
                    placeholder="Nazwa elementu do odbioru (np. Projekt architektoniczno-budowlany)"
                    className="sm:col-span-6 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded px-2.5 py-1.5 text-xs text-slate-900 dark:text-white"
                  />
                  <input
                    id="new-deliverable-copies"
                    type="number"
                    aria-label="Liczba egzemplarzy nowego elementu"
                    min={DELIVERABLE_LIMITS.copiesMin}
                    max={DELIVERABLE_LIMITS.copiesMax}
                    value={newDelCopies}
                    onChange={(e) => setNewDelCopies(Number(e.target.value))}
                    className="sm:col-span-2 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded px-2 py-1.5 text-xs font-mono text-slate-900 dark:text-white"
                  />
                  <input
                    id="new-deliverable-unit"
                    type="text"
                    aria-label="Jednostka nowego elementu"
                    value={newDelUnit}
                    maxLength={DELIVERABLE_LIMITS.unitMax}
                    onChange={(e) => setNewDelUnit(e.target.value)}
                    placeholder="egz."
                    className="sm:col-span-2 border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 rounded px-2 py-1.5 text-xs text-slate-900 dark:text-white"
                  />
                  <button
                    type="button"
                    onClick={handleAddFormDeliverable}
                    className="sm:col-span-2 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded bg-sky-700 hover:bg-sky-600 text-white font-semibold text-xs transition-colors"
                  >
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Dodaj</span>
                  </button>
                </div>
                {delDraftError && (
                  <p role="alert" className="text-[11px] font-semibold text-rose-700 dark:text-rose-400">
                    {delDraftError}
                  </p>
                )}
              </div>

              {/* Members */}
              <div>
                <span id="project-members-label" className="block font-semibold text-slate-700 dark:text-slate-300 mb-2">
                  Projektanci przypisani do zespołu:
                </span>
                <div role="group" aria-labelledby="project-members-label" className="grid grid-cols-2 gap-2">
                  {users.map((u) => {
                    const isSelected = selectedMemberIds.includes(u.id);
                    return (
                      <button
                        type="button"
                        key={u.id}
                        aria-pressed={isSelected}
                        onClick={() => toggleMember(u.id)}
                        className={`p-2 rounded border cursor-pointer flex items-center gap-2 text-left transition-colors ${
                          isSelected
                            ? 'bg-sky-50 dark:bg-sky-950/50 border-sky-300 dark:border-sky-700 text-sky-900 dark:text-sky-200'
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        <div className="w-5 h-5 rounded-full bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300 text-[10px] font-bold flex items-center justify-center shrink-0">
                          {u.initials}
                        </div>
                        <span className="text-xs truncate">{u.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex justify-end gap-2">
                <button
                  ref={formCancelRef}
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2 border border-slate-200 dark:border-slate-700 rounded text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Anuluj
                </button>
                <button
                  type="submit"
                  disabled={!isFormValid || isSubmittingForm}
                  className="bg-sky-700 hover:bg-sky-600 disabled:opacity-50 text-white font-semibold px-4 py-2 rounded shadow-xs"
                >
                  {isSubmittingForm
                    ? 'Zapisywanie...'
                    : editingProject
                    ? 'Zapisz zmiany w projekcie'
                    : 'Zarejestruj projekt'}
                </button>
              </div>
            </form>
          </div>
          <DiscardChangesModal
            isOpen={isProjectDiscardOpen}
            onCancel={cancelProjectDiscard}
            onConfirm={confirmProjectDiscard}
          />
        </div>
      )}

      {isTemplateManagerOpen && (
        <Suspense fallback={null}>
          <AdminTemplateManagerModal
            isOpen={isTemplateManagerOpen}
            onClose={() => setIsTemplateManagerOpen(false)}
            onSelectTemplateToCreate={(tpl) => {
              applyLoadedTemplateDetail(tpl);
              setSelectedTemplateId(tpl.id);
              latestTemplateIdRef.current = tpl.id;
              setName(tpl.name);
              setTypeId(tpl.typeId || '');
              setSubtypeId('');
              setDescription(tpl.description);
              setPriority(tpl.defaultPriority);
              setDurationDays(tpl.defaultDurationDays);
              setDueDate(calculateDueDate(startDate, tpl.defaultDurationDays));
              if (tpl.defaultBudget) setBudget(tpl.defaultBudget);
            }}
          />
        </Suspense>
      )}
    </>
  );
};
