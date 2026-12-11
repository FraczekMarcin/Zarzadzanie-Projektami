import { describe, expect, it } from 'vitest';
import {
  getBackupStatusVariant,
  getVersionStatusVariant,
  resolveHeaderStatusVariants,
} from '../utils/headerStatusIndicators';

describe('headerStatusIndicators — wybór wariantu kompaktowego/pełnego dla statusu kopii i wersji', () => {
  it('przypadek 1: kopia aktualna (OK) i brak aktualizacji (wersja OK) -> oba przyciski kompaktowe', () => {
    expect(getBackupStatusVariant(true)).toBe('compact');
    expect(getVersionStatusVariant(false)).toBe('compact');
    expect(
      resolveHeaderStatusVariants({ isBackupActive: true, hasUpdateAvailable: false })
    ).toEqual({
      backup: 'compact',
      version: 'compact',
    });
  });

  it('przypadek 2: kopia nieaktualna/brak i wersja aktualna (OK) -> kopia pełna, wersja kompaktowa', () => {
    expect(getBackupStatusVariant(false)).toBe('full');
    expect(getVersionStatusVariant(false)).toBe('compact');
    expect(
      resolveHeaderStatusVariants({ isBackupActive: false, hasUpdateAvailable: false })
    ).toEqual({
      backup: 'full',
      version: 'compact',
    });
  });

  it('przypadek 3: kopia aktualna (OK) i dostępna nowa wersja -> kopia kompaktowa, wersja pełna', () => {
    expect(getBackupStatusVariant(true)).toBe('compact');
    expect(getVersionStatusVariant(true)).toBe('full');
    expect(
      resolveHeaderStatusVariants({ isBackupActive: true, hasUpdateAvailable: true })
    ).toEqual({
      backup: 'compact',
      version: 'full',
    });
  });

  it('przypadek 4: kopia nieaktualna/brak i dostępna nowa wersja -> oba przyciski pełne', () => {
    expect(getBackupStatusVariant(false)).toBe('full');
    expect(getVersionStatusVariant(true)).toBe('full');
    expect(
      resolveHeaderStatusVariants({ isBackupActive: false, hasUpdateAvailable: true })
    ).toEqual({
      backup: 'full',
      version: 'full',
    });
  });
});
