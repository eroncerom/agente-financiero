import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from './db.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

let cachedYahooCookie = null;
let cachedYahooCrumb = null;
let crumbExpiresAt = 0;
let crumbPromise = null;

async function getValidYahooSession() {
  const now = Date.now();
  if (cachedYahooCrumb && now < crumbExpiresAt) {
    return { cookie: cachedYahooCookie, crumb: cachedYahooCrumb };
  }
  if (!crumbPromise) {
    crumbPromise = (async () => {
      try {
        const r1 = await fetch('https://fc.yahoo.com', {
          headers: { 'User-Agent': USER_AGENT }
        });
        const cookie = r1.headers.get('set-cookie');
        if (cookie) {
          const r2 = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', {
            headers: { 'User-Agent': USER_AGENT, cookie }
          });
          if (r2.ok) {
            cachedYahooCookie = cookie;
            cachedYahooCrumb = (await r2.text()).trim();
            crumbExpiresAt = Date.now() + 1000 * 60 * 60; // 1 hora de validez
          }
        }
      } catch (err) {
        console.warn('[MarketService] Error obteniendo crumb:', err.message);
      } finally {
        crumbPromise = null;
      }
      return { cookie: cachedYahooCookie, crumb: cachedYahooCrumb };
    })();
  }
  return crumbPromise;
}

const fxRateCache = new Map();
const FALLBACK_FX_TO_USD = {
  USD: 1.0,
  EUR: 1.09,
  GBP: 1.27,
  GBp: 0.0127,
  CHF: 1.13,
  JPY: 1 / 152,
  TWD: 1 / 32.2,
  DKK: 1 / 6.85,
  CNY: 1 / 7.25,
  RMB: 1 / 7.25,
  HKD: 1 / 7.78,
  KRW: 1 / 1380,
  CAD: 1 / 1.38,
  AUD: 1 / 1.52,
  SEK: 1 / 10.6,
  NOK: 1 / 10.8,
  BRL: 1 / 5.7,
  INR: 1 / 84.0,
  MXN: 1 / 19.8,
  ZAR: 1 / 18.0,
  ILS: 1 / 3.7,
  SGD: 1 / 1.34
};

/**
 * Obtiene el tipo de cambio en vivo (1 unidad de fromCurr expresada en toCurr)
 * para normalizar estados financieros de ADRs extranjeros (JPY, TWD, DKK, CNY, EUR...) a la divisa de cotización.
 */
async function getCurrencyConversionRate(fromCurr, toCurr) {
  const from = (fromCurr || 'USD').toUpperCase();
  const to = (toCurr || 'USD').toUpperCase();
  if (from === to) return 1.0;

  const pairKey = `${from}_${to}`;
  const cached = fxRateCache.get(pairKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.rate;
  }

  try {
    const symbol = `${from}${to}=X`;
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`;
    const resp = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    if (resp.ok) {
      const data = await resp.json();
      const price = data?.chart?.result?.[0]?.meta?.regularMarketPrice;
      if (price && Number.isFinite(price) && price > 0) {
        fxRateCache.set(pairKey, { rate: price, expiresAt: Date.now() + 6 * 3600 * 1000 });
        return price;
      }
    }
  } catch (err) {
    console.warn(`[MarketService] Fallback FX para ${from}->${to}:`, err.message);
  }

  const fromUsd = FALLBACK_FX_TO_USD[from] ?? 1.0;
  const toUsd = FALLBACK_FX_TO_USD[to] ?? 1.0;
  const fallbackRate = fromUsd / toUsd;
  fxRateCache.set(pairKey, { rate: fallbackRate, expiresAt: Date.now() + 3600 * 1000 });
  return fallbackRate;
}

/**
 * Calcula la Media del Consenso de Analistas eliminando sesgos extremos (Trimmed Consensus Mean).
 * Si N >= 4 analistas y existen Low/High, descarta matemáticamente la cola inferior (targetLow)
 * y superior (targetHigh) de la suma agregada y ancla frente a sesgos asimétricos con la mediana.
 */
export function calcularMediaConsensoSinSesgos({
  targetMean,
  targetMedian,
  targetLow,
  targetHigh,
  numAnalysts,
  argusTarget,
  tcFairValue,
  firmsTargets = []
}) {
  const mean = targetMean > 0 ? Number(targetMean) : null;
  const median = targetMedian > 0 ? Number(targetMedian) : mean;
  const low = targetLow > 0 ? Number(targetLow) : null;
  const high = targetHigh > 0 ? Number(targetHigh) : null;
  const n = numAnalysts > 0 ? Number(numAnalysts) : 0;

  // 1. Si existe consenso oficial de Wall Street (LSEG / Yahoo Finance), se devuelve directamente el dato oficial no alterado
  if (mean && mean > 0) {
    return Number(mean.toFixed(2));
  }

  // 2. Respaldo en casas independientes (Argus Research / Trading Central / Bancos recientes)
  const fallbackPool = [
    median,
    argusTarget > 0 ? Number(argusTarget) : null,
    tcFairValue > 0 ? Number(tcFairValue) : null,
    ...firmsTargets.filter(v => v > 0)
  ].filter(v => v != null && v > 0).sort((a, b) => a - b);

  if (fallbackPool.length === 0) return null;
  if (fallbackPool.length >= 4) {
    const inner = fallbackPool.slice(1, -1);
    const avg = inner.reduce((acc, v) => acc + v, 0) / inner.length;
    return Number(avg.toFixed(2));
  }
  const avg = fallbackPool.reduce((acc, v) => acc + v, 0) / fallbackPool.length;
  return Number(avg.toFixed(2));
}

/**
 * Lee de SQLite el consenso externo de analistas cacheado para un ticker.
 */
export function getCachedAnalystConsensus(ticker) {
  if (!ticker) return null;
  try {
    const clean = ticker.trim().toUpperCase();
    const row = db.prepare('SELECT * FROM analyst_consensus_cache WHERE ticker = ?').get(clean);
    if (!row) return null;
    let trend = null;
    let firms = [];
    try { trend = row.trend_json ? JSON.parse(row.trend_json) : null; } catch {}
    try { firms = row.firms_json ? JSON.parse(row.firms_json) : []; } catch {}
    return {
      ticker: row.ticker,
      target_mean: row.target_mean,
      target_median: row.target_median,
      target_low: row.target_low,
      target_high: row.target_high,
      fair_value_debiased: row.fair_value_debiased,
      number_of_analysts: row.num_analysts,
      recommendation_key: row.recommendation_key,
      recommendation_mean: row.recommendation_mean,
      argus_target: row.argus_target,
      argus_rating: row.argus_rating,
      tc_fair_value: row.tc_fair_value,
      tc_description: row.tc_description,
      tc_discount: row.tc_discount,
      recommendation_trend: trend,
      recent_firms: firms,
      updated_at: row.updated_at
    };
  } catch {
    return null;
  }
}

/**
 * Guarda en SQLite el consenso externo de analistas de un ticker.
 */
export function saveAnalystConsensusToCache(ticker, data) {
  if (!ticker || !data) return;
  try {
    const clean = ticker.trim().toUpperCase();
    db.prepare(`
      INSERT INTO analyst_consensus_cache (
        ticker, target_mean, target_median, target_low, target_high, fair_value_debiased,
        num_analysts, recommendation_key, recommendation_mean,
        argus_target, argus_rating, tc_fair_value, tc_description, tc_discount,
        trend_json, firms_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(ticker) DO UPDATE SET
        target_mean = COALESCE(excluded.target_mean, analyst_consensus_cache.target_mean),
        target_median = COALESCE(excluded.target_median, analyst_consensus_cache.target_median),
        target_low = COALESCE(excluded.target_low, analyst_consensus_cache.target_low),
        target_high = COALESCE(excluded.target_high, analyst_consensus_cache.target_high),
        fair_value_debiased = COALESCE(excluded.fair_value_debiased, analyst_consensus_cache.fair_value_debiased),
        num_analysts = COALESCE(excluded.num_analysts, analyst_consensus_cache.num_analysts),
        recommendation_key = COALESCE(excluded.recommendation_key, analyst_consensus_cache.recommendation_key),
        recommendation_mean = COALESCE(excluded.recommendation_mean, analyst_consensus_cache.recommendation_mean),
        argus_target = COALESCE(excluded.argus_target, analyst_consensus_cache.argus_target),
        argus_rating = COALESCE(excluded.argus_rating, analyst_consensus_cache.argus_rating),
        tc_fair_value = COALESCE(excluded.tc_fair_value, analyst_consensus_cache.tc_fair_value),
        tc_description = COALESCE(excluded.tc_description, analyst_consensus_cache.tc_description),
        tc_discount = COALESCE(excluded.tc_discount, analyst_consensus_cache.tc_discount),
        trend_json = COALESCE(excluded.trend_json, analyst_consensus_cache.trend_json),
        firms_json = COALESCE(excluded.firms_json, analyst_consensus_cache.firms_json),
        updated_at = CURRENT_TIMESTAMP
    `).run(
      clean,
      data.target_mean ?? null,
      data.target_median ?? null,
      data.target_low ?? null,
      data.target_high ?? null,
      data.fair_value_debiased ?? null,
      data.number_of_analysts ?? null,
      data.recommendation_key ?? null,
      data.recommendation_mean ?? null,
      data.argus_target ?? null,
      data.argus_rating ?? null,
      data.tc_fair_value ?? null,
      data.tc_description ?? null,
      data.tc_discount ?? null,
      data.recommendation_trend ? JSON.stringify(data.recommendation_trend) : null,
      data.recent_firms ? JSON.stringify(data.recent_firms) : null
    );
  } catch (err) {
    console.warn(`[MarketService] Error guardando caché de analistas para ${ticker}:`, err.message);
  }
}

/**
 * Obtiene el consenso institucional de analistas de Wall Street (Target Mean / Median / High / Low),
 * Argus Research, Trading Central, distribución de recomendaciones e historial de Bancos de Inversión,
 * además de fundamentales clave en tiempo real utilizando sesión autenticada con crumb de Yahoo Finance.
 */
export async function fetchInstitutionalConsensus(ticker) {
  try {
    const cleanTicker = ticker.trim().toUpperCase();
    const session = await getValidYahooSession();
    if (!session?.crumb) return getCachedAnalystConsensus(cleanTicker);

    const qsUrl = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(cleanTicker)}?modules=financialData,recommendationTrend,upgradeDowngradeHistory,defaultKeyStatistics,assetProfile,summaryDetail&crumb=${encodeURIComponent(session.crumb)}`;
    const insUrl = `https://query2.finance.yahoo.com/ws/insights/v2/finance/insights?symbol=${encodeURIComponent(cleanTicker)}&crumb=${encodeURIComponent(session.crumb)}`;

    const [resp, insResp] = await Promise.all([
      fetch(qsUrl, { headers: { 'User-Agent': USER_AGENT, cookie: session.cookie } }).catch(() => null),
      fetch(insUrl, { headers: { 'User-Agent': USER_AGENT, cookie: session.cookie } }).catch(() => null)
    ]);

    if (!resp || !resp.ok) return getCachedAnalystConsensus(cleanTicker);
    const json = await resp.json();
    const res0 = json?.quoteSummary?.result?.[0];
    const fd = res0?.financialData;
    const ks = res0?.defaultKeyStatistics;
    const ap = res0?.assetProfile;
    const sd = res0?.summaryDetail;
    if (!fd && !ks) return getCachedAnalystConsensus(cleanTicker);

    let insResult = null;
    if (insResp && insResp.ok) {
      try {
        const insJson = await insResp.json();
        insResult = insJson?.finance?.result || null;
      } catch {}
    }

    const p0 = fd?.currentPrice?.raw ?? null;
    const targetMean = fd?.targetMeanPrice?.raw ?? null;
    const targetMedian = fd?.targetMedianPrice?.raw ?? null;
    const targetHigh = fd?.targetHighPrice?.raw ?? null;
    const targetLow = fd?.targetLowPrice?.raw ?? null;
    const numAnalysts = fd?.numberOfAnalystOpinions?.raw ?? null;
    const recommendationKey = fd?.recommendationKey ?? null;
    const recommendationMean = fd?.recommendationMean?.raw != null ? Number(fd.recommendationMean.raw.toFixed(2)) : null;

    // Tendencia de analistas (Strong Buy, Buy, Hold, Sell, Strong Sell)
    const trend0 = res0?.recommendationTrend?.trend?.[0] || null;
    const recommendationTrend = trend0 ? {
      strongBuy: Number(trend0.strongBuy || 0),
      buy: Number(trend0.buy || 0),
      hold: Number(trend0.hold || 0),
      sell: Number(trend0.sell || 0),
      strongSell: Number(trend0.strongSell || 0)
    } : null;

    // Argus Research & Trading Central desde Insights v2
    const argusTarget = insResult?.recommendation?.targetPrice > 0 ? Number(insResult.recommendation.targetPrice) : null;
    const argusRating = insResult?.recommendation?.rating || null;
    const tcVal = insResult?.instrumentInfo?.valuation || null;
    const tcDescription = tcVal?.description || null;
    const tcDiscount = tcVal?.discount || null;
    let tcFairValue = null;
    if (p0 > 0 && tcDiscount) {
      const pctNum = parseFloat(String(tcDiscount).replace('%', ''));
      if (Number.isFinite(pctNum) && Math.abs(pctNum) <= 75) {
        tcFairValue = Number((p0 * (1 + pctNum / 100)).toFixed(2));
      }
    }

    // Historial de Bancos de Inversión (upgradeDowngradeHistory)
    const rawHistory = Array.isArray(res0?.upgradeDowngradeHistory?.history) ? res0.upgradeDowngradeHistory.history : [];
    const seenFirms = new Set();
    const recentFirms = [];
    for (const h of rawHistory) {
      if (!h?.firm) continue;
      const firmKey = h.firm.trim().toLowerCase();
      // Priorizar la última actualización de cada banco con precio objetivo o calificación reciente
      if (seenFirms.has(firmKey)) continue;
      const pt = h.currentPriceTarget > 0 ? Number(h.currentPriceTarget) : null;
      const priorPt = h.priorPriceTarget > 0 ? Number(h.priorPriceTarget) : null;
      if (!pt && recentFirms.length >= 8) continue;
      seenFirms.add(firmKey);
      const dateStr = h.epochGradeDate
        ? new Date(h.epochGradeDate * 1000).toISOString().split('T')[0]
        : null;
      recentFirms.push({
        firm: h.firm.trim(),
        toGrade: h.toGrade || 'N/A',
        fromGrade: h.fromGrade || null,
        action: h.action || 'main',
        priceTarget: pt,
        priorTarget: priorPt,
        date: dateStr
      });
      if (recentFirms.length >= 14) break;
    }

    const firmsTargets = recentFirms.map(f => f.priceTarget).filter(v => v != null && v > 0);
    const fairValueDebiased = calcularMediaConsensoSinSesgos({
      targetMean,
      targetMedian,
      targetLow,
      targetHigh,
      numAnalysts,
      argusTarget,
      tcFairValue,
      firmsTargets
    });

    const sharesRaw = ks?.sharesOutstanding?.raw ?? ks?.impliedSharesOutstanding?.raw ?? null;
    const mktCapUsd = sd?.marketCap?.raw ?? null;
    const currPrice = fd?.currentPrice?.raw ?? sd?.previousClose?.raw ?? null;
    // Para ADRs extranjeros (ej. TSM, SONY, NVO, BABA), marketCap / currentPrice da el número exacto de ADRs equivalentes
    const shares = (mktCapUsd && mktCapUsd > 0 && currPrice && currPrice > 0)
      ? (mktCapUsd / currPrice)
      : sharesRaw;

    // Conversión FX obligatoria si financialCurrency (moneda de estados financieros: JPY, TWD, DKK, CNY...)
    // difiere de la moneda de cotización del ticker (USD/EUR). Evita distorsiones de 7x a 150x en ADRs.
    const finCurr = (fd?.financialCurrency || '').toUpperCase();
    const quoteCurr = (sd?.currency || (cleanTicker.endsWith('.MC') ? 'EUR' : 'USD')).toUpperCase();
    let fxRate = 1.0;
    if (finCurr && quoteCurr && finCurr !== quoteCurr) {
      fxRate = await getCurrencyConversionRate(finCurr, quoteCurr);
    }

    const totalDebt = fd?.totalDebt?.raw != null ? fd.totalDebt.raw * fxRate : null;
    const totalCash = fd?.totalCash?.raw != null ? fd.totalCash.raw * fxRate : 0;
    const ebitda = fd?.ebitda?.raw != null ? fd.ebitda.raw * fxRate : null;
    const totalRevenue = fd?.totalRevenue?.raw != null ? fd.totalRevenue.raw * fxRate : null;
    const opMargin = fd?.operatingMargins?.raw ?? null;
    const ocf = fd?.operatingCashflow?.raw != null ? fd.operatingCashflow.raw * fxRate : null;
    const fcf = fd?.freeCashflow?.raw != null ? fd.freeCashflow.raw * fxRate : null;

    const netDebt = totalDebt != null ? (totalDebt - totalCash) : null;
    const netDebtPerShare = (netDebt != null && shares && shares > 0) ? Number((netDebt / shares).toFixed(2)) : null;
    const netDebtEbitda = (netDebt != null && ebitda && ebitda > 0) ? Number((netDebt / ebitda).toFixed(2)) : null;
    const ocfPerShare = (ocf != null && shares && shares > 0) ? Number((ocf / shares).toFixed(2)) : null;
    const fcfPerShare = (fcf != null && shares && shares > 0) ? Number((fcf / shares).toFixed(2)) : null;
    const revPerShare = (totalRevenue != null && shares && shares > 0)
      ? Number((totalRevenue / shares).toFixed(2))
      : (fd?.revenuePerShare?.raw != null ? Number((fd.revenuePerShare.raw * fxRate).toFixed(2)) : null);
    const ebitdaPerShare = (ebitda != null && shares && shares > 0) ? Number((ebitda / shares).toFixed(2)) : null;
    const ebitPerShare = (revPerShare != null && opMargin != null)
      ? Number((revPerShare * opMargin).toFixed(2))
      : (ebitdaPerShare != null ? Number((ebitdaPerShare * 0.84).toFixed(2)) : null);
    const nopatPerShare = ebitPerShare != null ? Number((ebitPerShare * 0.79).toFixed(2)) : null;
    const bookValuePerShare = (currPrice && currPrice > 0 && ks?.priceToBook?.raw > 0)
      ? Number((currPrice / ks.priceToBook.raw).toFixed(2))
      : (ks?.bookValue?.raw != null ? Number((ks.bookValue.raw * fxRate).toFixed(2)) : null);

    const resultObj = {
      target_mean: targetMean ? Number(targetMean.toFixed(2)) : null,
      target_median: targetMedian ? Number(targetMedian.toFixed(2)) : null,
      target_high: targetHigh ? Number(targetHigh.toFixed(2)) : null,
      target_low: targetLow ? Number(targetLow.toFixed(2)) : null,
      fair_value_debiased: fairValueDebiased,
      number_of_analysts: numAnalysts,
      recommendation_key: recommendationKey,
      recommendation_mean: recommendationMean,
      recommendation_trend: recommendationTrend,
      argus_target: argusTarget,
      argus_rating: argusRating,
      tc_fair_value: tcFairValue,
      tc_description: tcDescription,
      tc_discount: tcDiscount,
      recent_firms: recentFirms,
      trailing_eps: ks?.trailingEps?.raw != null ? Number(ks.trailingEps.raw.toFixed(2)) : null,
      forward_eps: ks?.forwardEps?.raw != null ? Number(ks.forwardEps.raw.toFixed(2)) : null,
      beta: (ks?.beta?.raw ?? sd?.beta?.raw) != null ? Number((ks?.beta?.raw ?? sd?.beta?.raw).toFixed(3)) : null,
      book_value_per_share: bookValuePerShare,
      dividend_rate: sd?.dividendRate?.raw != null ? Number(sd.dividendRate.raw.toFixed(2)) : null,
      roe: fd?.returnOnEquity?.raw != null ? Number(fd.returnOnEquity.raw.toFixed(4)) : null,
      roa: fd?.returnOnAssets?.raw != null ? Number(fd.returnOnAssets.raw.toFixed(4)) : null,
      revenue_growth: fd?.revenueGrowth?.raw != null ? Number(fd.revenueGrowth.raw.toFixed(4)) : null,
      earnings_growth: fd?.earningsGrowth?.raw != null ? Number(fd.earningsGrowth.raw.toFixed(4)) : null,
      revenue_per_share: revPerShare,
      ebitda_per_share: ebitdaPerShare,
      ebit_per_share: ebitPerShare,
      nopat_per_share: nopatPerShare,
      operating_margin: opMargin != null ? Number(opMargin.toFixed(4)) : null,
      net_debt_per_share: netDebtPerShare,
      net_debt_ebitda: netDebtEbitda,
      ocf_per_share: ocfPerShare,
      fcf_per_share: fcfPerShare,
      financial_currency: finCurr || quoteCurr,
      quote_currency: quoteCurr,
      fx_rate_applied: Number(fxRate.toFixed(6)),
      sector: ap?.sector || null,
      industry: ap?.industry || null
    };

    saveAnalystConsensusToCache(cleanTicker, resultObj);
    return resultObj;
  } catch (err) {
    console.warn(`[MarketService] No se pudo obtener consenso para ${ticker}:`, err.message);
    return getCachedAnalystConsensus(ticker);
  }
}

/**
 * Obtiene la cotización real en tiempo real de Yahoo Finance
 * sin requerir cookies ni crumb (v8 chart API).
 */
export async function fetchLiveQuote(ticker) {
  try {
    const cleanTicker = ticker.trim().toUpperCase();
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(cleanTicker)}`;
    
    const resp = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT }
    });

    if (!resp.ok) {
      console.warn(`[MarketService] No se pudo obtener cotización para ${cleanTicker}: HTTP ${resp.status}`);
      return null;
    }

    const data = await resp.json();
    const meta = data?.chart?.result?.[0]?.meta;

    if (!meta) {
      console.warn(`[MarketService] Formato de respuesta no reconocido para ${cleanTicker}`);
      return null;
    }

    // regularMarketPrice es la cotización en vivo / último cierre
    const price = meta.regularMarketPrice ?? meta.previousClose ?? meta.chartPreviousClose;
    const previousClose = meta.previousClose ?? meta.chartPreviousClose ?? price;
    const changePct = previousClose ? ((price - previousClose) / previousClose) * 100 : 0;
    const currency = meta.currency || 'USD';
    const fiftyTwoWeekLow = meta.fiftyTwoWeekLow ? Number(meta.fiftyTwoWeekLow.toFixed(2)) : null;
    const fiftyTwoWeekHigh = meta.fiftyTwoWeekHigh ? Number(meta.fiftyTwoWeekHigh.toFixed(2)) : null;

    return {
      ticker: cleanTicker,
      price: Number(price.toFixed(2)),
      change_pct: Number(changePct.toFixed(2)),
      currency: currency.toUpperCase(),
      name: meta.longName || meta.shortName || cleanTicker,
      fifty_two_week_low: fiftyTwoWeekLow,
      fifty_two_week_high: fiftyTwoWeekHigh,
      day_low: meta.regularMarketDayLow ? Number(meta.regularMarketDayLow.toFixed(2)) : null,
      day_high: meta.regularMarketDayHigh ? Number(meta.regularMarketDayHigh.toFixed(2)) : null,
      volume: meta.regularMarketVolume || null,
      instrument_type: meta.instrumentType || 'EQUITY',
      exchange: meta.fullExchangeName || meta.exchangeName || ''
    };
  } catch (err) {
    console.error(`[MarketService] Error al consultar ${ticker}:`, err.message);
    return null;
  }
}

/**
 * Actualiza en la base de datos local SQLite los precios reales
 * para todos los activos de la cartera del usuario.
 */
export async function syncPortfolioQuotesRealtime() {
  try {
    // 1. Obtener tickers únicos de la cartera y de empresas en seguimiento (Watchlist)
    const trades = db.prepare('SELECT DISTINCT ticker FROM portfolio_trades').all();
    let watchlistTickers = [];
    try {
      const watch = db.prepare('SELECT DISTINCT ticker FROM watchlist').all();
      watchlistTickers = watch.map(w => w.ticker.toUpperCase());
    } catch {}

    const portfolioTickers = trades.map(t => t.ticker.toUpperCase());

    // Añadir referencias como LIN, V, ASML, JNJ, PG, AAPL, NVDA
    const allTickers = Array.from(new Set([...portfolioTickers, ...watchlistTickers, 'LIN', 'MSFT', 'ASML', 'GOOGL', 'ADBE', 'NVO', 'V', 'JNJ', 'PG', 'AAPL', 'NVDA']));

    const updateStmt = db.prepare(`
      INSERT OR REPLACE INTO market_quotes (ticker, current_price, currency, change_pct, fifty_two_week_low, fifty_two_week_high, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    `);

    for (const t of allTickers) {
      const quote = await fetchLiveQuote(t);
      if (quote && quote.price > 0) {
        updateStmt.run(quote.ticker, quote.price, quote.currency, quote.change_pct, quote.fifty_two_week_low, quote.fifty_two_week_high);
      }
    }

    // 2. Obtener tipo de cambio EUR/USD real
    const fxQuote = await fetchLiveQuote('EURUSD=X');
    if (fxQuote && fxQuote.price > 0) {
      db.prepare(`
        INSERT OR REPLACE INTO fx_rates (pair, rate, updated_at)
        VALUES ('EUR_USD', ?, CURRENT_TIMESTAMP)
      `).run(fxQuote.price);
    }

    // 3. Obtener rendimiento del bono libre de riesgo a 10 años (^TNX) con validación macro de curva (Punto 4)
    const tnxQuote = await fetchLiveQuote('^TNX');
    if (tnxQuote && tnxQuote.price > 0) {
      const live10Y = tnxQuote.price;
      const curve5Y = db.prepare("SELECT yield_rate FROM macro_yield_curve WHERE maturity = '5Y'").get()?.yield_rate || 3.84;
      const curve30Y = db.prepare("SELECT yield_rate FROM macro_yield_curve WHERE maturity = '30Y'").get()?.yield_rate || 4.42;

      // Validación económica: rango 2.5%-6.5% y coherencia con la curva (no dispararse más de 60 pb sobre el 30Y)
      const esCoherente = (
        live10Y >= 2.50 && live10Y <= 6.50 &&
        live10Y >= (curve5Y - 1.00) &&
        live10Y <= (curve30Y + 0.60)
      );

      if (esCoherente) {
        db.prepare(`
          INSERT OR REPLACE INTO macro_yield_curve (maturity, sort_order, yield_rate, prev_yield_rate, updated_at)
          VALUES ('10Y', 4, ?, 4.22, CURRENT_TIMESTAMP)
        `).run(live10Y);
        console.log(`[MarketService] 10Y Treasury yield validado y actualizado: ${live10Y}%`);
      } else {
        console.warn(`[MarketService] ALERTA MACRO: ^TNX live (${live10Y}%) no supera la validación de coherencia con curva (5Y=${curve5Y}%, 30Y=${curve30Y}%). Se preserva valor validado de referencia.`);
      }
    }

    console.log(`[MarketService] Sincronización de precios reales completada.`);
    return true;
  } catch (err) {
    console.error('[MarketService] Error en syncPortfolioQuotesRealtime:', err);
    return false;
  }
}

// Cache en memoria para gráficos de cotización
const chartCache = new Map();

/**
 * Genera puntos simulados coherentes con OHLCV cuando no hay conexión a Yahoo Finance
 */
export function generateFallbackChart(ticker, tf, priceHint = null) {
  const cleanTicker = (ticker || '').trim().toUpperCase();
  let currentPrice = priceHint && priceHint > 0 ? priceHint : null;
  let currency = cleanTicker.endsWith('.MC') ? 'EUR' : 'USD';
  let low52 = null;
  let high52 = null;

  // 1. Buscar en market_quotes
  if (!currentPrice) {
    try {
      const quote = db.prepare('SELECT * FROM market_quotes WHERE UPPER(ticker) = ?').get(cleanTicker);
      if (quote) {
        currentPrice = quote.current_price;
        currency = quote.currency || currency;
        low52 = quote.fifty_two_week_low;
        high52 = quote.fifty_two_week_high;
      }
    } catch {}
  }

  // 2. Buscar en portfolio_trades
  if (!currentPrice) {
    try {
      const trade = db.prepare('SELECT buy_price, currency FROM portfolio_trades WHERE UPPER(ticker) = ? ORDER BY id DESC LIMIT 1').get(cleanTicker);
      if (trade) {
        currentPrice = trade.buy_price;
        currency = trade.currency || currency;
      }
    } catch {}
  }

  // 3. Fallback razonable si no se encuentra
  if (!currentPrice || currentPrice <= 0) {
    currentPrice = 100.0;
  }

  if (!low52 || low52 <= 0) low52 = Number((currentPrice * 0.88).toFixed(2));
  if (!high52 || high52 <= 0) high52 = Number((currentPrice * 1.12).toFixed(2));

  let count = 30;
  let timeStepSeconds = 86400;
  if (tf === '1D') {
    count = 35;
    timeStepSeconds = 300; // 5m
  } else if (tf === '5D' || tf === '1W') {
    count = 35;
    timeStepSeconds = 3600 * 2; // 2h
  } else if (tf === '1M') {
    count = 22;
    timeStepSeconds = 86400; // 1d
  } else if (tf === '6M') {
    count = 26;
    timeStepSeconds = 86400 * 7; // 1w
  } else if (tf === 'YTD') {
    count = 35;
    timeStepSeconds = 86400 * 7; // 1w
  } else if (tf === '1A' || tf === '1Y') {
    count = 52;
    timeStepSeconds = 86400 * 7; // 1w
  } else if (tf === '5A' || tf === '5Y') {
    count = 60;
    timeStepSeconds = 86400 * 30; // 1mo
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const points = [];
  let basePrice = (tf === '1A' || tf === '1Y' || tf === '5A' || tf === '5Y') ? (low52 + high52) / 2 : currentPrice * 0.98;

  for (let i = 0; i < count; i++) {
    const ts = nowSec - (count - 1 - i) * timeStepSeconds;
    const progress = i / (count - 1);
    const randomWiggle = (Math.sin(i * 0.8) + Math.cos(i * 0.4)) * (currentPrice * 0.012);
    const interpolated = basePrice + (currentPrice - basePrice) * progress + randomWiggle;
    const priceVal = i === count - 1 ? currentPrice : Math.max(low52 * 0.95, Number(interpolated.toFixed(2)));

    const candleSpread = priceVal * 0.007;
    const o = Number((priceVal + (Math.sin(i * 1.5) * candleSpread)).toFixed(2));
    const c = priceVal;
    const h = Number((Math.max(o, c) + Math.abs(Math.cos(i * 1.2)) * candleSpread).toFixed(2));
    const l = Number((Math.min(o, c) - Math.abs(Math.sin(i * 0.9)) * candleSpread).toFixed(2));
    const v = Math.floor(1000000 + (Math.abs(Math.sin(i)) * 4000000));

    const d = new Date(ts * 1000);
    let dateStr = '';
    if (tf === '1D') {
      dateStr = d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    } else if (tf === '5D' || tf === '1W') {
      dateStr = d.toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric', month: 'numeric' }) + ' ' + d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    } else if (tf === '1M' || tf === '6M' || tf === 'YTD') {
      dateStr = d.toLocaleDateString('es-ES', { day: 'numeric', month: 'short' });
    } else {
      dateStr = d.toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: '2-digit' });
    }

    points.push({
      timestamp: ts,
      date_str: dateStr,
      price: priceVal,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: v
    });
  }

  const prices = points.map(p => p.price);
  const minPrice = Math.min(...prices);
  const maxPrice = Math.max(...prices);
  const firstPrice = points[0].price;
  const changePct = firstPrice > 0 ? Number((((currentPrice - firstPrice) / firstPrice) * 100).toFixed(2)) : 0;
  const changeAmount = Number((currentPrice - firstPrice).toFixed(2));

  return {
    ticker: cleanTicker,
    timeframe: tf,
    currency,
    points,
    first_price: firstPrice,
    current_price: currentPrice,
    change_pct: changePct,
    change_amount: changeAmount,
    min_price: Number(minPrice.toFixed(2)),
    max_price: Number(maxPrice.toFixed(2))
  };
}

/**
 * Obtiene la serie histórica de precios para un ticker y marco temporal con soporte OHLCV
 * Timeframes: '1D', '5D', '1M', '6M', 'YTD', '1A', '5A'
 */
export async function fetchChartHistory(ticker, timeframe = '1M') {
  const cleanTicker = ticker.trim().toUpperCase();
  const tfRaw = (timeframe || '1M').toUpperCase();
  
  // Normalización de marco temporal
  const tfMap = {
    '1D': { tf: '1D', range: '1d', interval: '5m' },
    '5D': { tf: '5D', range: '5d', interval: '15m' },
    '1W': { tf: '5D', range: '5d', interval: '15m' },
    '1M': { tf: '1M', range: '1mo', interval: '1d' },
    '6M': { tf: '6M', range: '6mo', interval: '1d' },
    'YTD': { tf: 'YTD', range: 'ytd', interval: '1d' },
    '1A': { tf: '1A', range: '1y', interval: '1d' },
    '1Y': { tf: '1A', range: '1y', interval: '1d' },
    '5A': { tf: '5A', range: '5y', interval: '1wk' },
    '5Y': { tf: '5A', range: '5y', interval: '1wk' }
  };

  const tfConfig = tfMap[tfRaw] || tfMap['1M'];
  const tf = tfConfig.tf;
  const cacheKey = `${cleanTicker}_${tf}`;
  const now = Date.now();

  const cached = chartCache.get(cacheKey);
  const ttl = tf === '1D' ? 60 * 1000 : 5 * 60 * 1000;
  if (cached && (now - cached.timestamp) < ttl) {
    return cached.data;
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4000);
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(cleanTicker)}?range=${tfConfig.range}&interval=${tfConfig.interval}`;
    const resp = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }

    const json = await resp.json();
    const result = json?.chart?.result?.[0];
    const quotes = result?.indicators?.quote?.[0];
    if (!result || !result.timestamp || !quotes?.close) {
      throw new Error('Respuesta de Yahoo no válida');
    }

    const timestamps = result.timestamp;
    const closes = quotes.close || [];
    const opens = quotes.open || [];
    const highs = quotes.high || [];
    const lows = quotes.low || [];
    const volumes = quotes.volume || [];
    const meta = result.meta || {};
    const currency = (meta.currency || 'USD').toUpperCase();
    const prevClose = meta.chartPreviousClose ?? meta.previousClose;

    const points = [];
    for (let i = 0; i < timestamps.length; i++) {
      const c = closes[i];
      if (c != null && !isNaN(c) && c > 0) {
        const o = (opens[i] != null && !isNaN(opens[i])) ? opens[i] : c;
        const h = (highs[i] != null && !isNaN(highs[i])) ? Math.max(highs[i], o, c) : Math.max(o, c);
        const l = (lows[i] != null && !isNaN(lows[i])) ? Math.min(lows[i], o, c) : Math.min(o, c);
        const v = volumes[i] || 0;

        const d = new Date(timestamps[i] * 1000);
        let dateStr = '';
        if (tf === '1D') {
          dateStr = d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
        } else if (tf === '5D') {
          dateStr = d.toLocaleDateString('es-ES', { weekday: 'short', day: 'numeric', month: 'numeric' }) + ' ' + d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
        } else if (tf === '1M' || tf === '6M' || tf === 'YTD') {
          dateStr = d.toLocaleDateString('es-ES', { day: 'numeric', month: 'short' });
        } else {
          dateStr = d.toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: '2-digit' });
        }

        points.push({
          timestamp: timestamps[i],
          date_str: dateStr,
          price: Number(c.toFixed(2)),
          open: Number(o.toFixed(2)),
          high: Number(h.toFixed(2)),
          low: Number(l.toFixed(2)),
          close: Number(c.toFixed(2)),
          volume: v
        });
      }
    }

    if (points.length === 0) {
      throw new Error('Sin puntos válidos');
    }

    const prices = points.map(p => p.price);
    const minPrice = Math.min(...prices);
    const maxPrice = Math.max(...prices);
    const firstPrice = prevClose && tf === '1D' ? prevClose : points[0].price;
    const currentPrice = points[points.length - 1].price;
    const changePct = firstPrice > 0 ? Number((((currentPrice - firstPrice) / firstPrice) * 100).toFixed(2)) : 0;
    const changeAmount = Number((currentPrice - firstPrice).toFixed(2));

    const responseData = {
      ticker: cleanTicker,
      timeframe: tf,
      currency,
      points,
      first_price: Number(firstPrice.toFixed(2)),
      current_price: currentPrice,
      change_pct: changePct,
      change_amount: changeAmount,
      min_price: Number(minPrice.toFixed(2)),
      max_price: Number(maxPrice.toFixed(2))
    };

    chartCache.set(cacheKey, { timestamp: now, data: responseData });
    return responseData;
  } catch (err) {
    console.warn(`[MarketService] Fallback gráfico para ${cleanTicker} (${tf}):`, err.message);
    const fallbackData = generateFallbackChart(cleanTicker, tf);
    chartCache.set(cacheKey, { timestamp: now, data: fallbackData });
    return fallbackData;
  }
}

/**
 * Calcula un Precio Objetivo de Salida (Take Profit) prudente y realista:
 * Reglas de Gestión Táctica y Protección de Beneficios:
 * 1. Compresión de Retorno Táctico (Reversión Parcial al Fair Value):
 *    - Si no hay Fair Value o el margen teórico es muy estrecho (<= 3%), aplica un objetivo base conservador (+10%).
 *    - Si el recorrido al Fair Value es moderado (3% a 12%), aplica una reserva de ejecución del 1% antes del Fair Value
 *      (mínimo +4% sobre compra) para asegurar el cierre antes de que el precio se gire.
 *    - Si el Fair Value está muy alejado (> 12%, habitual cuando el consenso de Wall Street infla objetivos a +30% o +80%),
 *      comprime el exceso capturando el tramo central seguro: 9% + 40% del recorrido excedente sobre el 10%,
 *      con un techo táctico máximo del +22% sobre el precio de entrada.
 * 2. Respeto a la Resistencia Anual (52W High Cap):
 *    - Si el máximo de 52 semanas está al menos un 4% por encima del precio de compra, el objetivo de salida
 *      queda acotado un 1.2% por debajo de dicha resistencia anual (high52 * 0.988), evitando exigir rupturas de máximos.
 *
 * @param {number|null} buyPrice Precio de adquisición o cotización actual de referencia
 * @param {number|null} high52 Máximo anual de 52 semanas
 * @param {number|null} fairValue Valor Justo del modelo fundamental
 * @returns {number|null} El precio objetivo de salida prudente redondeado a 2 decimales.
 */
export function calculatePrudentTargetExit(buyPrice = null, high52 = null, fairValue = null) {
  const bp = buyPrice && buyPrice > 0 ? Number(buyPrice) : null;
  const fv = fairValue && fairValue > 0 ? Number(fairValue) : null;
  const h52 = high52 && high52 > 0 ? Number(high52) : null;

  if (!bp) {
    if (!fv) return null;
    const baseExit = Number((fv * 0.92).toFixed(2));
    return h52 ? Number(Math.min(baseExit, h52 * 0.988).toFixed(2)) : baseExit;
  }

  const rawUpside = fv ? (fv - bp) / bp : 0.10;
  let prudentUpside;

  if (!fv || rawUpside <= 0.03) {
    prudentUpside = 0.10;
  } else if (rawUpside <= 0.12) {
    prudentUpside = Math.max(0.04, rawUpside - 0.01);
  } else {
    prudentUpside = 0.09 + (rawUpside - 0.10) * 0.40;
    prudentUpside = Math.min(prudentUpside, 0.22);
  }

  let target = bp * (1 + prudentUpside);

  if (h52 && h52 > bp * 1.04) {
    target = Math.min(target, h52 * 0.988);
  }

  return Number(target.toFixed(2));
}

/**
 * Busca activos financieros combinando base de datos local SQLite,
 * el universo S&P 500 auditado y la API de búsqueda de Yahoo Finance.
 */
export async function searchMarketAssets(query) {
  if (!query || query.trim().length === 0) return [];
  const q = query.replace(/[,;:\s]+$/g, '').replace(/^[,;:\s]+/g, '').trim();
  if (!q) return [];
  const qUpper = q.toUpperCase();
  const results = [];
  const seenTickers = new Set();

  // 1. Búsqueda local en base de datos SQLite (portfolio_trades y market_quotes)
  try {
    const localQuotes = db.prepare(`
      SELECT DISTINCT ticker, currency, current_price
      FROM market_quotes
      WHERE UPPER(ticker) LIKE ?
      LIMIT 6
    `).all(`%${qUpper}%`);

    for (const m of localQuotes) {
      const sym = m.ticker.toUpperCase();
      if (!seenTickers.has(sym)) {
        seenTickers.add(sym);
        results.push({
          ticker: sym,
          name: sym,
          currency: m.currency || 'USD',
          exchange: 'BBDD Local',
          type: 'EQUITY',
          price: m.current_price,
          isLocal: true,
          hasInstitutionalAudit: false
        });
      }
    }

    const localTrades = db.prepare(`
      SELECT DISTINCT ticker, company_name, currency
      FROM portfolio_trades
      WHERE UPPER(ticker) LIKE ? OR UPPER(company_name) LIKE ?
      LIMIT 6
    `).all(`%${qUpper}%`, `%${qUpper}%`);

    for (const t of localTrades) {
      const sym = t.ticker.toUpperCase();
      if (!seenTickers.has(sym)) {
        seenTickers.add(sym);
        results.push({
          ticker: sym,
          name: t.company_name || sym,
          currency: t.currency || 'EUR',
          exchange: 'En Cartera',
          type: 'EQUITY',
          price: null,
          isLocal: true,
          hasInstitutionalAudit: false
        });
      } else {
        const item = results.find(r => r.ticker === sym);
        if (item && t.company_name) item.name = t.company_name;
      }
    }
  } catch (err) {
    console.warn('[MarketService] Error buscando en SQLite local:', err.message);
  }

  // 2. Búsqueda en los universos multi-mercado auditados (S&P 500, NASDAQ-100, IBEX 35)
  const universesConfig = [
    { file: 'sp500_universe.json', name: 'S&P 500', currency: 'USD' },
    { file: 'nasdaq_universe.json', name: 'NASDAQ-100', currency: 'USD' },
    { file: 'ibex35_universe.json', name: 'IBEX 35', currency: 'EUR' }
  ];

  for (const uConfig of universesConfig) {
    try {
      const uPath = path.resolve(__dirname, 'data', uConfig.file);
      if (fs.existsSync(uPath)) {
        const uList = JSON.parse(fs.readFileSync(uPath, 'utf-8'));
        const sortedQ = qUpper.length >= 3 && qUpper.length <= 6 ? qUpper.split('').sort().join('') : null;
        const matches = uList.filter(e => {
          const sym = (e.ticker || '').toUpperCase();
          if (sym.includes(qUpper) || (e.nombre && e.nombre.toLowerCase().includes(q.toLowerCase()))) return true;
          if (sortedQ && sym.length === qUpper.length && sym.split('').sort().join('') === sortedQ) return true;
          return false;
        }).slice(0, 6);

        for (const emp of matches) {
          const sym = emp.ticker.toUpperCase();
          if (seenTickers.has(sym)) {
            const existing = results.find(r => r.ticker === sym);
            if (existing) {
              existing.name = emp.nombre || existing.name;
              existing.sector = emp.sector || existing.sector;
              existing.hasInstitutionalAudit = true;
              existing.exchange = uConfig.name;
            }
          } else {
            seenTickers.add(sym);
            results.push({
              ticker: sym,
              name: emp.nombre || sym,
              currency: emp.currency || uConfig.currency,
              exchange: uConfig.name,
              type: 'EQUITY',
              sector: emp.sector || 'General',
              price: emp.precio_cierre_P0,
              isLocal: true,
              hasInstitutionalAudit: true
            });
          }
        }
      }
    } catch (err) {
      console.warn(`[MarketService] Error buscando en universo ${uConfig.name}:`, err.message);
    }
  }

  // 3. Búsqueda remota en Yahoo Finance (Mercado Global en tiempo real)
  try {
    const searchUrl = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=10&newsCount=0`;
    const resp = await fetch(searchUrl, {
      headers: { 'User-Agent': USER_AGENT }
    });
    if (resp.ok) {
      const data = await resp.json();
      const quotes = data?.quotes || [];
      for (const item of quotes) {
        const sym = item.symbol?.toUpperCase();
        if (sym && !seenTickers.has(sym)) {
          seenTickers.add(sym);
          results.push({
            ticker: sym,
            name: item.longname || item.shortname || sym,
            currency: 'USD',
            exchange: item.exchDisp || item.exchange || 'Mercado Global',
            type: item.quoteType || 'EQUITY',
            sector: item.sector || null,
            price: null,
            isLocal: false,
            hasInstitutionalAudit: false
          });
        }
      }
    }
  } catch (err) {
    console.warn('[MarketService] Error en búsqueda de Yahoo Finance:', err.message);
  }

  return results.slice(0, 15);
}



