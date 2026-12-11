export type HeaderStatusVariant = 'compact' | 'full';

export interface HeaderStatusVariants {
  backup: HeaderStatusVariant;
  version: HeaderStatusVariant;
}

export function getBackupStatusVariant(isBackupActive: boolean): HeaderStatusVariant {
  return isBackupActive ? 'compact' : 'full';
}

export function getVersionStatusVariant(hasUpdateAvailable: boolean): HeaderStatusVariant {
  return hasUpdateAvailable ? 'full' : 'compact';
}

export function resolveHeaderStatusVariants(params: {
  isBackupActive: boolean;
  hasUpdateAvailable: boolean;
}): HeaderStatusVariants {
  return {
    backup: getBackupStatusVariant(params.isBackupActive),
    version: getVersionStatusVariant(params.hasUpdateAvailable),
  };
}
