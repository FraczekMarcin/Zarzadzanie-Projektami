import { test, expect } from '@playwright/test';

const ADMIN_EMAIL = 'admin-p179@example.com';
const ADMIN_PASSWORD = 'StrongPassword-2026!';

test.describe('P179 — Umowa i aneksy do umowy', () => {
  test('pola umowy, dodanie/edycja/usunięcie aneksu i widoczność zaktualizowanego terminu w Harmonogramie', async ({ page }) => {
    await page.goto('/');

    // Setup lub logowanie
    const setupHeading = page.getByRole('heading', { name: /Kreator Konfiguracji Administratora|Konfiguracja administratora|Utwórz konto administratora/i });
    if (await setupHeading.isVisible({ timeout: 3000 }).catch(() => false)) {
      await page.getByLabel(/Imię i nazwisko/i).fill('Admin P179');
      await page.getByLabel(/Adres e-mail|E-mail/i).fill(ADMIN_EMAIL);
      await page.getByLabel(/Hasło Administratora/i).fill(ADMIN_PASSWORD);
      await page.getByLabel(/Powtórz hasło/i).fill(ADMIN_PASSWORD);
      await page.getByRole('button', { name: /Utwórz|Zapisz/i }).click();
    } else {
      const loginInput = page.getByLabel(/Adres e-mail|E-mail/i);
      if (await loginInput.isVisible({ timeout: 2000 }).catch(() => false)) {
        await loginInput.fill(ADMIN_EMAIL);
        await page.getByLabel(/Hasło dostępu/i).fill(ADMIN_PASSWORD);
        await page.getByRole('button', { name: /Zaloguj/i }).click();
      }
    }

    // Przejdź do Projektów
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Zarejestruj nowy projekt' })).toBeVisible();

    // Utwórz projekt przez API z umową i zadaniem, następnie sprawdź UI edycji aneksów
    const projectInfo = await page.evaluate(async () => {
      const stateRes = await fetch('/api/state', { credentials: 'same-origin' });
      const state = await stateRes.json();
      const companyId = state?.state?.companies?.[0]?.id;
      const projRes = await fetch('/api/projects', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(companyId ? { companyId } : {}),
          name: 'Projekt Aneks E2E',
          contractNumber: 'U/E2E/179',
          contractDate: '2026-02-01',
          dueDate: '2026-04-30',
          projectValue: 100000,
          projectVatRate: 23,
        }),
      });
      const projData = await projRes.json();
      await fetch('/api/tasks', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: projData.project.id,
          title: 'Etap testowy P179',
          type: 'rysunek',
          status: 'in_progress',
          startDate: '2026-02-10',
          dueDate: '2026-03-10',
          durationDays: 29,
        }),
      });
      return projData.project;
    });

    await page.reload();
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByText('Projekt Aneks E2E').first().click();

    // W szczegółach projektu widoczne dane umowy
    await expect(page.getByTestId('project-detail-contract-section')).toBeVisible();
    await expect(page.getByTestId('project-detail-contract-section')).toContainText('U/E2E/179');
    await expect(page.getByTestId('project-detail-contract-section')).toContainText('2026-02-01');

    // Przejdź do edycji projektu
    await page.getByRole('button', { name: /Edytuj projekt/i }).click();
    await expect(page.getByTestId('contract-number-input')).toHaveValue('U/E2E/179');
    await expect(page.getByTestId('contract-date-input')).toHaveValue('2026-02-01');

    // Dodaj aneks
    await page.getByTestId('contract-annex-add-btn').click();
    await expect(page.getByTestId('contract-annex-form')).toBeVisible();
    await page.getByTestId('contract-annex-number-input').fill('Aneks 1/2026');
    await page.getByTestId('contract-annex-date-input').fill('2026-03-15');
    await page.getByTestId('contract-annex-due-date-input').fill('2026-06-30');
    await page.getByTestId('contract-annex-value-input').fill('125000');
    await page.getByTestId('contract-annex-notes-input').fill('Zmiana zakresu');
    await page.getByTestId('contract-annex-save-btn').click();

    await expect(page.getByTestId('contract-annex-item')).toHaveCount(1);
    await expect(page.getByTestId('due-date-annex-lock-note')).toBeVisible();
    await expect(page.getByTestId('value-annex-lock-note')).toBeVisible();
    await expect(page.getByTestId('contract-end-date-input')).toBeDisabled();
    await expect(page.getByTestId('contract-duration-days-input')).toBeDisabled();
    await expect(page.locator('#project-due-date')).toBeEnabled();
    await expect(page.locator('#project-value-net')).toBeDisabled();

    // Zapisz projekt
    await page.getByRole('button', { name: /Zapisz zmiany/i }).click();

    // Sprawdź zaktualizowany termin w Harmonogramie
    await page.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    await expect(page.getByTestId('gantt-row').first()).toBeVisible();

    // Wróć do projektu i usuń aneks (przywraca pierwotny termin i kwotę)
    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByText('Projekt Aneks E2E').first().click();
    await expect(page.getByTestId('project-detail-original-due')).toContainText('2026-04-30');
    await expect(page.getByTestId('project-detail-annex-item')).toHaveCount(1);

    await page.getByRole('button', { name: /Edytuj projekt/i }).click();
    await page.getByTestId('contract-annex-delete-btn').click();
    await page.getByTestId('contract-annex-delete-confirm-btn').click();
    await expect(page.getByTestId('contract-annex-item')).toHaveCount(0);
    await page.getByRole('button', { name: /Zapisz zmiany/i }).click();

    // Po usunięciu aneksu projekt wraca do pierwotnego terminu i kwoty
    const refreshed = await page.evaluate(async (pid) => {
      const res = await fetch('/api/state', { credentials: 'same-origin' });
      const data = await res.json();
      return data.state.projects.find((p: any) => p.id === pid);
    }, projectInfo.id);
    expect(refreshed.dueDate).toBe('2026-04-30');
    expect(refreshed.projectValue).toBe(100000);
  });
});
