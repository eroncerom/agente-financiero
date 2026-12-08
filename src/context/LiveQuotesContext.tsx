import React, { createContext, useContext, useState, useCallback, useMemo } from 'react';
import { Currency } from '../types';

export interface LiveQuoteEntry {
  price: number;
  currency?: Currency;
  fxEurUsd?: number;
  high52?: number;
  low52?: number;
  fairValue?: number;
  updatedAt: number;
}

export interface LiveQuoteUpdate {
  price?: number | null;
  currency?: string | null;
  fxEurUsd?: number | null;
  high52?: number | null;
  low52?: number | null;
  fairValue?: number | null;
  updatedAt?: number;
}

interface LiveQuotesContextValue {
  quotes: Map<string, LiveQuoteEntry>;
  updateLiveQuote: (ticker: string | undefined | null, partial: LiveQuoteUpdate) => void;
  updateBatchQuotes: (
    batch: Record<string, LiveQuoteUpdate> | Map<string, LiveQuoteUpdate>
  ) => void;
  getLiveEntry: (ticker: string | undefined | null) => LiveQuoteEntry | undefined;
  getLivePrice: (ticker: string | undefined | null, fallback?: number) => number;
  getLiveCurrency: (ticker: string | undefined | null, fallback?: Currency) => Currency;
}

function normalizeTicker(ticker: string | undefined | null): string {
  return (ticker || '').trim().toUpperCase();
}

function normalizeCurrency(
  raw: string | null | undefined,
  ticker?: string
): Currency | undefined {
  if (raw === 'EUR' || raw === '€') return 'EUR';
  if (raw === 'USD' || raw === '$') return 'USD';
  if (ticker && ticker.endsWith('.MC')) return 'EUR';
  return undefined;
}

function isValidPositive(val: number | null | undefined): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0;
}

function mergeEntry(
  ticker: string,
  prev: LiveQuoteEntry | undefined,
  partial: LiveQuoteUpdate,
  now: number
): { next: LiveQuoteEntry; changed: boolean } | null {
  const nextPrice = isValidPositive(partial.price) ? partial.price : prev?.price;
  if (!isValidPositive(nextPrice)) {
    return null;
  }

  const normCurr = normalizeCurrency(partial.currency, ticker) ?? prev?.currency;
  const nextFx = isValidPositive(partial.fxEurUsd) ? partial.fxEurUsd : prev?.fxEurUsd;
  const nextHigh52 = isValidPositive(partial.high52) ? partial.high52 : prev?.high52;
  const nextLow52 = isValidPositive(partial.low52) ? partial.low52 : prev?.low52;
  const nextFv = isValidPositive(partial.fairValue) ? partial.fairValue : prev?.fairValue;

  const changed =
    !prev ||
    Math.abs(prev.price - nextPrice) > 1e-6 ||
    prev.currency !== normCurr ||
    prev.fxEurUsd !== nextFx ||
    prev.high52 !== nextHigh52 ||
    prev.low52 !== nextLow52 ||
    prev.fairValue !== nextFv;

  return {
    next: {
      price: nextPrice,
      currency: normCurr,
      fxEurUsd: nextFx,
      high52: nextHigh52,
      low52: nextLow52,
      fairValue: nextFv,
      updatedAt: partial.updatedAt ?? now
    },
    changed
  };
}

const defaultContextValue: LiveQuotesContextValue = {
  quotes: new Map(),
  updateLiveQuote: () => {},
  updateBatchQuotes: () => {},
  getLiveEntry: () => undefined,
  getLivePrice: (_ticker, fallback = 0) => fallback,
  getLiveCurrency: (ticker, fallback = 'USD') =>
    normalizeTicker(ticker).endsWith('.MC') ? 'EUR' : fallback
};

const LiveQuotesContext = createContext<LiveQuotesContextValue>(defaultContextValue);

export const LiveQuotesProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [quotes, setQuotes] = useState<Map<string, LiveQuoteEntry>>(() => new Map());

  const updateLiveQuote = useCallback(
    (ticker: string | undefined | null, partial: LiveQuoteUpdate) => {
      const key = normalizeTicker(ticker);
      if (!key || !partial) return;

      setQuotes((prevMap) => {
        const merged = mergeEntry(key, prevMap.get(key), partial, Date.now());
        if (!merged || !merged.changed) return prevMap;
        const nextMap = new Map(prevMap);
        nextMap.set(key, merged.next);
        return nextMap;
      });
    },
    []
  );

  const updateBatchQuotes = useCallback(
    (batch: Record<string, LiveQuoteUpdate> | Map<string, LiveQuoteUpdate>) => {
      if (!batch) return;
      const entries: Array<[string, LiveQuoteUpdate]> =
        batch instanceof Map ? Array.from(batch.entries()) : Object.entries(batch);
      if (entries.length === 0) return;

      setQuotes((prevMap) => {
        const now = Date.now();
        let mutated = false;
        let nextMap = prevMap;

        for (const [rawTicker, partial] of entries) {
          const key = normalizeTicker(rawTicker);
          if (!key || !partial) continue;
          const merged = mergeEntry(key, nextMap.get(key), partial, now);
          if (merged && merged.changed) {
            if (!mutated) {
              nextMap = new Map(prevMap);
              mutated = true;
            }
            nextMap.set(key, merged.next);
          }
        }

        return mutated ? nextMap : prevMap;
      });
    },
    []
  );

  const getLiveEntry = useCallback(
    (ticker: string | undefined | null): LiveQuoteEntry | undefined => {
      const key = normalizeTicker(ticker);
      if (!key) return undefined;
      return quotes.get(key);
    },
    [quotes]
  );

  const getLivePrice = useCallback(
    (ticker: string | undefined | null, fallback: number = 0): number => {
      const key = normalizeTicker(ticker);
      if (!key) return fallback;
      const entry = quotes.get(key);
      if (entry && isValidPositive(entry.price)) {
        return entry.price;
      }
      return fallback;
    },
    [quotes]
  );

  const getLiveCurrency = useCallback(
    (ticker: string | undefined | null, fallback: Currency = 'USD'): Currency => {
      const key = normalizeTicker(ticker);
      if (!key) return fallback;
      const entry = quotes.get(key);
      if (entry?.currency) return entry.currency;
      if (key.endsWith('.MC')) return 'EUR';
      return fallback;
    },
    [quotes]
  );

  const value = useMemo<LiveQuotesContextValue>(
    () => ({
      quotes,
      updateLiveQuote,
      updateBatchQuotes,
      getLiveEntry,
      getLivePrice,
      getLiveCurrency
    }),
    [quotes, updateLiveQuote, updateBatchQuotes, getLiveEntry, getLivePrice, getLiveCurrency]
  );

  return <LiveQuotesContext.Provider value={value}>{children}</LiveQuotesContext.Provider>;
};

export function useLiveQuotes(): LiveQuotesContextValue {
  return useContext(LiveQuotesContext);
}
