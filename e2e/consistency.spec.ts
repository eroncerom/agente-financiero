import { test, expect, Page } from '@playwright/test';

function parseMoney(raw: string | null | undefined): number {
  if (!raw) return NaN;
  const cleaned = raw.replace(/[^0-9.,-]/g, '').replace(',', '.');
  return Number.parseFloat(cleaned);
}

function attachRuntimeGuards(page: Page) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const server5xx: string[] = [];

  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (!text.includes('favicon.ico')) {
        consoleErrors.push(text);
      }
    }
  });

  page.on('response', (res) => {
    if (res.url().includes('/api/') && res.status() >= 500) {
      server5xx.push(`${res.status()} ${res.url()}`);
    }
  });

  return {
    assertClean() {
      expect(pageErrors, `Excepciones JS no capturadas: ${pageErrors.join(' | ')}`).toEqual([]);
      expect(consoleErrors, `Errores en console.error: ${consoleErrors.join(' | ')}`).toEqual([]);
      expect(server5xx, `Respuestas HTTP 5xx en /api/*: ${server5xx.join(' | ')}`).toEqual([]);
    }
  };
}

async function assertNoInvalidTokensInVisibleText(page: Page) {
  const bodyText = await page.locator('body').innerText();
  expect(bodyText).not.toMatch(/\bNaN\b/);
  expect(bodyText).not.toMatch(/\bundefined\b/);
}

test.describe('Capa 3 — Suite E2E de Consistencia UI y Valoración en Navegador Real', () => {
  test('1. Arranque limpio del Dashboard (3 columnas, 0 console.error, 0 HTTP 5xx, 0 NaN)', async ({ page }) => {
    const guards = attachRuntimeGuards(page);
    await page.goto('/');

    await expect(page.getByText('Terminal de Inversiones & Decisiones')).toBeVisible();
    await expect(page.getByTestId('hero-card')).toBeVisible();
    await expect(page.getByTestId('hero-card-price')).toBeVisible();
    await expect(page.getByTestId('hero-card-fair-value')).toBeVisible();

    const heroPrice = parseMoney(await page.getByTestId('hero-card-price').innerText());
    const heroFv = parseMoney(await page.getByTestId('hero-card-fair-value').innerText());
    expect(heroPrice).toBeGreaterThan(0);
    expect(heroFv).toBeGreaterThan(0);

    await assertNoInvalidTokensInVisibleText(page);
    guards.assertClean();
  });

  test('2. Consistencia Detalle -> Añadir Compra en USD (GDDY) y EUR (SAN.MC)', async ({ page }) => {
    const guards = attachRuntimeGuards(page);
    await page.goto('/');
    await expect(page.getByTestId('hero-card')).toBeVisible();

    const searchInput = page.getByPlaceholder('Buscar activo (ej. AAPL, NVDA, TSLA, SAN.MC)...');

    for (const caso of [
      { ticker: 'GDDY', expectedCurr: 'USD', expectedSym: '$' },
      { ticker: 'SAN.MC', expectedCurr: 'EUR', expectedSym: '€' }
    ]) {
      await searchInput.fill(caso.ticker);
      await searchInput.press('Enter');

      const auditBtn = page.getByRole('button', { name: /Solicitar Auditoría Completa/i });
      await expect(auditBtn).toBeVisible();
      await auditBtn.click();

      const detailPriceEl = page.getByTestId('detail-modal-price');
      await expect(detailPriceEl).toBeVisible({ timeout: 25_000 });
      // Esperar breve estabilización si el gráfico publica precio en vivo
      await page.waitForTimeout(800);

      const detailPriceText = (await detailPriceEl.innerText()).trim();
      expect(detailPriceText.startsWith(caso.expectedSym)).toBe(true);
      const detailPrice = parseMoney(detailPriceText);
      expect(detailPrice).toBeGreaterThan(0);

      await page.getByTestId('detail-modal-buy-btn').click();

      const priceInput = page.getByTestId('add-trade-price-input').first();
      await expect(priceInput).toBeVisible();
      await expect(page.getByTestId('add-trade-live-verified-badge').first()).toBeVisible({ timeout: 15_000 });

      const currAttr = await page.getByTestId('add-trade-currency-selector').getAttribute('data-currency');
      expect(currAttr).toBe(caso.expectedCurr);

      const buyModalPrice = Number.parseFloat(await priceInput.inputValue());
      expect(buyModalPrice).toBeGreaterThan(0);

      const relDiff = Math.abs(buyModalPrice - detailPrice) / detailPrice;
      expect(
        relDiff,
        `Discrepancia de precio en ${caso.ticker}: detalle=${detailPrice} vs compra=${buyModalPrice}`
      ).toBeLessThan(0.015);

      await assertNoInvalidTokensInVisibleText(page);

      // Cerrar modal de compra y modal de detalle
      await page.getByRole('button', { name: 'Cancelar' }).click();
      await page.keyboard.press('Escape');
    }

    guards.assertClean();
  });

  test('3. Consistencia Hero Card -> 11 Modelos de Valoración -> Filtro Value', async ({ page }) => {
    const guards = attachRuntimeGuards(page);
    await page.goto('/');
    await expect(page.getByTestId('hero-card')).toBeVisible();

    const heroPrice = parseMoney(await page.getByTestId('hero-card-price').innerText());
    const heroFv = parseMoney(await page.getByTestId('hero-card-fair-value').innerText());
    expect(heroPrice).toBeGreaterThan(0);
    expect(heroFv).toBeGreaterThan(0);

    await page.getByTestId('hero-card-models-btn').click();
    const modalFvEl = page.getByTestId('valuation-modal-fair-value');
    const modalPriceEl = page.getByTestId('valuation-modal-price');
    await expect(modalFvEl).toBeVisible();
    await expect(modalPriceEl).toBeVisible();

    const modalFv = parseMoney(await modalFvEl.innerText());
    const modalPrice = parseMoney(await modalPriceEl.innerText());

    expect(Math.abs(modalFv - heroFv)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(modalPrice - heroPrice) / heroPrice).toBeLessThan(0.015);
    await assertNoInvalidTokensInVisibleText(page);

    await page.keyboard.press('Escape');
    await expect(modalFvEl).toBeHidden();

    await page.getByTestId('hero-card-value-filter-btn').click();
    await expect(page.getByText(/1\. Filtro de Modelo de Negocio/i)).toBeVisible();
    await assertNoInvalidTokensInVisibleText(page);

    await page.keyboard.press('Escape');
    guards.assertClean();
  });

  test('4. Buscador Global -> Auditoría en Pilar Central de ADR (SONY) y Post-IPO (SPCX)', async ({ page }) => {
    const guards = attachRuntimeGuards(page);
    await page.goto('/');
    await expect(page.getByTestId('hero-card')).toBeVisible();

    const searchInput = page.getByPlaceholder('Buscar activo (ej. AAPL, NVDA, TSLA, SAN.MC)...');

    for (const caso of [
      { ticker: 'SONY', minRatio: 0.30, maxRatio: 2.50 },
      { ticker: 'SPCX', minRatio: 0.65, maxRatio: 1.65 }
    ]) {
      await searchInput.fill(caso.ticker);
      await searchInput.press('Enter');

      const centralBtn = page.getByRole('button', { name: /Auditar en Pilar Central/i });
      await expect(centralBtn).toBeVisible();
      await centralBtn.click();

      await expect(page.getByTestId('hero-card')).toContainText(caso.ticker, { timeout: 25_000 });

      const p0 = parseMoney(await page.getByTestId('hero-card-price').innerText());
      const fv = parseMoney(await page.getByTestId('hero-card-fair-value').innerText());
      expect(p0).toBeGreaterThan(0);
      expect(fv).toBeGreaterThan(0);

      const ratio = fv / p0;
      expect(ratio, `${caso.ticker} FV/P0 fuera de rango: FV=${fv}, P0=${p0}`).toBeGreaterThanOrEqual(caso.minRatio);
      expect(ratio, `${caso.ticker} FV/P0 fuera de rango: FV=${fv}, P0=${p0}`).toBeLessThanOrEqual(caso.maxRatio);

      await assertNoInvalidTokensInVisibleText(page);
    }

    guards.assertClean();
  });

  test('5. Seguimiento (Watchlist) -> Análisis Técnico y Conmutación Modo Día / Modo Noche', async ({ page }) => {
    const guards = attachRuntimeGuards(page);
    await page.goto('/');
    await expect(page.getByTestId('hero-card')).toBeVisible();

    // Conmutar Modo Día y volver a Modo Noche
    const dayBtn = page.getByRole('button', { name: /Modo Día/i });
    await expect(dayBtn).toBeVisible();
    await dayBtn.click();
    await expect(page.locator('html')).toHaveClass(/theme-light/);

    const nightBtn = page.getByRole('button', { name: /Modo Noche/i });
    await expect(nightBtn).toBeVisible();
    await nightBtn.click();
    await expect(page.locator('html')).not.toHaveClass(/theme-light/);

    // Abrir pestaña Seguimiento y lanzar Análisis Técnico si hay activos en seguimiento
    const watchlistTab = page.getByRole('button', { name: /Seguimiento \(/i });
    await watchlistTab.click();
    await expect(page.getByText('Empresas en Seguimiento')).toBeVisible();

    const firstWatchlistItem = page.locator('[data-testid^="watchlist-item-"]').first();
    if ((await firstWatchlistItem.count()) > 0) {
      await firstWatchlistItem.click();
      await expect(page.getByText(/RSI/i).first()).toBeVisible({ timeout: 20_000 });
      await assertNoInvalidTokensInVisibleText(page);
      await page.keyboard.press('Escape');
    }

    guards.assertClean();
  });
});
