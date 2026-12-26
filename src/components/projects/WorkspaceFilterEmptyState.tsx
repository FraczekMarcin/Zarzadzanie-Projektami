import React from 'react';
import { FilterX } from 'lucide-react';

export interface WorkspaceFilterEmptyStateProps {
  message: string;
  onResetFilters?: () => void;
  resetLabel?: string;
  compact?: boolean;
  testId?: string;
}

export const WorkspaceFilterEmptyState: React.FC<WorkspaceFilterEmptyStateProps> = ({
  message,
  onResetFilters,
  resetLabel = 'Pokaż wszystkie',
  compact = false,
  testId = 'workspace-filter-empty-state',
}) => {
  return (
    <div
      data-testid={testId}
      className={`flex flex-col items-center justify-center gap-2.5 text-center ${
        compact ? 'py-4 px-3 text-xs' : 'py-8 px-4 text-xs'
      }`}
    >
      <FilterX
        className="w-5 h-5 text-slate-400 dark:text-slate-500"
        aria-hidden="true"
      />
      <p className="text-slate-700 dark:text-slate-300 font-medium max-w-md">
        {message}
      </p>
      {onResetFilters && (
        <button
          type="button"
          data-testid={`${testId}-reset`}
          onClick={onResetFilters}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-700 hover:bg-sky-800 text-white text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-600"
        >
          <span>{resetLabel}</span>
        </button>
      )}
    </div>
  );
};

export default WorkspaceFilterEmptyState;
