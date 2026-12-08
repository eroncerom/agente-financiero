import test, { describe } from 'node:test';
import assert from 'node:assert/strict';

const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:3001';

async function fetchJson(path) {
  const url = `${BASE_URL}${path}`;
  const res = await fetch(url);
  assert.equal(res.status, 200, `Expected HTTP 200 for ${path}, got ${res.status}`);
  const data = await res.json();
  return data;
}

/**
 * Recorre recursivamente cualquier payload JSON para garantizar ausencia total de NaN o Infinity.
 */
function assertNoInvalidNumbers(obj, path = 'root') {
  if (typeof obj === 'number') {
    assert.ok(Number.isFinite(obj), `Non-finite number found at ${path}: ${obj}`);
    return;
  }
  if (typeof obj === 'string') {
    assert.notEqual(obj, 'NaN', `String "NaN" found at ${path}`);
    assert.notEqual(obj, 'Infinity', `String "Infinity" found at ${path}`);
    assert.notEqual(obj, '-Infinity', `String "-Infinity" found at ${path}`);
    return;
  }
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => assertNoInvalidNumbers(item, `${path}[${idx}]`));
    return;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      assertNoInvalidNumbers(v, `${path}.${k}`);
    }
  }
}

describe('Capa 2 — Suite de Invariantes Financieras (Agente Financiero)', () => {
  // =========================================================================
  // BLOQUE 1: Coherencia multi-endpoint de precio
  // =========================================================================
  describe('1. Coherencia multi-endpoint de precio (/quote vs /audit vs /chart)', () => {
    const basket = [
      { ticker: 'GDDY', expectedCurrency: 'USD' },
      { ticker: 'AAPL', expectedCurrency: 'USD' },
      { ticker: 'SPCX', expectedCurrency: 'USD' },
      { ticker: 'SONY', expectedCurrency: 'USD' },
      { ticker: 'SAN.MC', expectedCurrency: 'EUR' }
    ];

    for (const { ticker, expectedCurrency } of basket) {
      test(`Precio y divisa coherentes entre /quote, /audit y /chart para ${ticker}`, async () => {
        const [quote, audit, chart] = await Promise.all([
          fetchJson(`/api/quote/${encodeURIComponent(ticker)}`),
          fetchJson(`/api/pilar1/audit/${encodeURIComponent(ticker)}?mos=20`),
          fetchJson(`/api/chart/${encodeURIComponent(ticker)}?timeframe=1M`)
        ]);

        const pQuote = Number(quote.price);
        const pAudit = Number(audit.precio_cierre_P0);
        const lastPoint = Array.isArray(chart.points) && chart.points.length > 0
          ? chart.points[chart.points.length - 1]
          : null;
        const pChart = Number(chart.current_price || lastPoint?.close || lastPoint?.price);

        assert.ok(Number.isFinite(pQuote) && pQuote > 0, `${ticker}: /quote price inválido (${pQuote})`);
        assert.ok(Number.isFinite(pAudit) && pAudit > 0, `${ticker}: /audit precio_cierre_P0 inválido (${pAudit})`);
        assert.ok(Number.isFinite(pChart) && pChart > 0, `${ticker}: /chart current_price inválido (${pChart})`);

        const diffQuoteAudit = Math.abs(pQuote - pAudit) / pQuote;
        const diffQuoteChart = Math.abs(pQuote - pChart) / pQuote;
        const diffAuditChart = Math.abs(pAudit - pChart) / pAudit;

        assert.ok(
          diffQuoteAudit < 0.02,
          `${ticker}: discrepancia |quote(${pQuote}) - audit(${pAudit})| = ${(diffQuoteAudit * 100).toFixed(2)}% >= 2%`
        );
        assert.ok(
          diffQuoteChart < 0.02,
          `${ticker}: discrepancia |quote(${pQuote}) - chart(${pChart})| = ${(diffQuoteChart * 100).toFixed(2)}% >= 2%`
        );
        assert.ok(
          diffAuditChart < 0.02,
          `${ticker}: discrepancia |audit(${pAudit}) - chart(${pChart})| = ${(diffAuditChart * 100).toFixed(2)}% >= 2%`
        );

        assert.equal(
          (quote.currency || '').toUpperCase(),
          expectedCurrency,
          `${ticker}: divisa /quote esperada ${expectedCurrency}, obtenida ${quote.currency}`
        );
        assert.equal(
          (audit.currency || '').toUpperCase(),
          expectedCurrency,
          `${ticker}: divisa /audit esperada ${expectedCurrency}, obtenida ${audit.currency}`
        );
      });
    }
  });

  // =========================================================================
  // BLOQUE 2: Normalización FX en ADRs extranjeros
  // =========================================================================
  describe('2. Normalización FX en ADRs extranjeros (sin explosiones de divisa)', () => {
    const adrs = ['SONY', 'TSM', 'NVO', 'BABA', 'ASML', 'SAP'];

    for (const ticker of adrs) {
      test(`ADR ${ticker}: ratio FV/P0 dentro de [0.30, 2.50], divisa USD y sin explosión FX`, async () => {
        const audit = await fetchJson(`/api/pilar1/audit/${encodeURIComponent(ticker)}?mos=20`);
        assertNoInvalidNumbers(audit, `audit(${ticker})`);

        const p0 = Number(audit.precio_cierre_P0);
        const fv = Number(audit.fair_value_teorico ?? audit.valor_intrinseco);

        assert.ok(Number.isFinite(p0) && p0 > 0, `${ticker}: P0 inválido (${p0})`);
        assert.ok(Number.isFinite(fv) && fv > 0, `${ticker}: FV inválido (${fv})`);
        assert.equal(audit.currency, 'USD', `${ticker}: ADR cotizado en NYSE/NASDAQ debe estar en USD`);

        if (audit.fx_rate_applied !== undefined && audit.fx_rate_applied !== null) {
          assert.ok(
            Number.isFinite(Number(audit.fx_rate_applied)) && Number(audit.fx_rate_applied) > 0,
            `${ticker}: fx_rate_applied inválido (${audit.fx_rate_applied})`
          );
        }

        const ratio = fv / p0;
        assert.ok(
          ratio >= 0.30 && ratio <= 2.50,
          `${ticker}: posible explosión FX o anomalía de valoración -> FV=${fv}, P0=${p0}, FV/P0=${ratio.toFixed(3)} fuera de [0.30, 2.50]`
        );
      });
    }
  });

  // =========================================================================
  // BLOQUE 3: Coherencia de los 7 arquetipos + regímenes especiales y 11 modelos
  // =========================================================================
  describe('3. Coherencia de los 7 arquetipos + regímenes especiales y fórmula 11 modelos', () => {
    const archetypesBasket = [
      'NVDA',
      'SPCX',
      'BLK',
      'MELI',
      'CHTR',
      'DAL',
      'IAG.MC',
      'JPM',
      'XOM',
      'JNJ',
      'O',
      'BRK-B'
    ];

    for (const ticker of archetypesBasket) {
      test(`Auditoría y fórmula exacta de 11 modelos + MoS 20% para ${ticker}`, async () => {
        const audit = await fetchJson(`/api/pilar1/audit/${encodeURIComponent(ticker)}?mos=20`);
        assertNoInvalidNumbers(audit, `audit(${ticker})`);

        const p0 = Number(audit.precio_cierre_P0);
        const fv = Number(audit.valor_intrinseco ?? audit.fair_value_teorico);
        const techo20 = Number(audit.techo_maximo_compra);

        assert.ok(Number.isFinite(p0) && p0 > 0, `${ticker}: P0 debe ser > 0`);
        assert.ok(Number.isFinite(fv) && fv > 0, `${ticker}: FV debe ser > 0`);
        assert.ok(Number.isFinite(techo20) && techo20 > 0, `${ticker}: techo_maximo_compra debe ser > 0`);
        assert.ok(Boolean(audit.arquetipo), `${ticker}: debe tener arquetipo asignado`);

        // Invariante MoS 20%: |TechoMoS20 - FV * 0.80| <= 0.05
        const expectedTecho20 = fv * 0.80;
        assert.ok(
          Math.abs(techo20 - expectedTecho20) <= 0.05,
          `${ticker}: TechoMoS20 (${techo20}) != FV*0.80 (${expectedTecho20.toFixed(4)})`
        );

        // Invariante Motor Multimodelo 11 Modelos: |FV_multi - (0.60*mediana + 0.40*media)| <= 0.05
        const r11 = audit.resumen_valoracion_11;
        assert.ok(r11 && typeof r11 === 'object', `${ticker}: falta resumen_valoracion_11`);
        assert.equal(r11.total_modelos, 11, `${ticker}: total_modelos debe ser 11`);
        assert.ok(r11.modelos_aplicables >= 1, `${ticker}: debe haber al menos 1 modelo aplicable`);

        const expectedBlend = 0.60 * Number(r11.mediana_limpia) + 0.40 * Number(r11.media_limpia);
        assert.ok(
          Math.abs(Number(r11.fair_value_multimodelo) - expectedBlend) <= 0.05,
          `${ticker}: FV multimodelo (${r11.fair_value_multimodelo}) != 0.60*mediana(${r11.mediana_limpia}) + 0.40*media(${r11.media_limpia}) = ${expectedBlend.toFixed(4)}`
        );

        assert.ok(
          Array.isArray(audit.modelos_valoracion_11) && audit.modelos_valoracion_11.length === 11,
          `${ticker}: modelos_valoracion_11 debe contener 11 elementos`
        );
      });
    }
  });

  // =========================================================================
  // BLOQUE 4: Calibración S&P 500 y barrido de los 3 mercados
  // =========================================================================
  describe('4. Calibración S&P 500 y barrido de los 3 mercados (SP500, NASDAQ, IBEX35)', () => {
    test('Calibración S&P 500: 0.85 <= mediana_fv_p <= 1.15', async () => {
      const cal = await fetchJson('/api/pilar1/calibration');
      assertNoInvalidNumbers(cal, 'calibration');

      const med = Number(cal.mediana_fv_p);
      assert.ok(
        med >= 0.85 && med <= 1.15,
        `mediana_fv_p=${med} fuera del rango calibrado [0.85, 1.15]`
      );
      assert.equal(cal.en_rango_085_115, true, 'en_rango_085_115 debe ser true');
      assert.ok(Number(cal.total_evaluadas) >= 400, `total_evaluadas demasiado bajo: ${cal.total_evaluadas}`);
    });

    for (const market of ['SP500', 'NASDAQ', 'IBEX35']) {
      test(`Barrido Pilar 1 de ${market}: 0 activos con NaN o precios/FV <= 0`, async () => {
        const scan = await fetchJson(`/api/pilar1/scan?market=${market}&pivot_g=0.0700&mos=0.2000&sync=false`);
        assertNoInvalidNumbers(scan, `scan(${market})`);

        assert.ok(Number(scan.universo_analizado) > 0, `${market}: universo_analizado debe ser > 0`);
        assert.ok(Array.isArray(scan.resultados), `${market}: resultados debe ser array`);

        for (const item of scan.resultados) {
          assert.ok(
            Number.isFinite(item.precio_cierre_P0) && item.precio_cierre_P0 > 0,
            `${market} ${item.ticker}: precio_cierre_P0 inválido (${item.precio_cierre_P0})`
          );
          const fv = item.valor_intrinseco ?? item.fair_value_teorico ?? item.escenario_neutro?.VP_teorico;
          assert.ok(
            Number.isFinite(fv) && fv > 0,
            `${market} ${item.ticker}: Fair Value inválido (${fv})`
          );
        }

        // Validar también activos en diagnóstico pedagógico (valor justo, sobreprecio y trampas de valor)
        const diag = scan.diagnostico_pedagogico || {};
        for (const groupName of ['en_zona_valor_justo', 'no_calificadas_precio']) {
          const list = Array.isArray(diag[groupName]) ? diag[groupName] : [];
          for (const item of list) {
            assert.ok(
              Number.isFinite(item.precio_cierre_P0) && item.precio_cierre_P0 > 0,
              `${market} ${groupName} ${item.ticker}: precio_cierre_P0 inválido (${item.precio_cierre_P0})`
            );
            const fv = item.valor_intrinseco ?? item.fair_value_teorico ?? item.escalera_mos?.fair_value;
            assert.ok(
              Number.isFinite(fv) && fv > 0,
              `${market} ${groupName} ${item.ticker}: Fair Value inválido (${fv})`
            );
          }
        }
        const traps = Array.isArray(diag.descartadas_trampa_valor) ? diag.descartadas_trampa_valor : [];
        for (const item of traps) {
          assert.ok(
            Number.isFinite(item.precio_cierre_P0) && item.precio_cierre_P0 > 0,
            `${market} descartadas_trampa_valor ${item.ticker}: precio_cierre_P0 inválido (${item.precio_cierre_P0})`
          );
        }
      });
    }
  });

  // =========================================================================
  // BLOQUE 5: Integridad de Filtro Value (5 criterios) y SEC EDGAR (14 métricas)
  // =========================================================================
  describe('5. Integridad de Filtro Value y Radiografía SEC EDGAR', () => {
    test('Filtro Value de AAPL contiene exactamente 5 criterios estructurados', async () => {
      const audit = await fetchJson('/api/pilar1/audit/AAPL?mos=20');
      const fvFilter = audit.filtro_value;
      assert.ok(fvFilter && typeof fvFilter === 'object', 'Falta filtro_value en auditoría AAPL');
      assert.ok(Array.isArray(fvFilter.criterios) && fvFilter.criterios.length === 5, `Se esperaban 5 criterios, recibidos: ${fvFilter.criterios?.length}`);
      assert.ok(typeof fvFilter.puntuacion === 'number' && fvFilter.puntuacion >= 0 && fvFilter.puntuacion <= 5);
      assert.ok(typeof fvFilter.veredicto === 'string' && fvFilter.veredicto.length > 0);

      for (const c of fvFilter.criterios) {
        assert.ok(typeof c.id === 'number', 'Criterio sin id numérico');
        assert.ok(typeof c.metrica === 'string' && c.metrica.length > 0, 'Criterio sin metrica');
        assert.ok(c.estado === 'APTO' || c.estado === 'DESCARTADO', `Estado inválido: ${c.estado}`);
        assert.equal(typeof c.cumple, 'boolean', 'Criterio sin booleano cumple');
      }
    });

    test('Radiografía SEC EDGAR XBRL de AAPL expone sus 4 bloques y 14 métricas', async () => {
      const history = await fetchJson('/api/company/AAPL/financial-history');
      assertNoInvalidNumbers(history, 'financial-history(AAPL)');

      assert.equal(history.ticker, 'AAPL');
      assert.ok(Array.isArray(history.profitability_and_returns), 'profitability_and_returns debe ser un array');
      assert.ok(Array.isArray(history.cash_investment_and_conversion), 'cash_investment_and_conversion debe ser un array');
      assert.ok(history.risk_assessment && typeof history.risk_assessment === 'object', 'Falta risk_assessment');
      assert.ok(history.operational_momentum && typeof history.operational_momentum === 'object', 'Falta operational_momentum');

      const xbrlMetrics = [
        ...history.profitability_and_returns,
        ...history.cash_investment_and_conversion
      ];
      assert.equal(
        xbrlMetrics.length,
        14,
        `Se esperaban exactamente 14 métricas XBRL (8 rentabilidad + 6 caja), encontradas: ${xbrlMetrics.length}`
      );
      for (const m of xbrlMetrics) {
        assert.ok(typeof m.key === 'string' && m.key.length > 0, 'Métrica XBRL sin key');
        assert.ok(typeof m.title === 'string' && m.title.length > 0, `Métrica XBRL ${m.key} sin title`);
      }
    });
  });

  // =========================================================================
  // BLOQUE 6: Salud de subsistemas REST
  // =========================================================================
  describe('6. Salud de subsistemas REST (/macro, /portfolio, /watchlist, /technical)', () => {
    test('GET /api/macro devuelve curva, régimen, ciclo Dalio y comparativa soberana', async () => {
      const macro = await fetchJson('/api/macro');
      assertNoInvalidNumbers(macro, 'macro');
      assert.ok(Array.isArray(macro.curve) && macro.curve.length > 0, 'Falta curva soberana');
      assert.ok(macro.regime && typeof macro.regime === 'object', 'Falta regime');
      assert.ok(macro.dalio_cycle && typeof macro.dalio_cycle === 'object', 'Falta dalio_cycle');
      assert.ok(macro.sovereign_comparison && typeof macro.sovereign_comparison === 'object', 'Falta sovereign_comparison');
    });

    test('GET /api/portfolio devuelve summary y positions sin NaN', async () => {
      const portfolio = await fetchJson('/api/portfolio');
      assertNoInvalidNumbers(portfolio, 'portfolio');
      assert.ok(portfolio.summary && typeof portfolio.summary === 'object', 'Falta summary');
      assert.ok(Array.isArray(portfolio.positions), 'Falta array positions');
      assert.ok(Number.isFinite(portfolio.summary.fx_eur_usd) && portfolio.summary.fx_eur_usd > 0, 'fx_eur_usd inválido');
    });

    test('GET /api/watchlist devuelve array válido con precios positivos', async () => {
      const watchlist = await fetchJson('/api/watchlist');
      assertNoInvalidNumbers(watchlist, 'watchlist');
      assert.ok(Array.isArray(watchlist), 'watchlist debe ser array');
      for (const item of watchlist) {
        assert.ok(typeof item.ticker === 'string' && item.ticker.length > 0);
        assert.ok(Number.isFinite(item.current_price) && item.current_price > 0, `${item.ticker}: current_price inválido`);
      }
    });

    test('GET /api/technical/AAPL devuelve tendencia, momentum, volatilidad y niveles', async () => {
      const tech = await fetchJson('/api/technical/AAPL');
      assertNoInvalidNumbers(tech, 'technical(AAPL)');
      assert.equal(tech.ticker, 'AAPL');
      assert.ok(Number.isFinite(tech.current_price) && tech.current_price > 0);
      assert.ok(tech.tendencia && typeof tech.tendencia === 'object', 'Falta tendencia');
      assert.ok(tech.momentum && typeof tech.momentum === 'object', 'Falta momentum');
      assert.ok(tech.volatilidad && typeof tech.volatilidad === 'object', 'Falta volatilidad');
      assert.ok(tech.niveles && typeof tech.niveles === 'object', 'Falta niveles');
    });
  });
});
