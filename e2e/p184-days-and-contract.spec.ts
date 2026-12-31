import { test, expect } from '@playwright/test';

const ADMIN_EMAIL = 'admin-p184@example.com';
const ADMIN_PASSWORD = 'StrongPassword-2026!';

test.describe('P184 — Dni zamiast godzin, umowa z czasem trwania i rozdzielenie terminu harmonogramu', () => {
  test('nowe zadanie z czasem trwania (dni), umowa z czasem trwania oraz aneks i rozdzielenie terminu', async ({ page }) => {
    await page.goto('/');

    const setupHeading = page.getByRole('heading', { name: /Konfiguracja administratora|Utwórz konto administratora/i });
    if (await setupHeading.isVisible({ timeout: 3000 }).catch(() => false)) {
      await page.getByLabel(/Imię i nazwisko/i).fill('Admin P184');
      await page.getByLabel(/E-mail/i).fill(ADMIN_EMAIL);
      await page.getByLabel(/Hasło/i).first().fill(ADMIN_PASSWORD);
      await page.getByRole('button', { name: /Utwórz|Zapisz/i }).click();
    } else {
      const loginInput = page.getByLabel(/E-mail/i);
      if (await loginInput.isVisible({ timeout: 2000 }).catch(() => false)) {
        await loginInput.fill(ADMIN_EMAIL);
        await page.getByLabel(/Hasło/i).fill(ADMIN_PASSWORD);
        await page.getByRole('button', { name: /Zaloguj/i }).click();
      }
    }

    // 1. Utwórz zamawiającego (wymagany od P128) i projekt przez formularz podając datę umowy i czas trwania umowy w dniach
    const createClientRes = await page.request.post('/api/clients', {
      data: { name: 'Klient P184 E2E', kind: 'public' },
    });
    expect(createClientRes.status()).toBe(201);

    await page.getByRole('button', { name: 'Projekty', exact: true }).click();
    await page.getByRole('button', { name: 'Zarejestruj nowy projekt' }).click();
    const projectDialog = page.getByRole('dialog', { name: /Rejestracja Nowego Projektu/i });

    await projectDialog.locator('#project-name-input').fill('Projekt P184 E2E');
    await projectDialog.locator('#project-client-combobox').click();
    await projectDialog.locator('#project-client-combobox').fill('Klient P184 E2E');
    await projectDialog.getByRole('option', { name: /Klient P184 E2E/i }).click();
    await projectDialog.getByTestId('contract-number-input').fill('U/E2E/184');
    await projectDialog.getByTestId('contract-date-input').fill('2026-03-01');
    await projectDialog.getByTestId('contract-duration-days-input').fill('30');

    await expect(projectDialog.getByTestId('contract-end-date-input')).toHaveValue('2026-03-31');
    await expect(projectDialog.getByTestId('project-due-date-input')).toHaveValue('2026-03-31');

    await projectDialog.getByRole('button', { name: 'Zarejestruj projekt' }).click();
    await expect(page.getByText('Projekt P184 E2E').first()).toBeVisible();

    // 2. Dodaj aneks podając nowy czas trwania umowy w dniach i rozdziel termin harmonogramu
    await page.getByText('Projekt P184 E2E').first().click();
    await page.getByRole('button', { name: /Edytuj projekt/i }).click();

    await page.getByTestId('contract-annex-add-btn').click();
    await page.getByTestId('contract-annex-number-input').fill('Aneks 1/184');
    await page.getByTestId('contract-annex-date-input').fill('2026-03-10');
    await page.getByTestId('contract-annex-duration-input').fill('60');
    await expect(page.getByTestId('contract-annex-due-date-input')).toHaveValue('2026-04-30');
    await page.getByTestId('contract-annex-save-btn').click();

    await expect(page.getByTestId('contract-end-date-input')).toHaveValue('2026-04-30');
    await expect(page.getByTestId('project-due-date-input')).toHaveValue('2026-04-30');

    // Rozdzielenie terminu harmonogramu od terminu z umowy
    await page.getByTestId('project-due-date-input').fill('2026-05-15');
    await expect(page.getByTestId('restore-due-from-contract-btn')).toBeVisible();
    await page.getByRole('button', { name: /Zapisz zmiany/i }).click();

    // W szczegółach projektu widać oba terminy
    await page.getByText('Projekt P184 E2E').first().click();
    await expect(page.getByTestId('project-detail-contract-vs-schedule')).toBeVisible();
    await expect(page.getByTestId('project-detail-contract-end-date')).toContainText('2026-04-30');
    await expect(page.getByTestId('project-detail-schedule-end-date')).toContainText('2026-05-15');

    // 3. Nowe zadanie: domyślna data startu = data umowy, pusty czas trwania, brak godzin w formularzu
    await page.getByRole('button', { name: 'Harmonogram Gantta', exact: true }).click();
    await page.getByRole('button', { name: /Nowe zadanie/i }).first().click();

    await expect(page.getByTestId('task-duration-input')).toHaveValue('');
    await expect(page.getByTestId('task-due-date-input')).toHaveValue('');
    await expect(page.getByLabel(/Szacowane godziny/i)).toHaveCount(0);

    await page.getByLabel(/Tytuł zadania/i).fill('Zadanie dniowe E2E');
    await page.getByTestId('task-duration-input').fill('5');
    await expect(page.getByTestId('task-due-date-input')).not.toHaveValue('');

    // Ustawienie 0 dni ustawia termin równy dacie rozpoczęcia
    await page.getByTestId('task-duration-input').fill('0');
    const dueAfterZero = await page.getByTestId('task-due-date-input').inputValue();
    await page.getByTestId('task-duration-input').fill('5');
    const dueAfterFive = await page.getByTestId('task-due-date-input').inputValue();
    expect(dueAfterFive).not.toBe(dueAfterZero);

    await page.getByRole('button', { name: /Dodaj zadanie|Utwórz zadanie/i }).click();
    await expect(page.getByText('Zadanie dniowe E2E').first()).toBeVisible();
  });
});
