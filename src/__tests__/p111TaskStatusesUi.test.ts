import { afterEach, describe, expect, it, vi } from 'vitest';
import { getTaskStatusBorderClass } from '../utils/taskMeta';
import { saveVariablesToServer } from '../utils/variableSettings';

describe('P111: UI helpers dla stanów zadań', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('zwraca klasy obramowania nagłówka Kanban dla wszystkich kolorów palety', () => {
    expect(getTaskStatusBorderClass('sky')).toBe('border-sky-500');
    expect(getTaskStatusBorderClass('emerald')).toBe('border-emerald-500');
    expect(getTaskStatusBorderClass('amber')).toBe('border-amber-500');
    expect(getTaskStatusBorderClass('orange')).toBe('border-orange-500');
    expect(getTaskStatusBorderClass('rose')).toBe('border-rose-500');
    expect(getTaskStatusBorderClass('indigo')).toBe('border-indigo-500');
    expect(getTaskStatusBorderClass('purple')).toBe('border-purple-500');
    expect(getTaskStatusBorderClass('slate')).toContain('border-slate-400');
  });

  it('saveVariablesToServer przekazuje tasksCount oraz inUseTasks przy błędzie 409', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: 'Nie można usunąć stanu „Do akceptacji”, ponieważ jest przypisany do 2 zadań.',
          field: 'taskStatuses',
          tasksCount: 2,
          inUseTasks: [{ id: 't1', code: 'T-1', title: 'Zadanie 1' }],
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const result = await saveVariablesToServer({ taskStatuses: [] });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(409);
    expect(result.field).toBe('taskStatuses');
    expect(result.tasksCount).toBe(2);
    expect(result.inUseTasks).toHaveLength(1);
    expect(result.error).toContain('Do akceptacji');
  });
});
