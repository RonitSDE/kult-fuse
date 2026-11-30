/**
 * Kalshi direct event source: reads a Kalshi market's YES book from Kalshi's public REST API.
 * No API key: market data and orderbooks are public. Replaces the deprecated DFlow
 * prediction-markets API as the trading signal.
 *
 * Metadata: GET /markets/{ticker}            status, close_time, title, yes_bid/ask_dollars
 * Book:     GET /markets/{ticker}/orderbook  orderbook_fp.{yes_dollars,no_dollars}: [[price, size], ...]
 *
 * A YES ask is the complement of the best NO bid. Depth is contracts × price in USD.
 *
 * Freshness: Kalshi's book carries no sequence number. The source fingerprints each book;
 * when the fingerprint changes, the sequence becomes the fetch time in ms (monotonic and
 * safe across restarts, since the engine persists the last accepted sequence). An unchanged
 * book keeps its sequence, so the engine holds and writes nothing on-chain. As with DFlow,
 * the feed is trusted only after this process has seen the book move, and only while the
 * last move is within maxIdleSec. Metadata fallback quotes are display-only.
 */
import { KALSHI_PUBLIC_PROD, KALSHI_PUBLIC_DEMO, validKalshiTicker } from './kalshi-observer.mjs';

const MAX_BODY = 256000;
const CLOSED = ['closed', 'settled', 'finalized', 'determined', 'halted'];

const dollars = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
};

function bestLevel(levels) {
  if (!Array.isArray(levels)) return null;
  let best = null;
  for (const lvl of levels) {
    if (!Array.isArray(lvl)) continue;
    const price = dollars(lvl[0]);
    const size = Number(lvl[1]);
    if (price == null || !(size > 0)) continue;
    if (!best || price > best.price) best = { price, size };
  }
  return best;
}

/** Kalshi book → { bid, ask, bidDepthUsd, askDepthUsd } for YES, or null if a side is empty or crossed. */
export function yesQuoteFromKalshiBook(json) {
  const yes = bestLevel(json?.orderbook_fp?.yes_dollars);
  const no = bestLevel(json?.orderbook_fp?.no_dollars);
  if (!yes || !no) return null;
  const ask = Number((1 - no.price).toFixed(6));
  if (ask < yes.price) return null;
  return { bid: yes.price, ask, bidDepthUsd: yes.size * yes.price, askDepthUsd: no.size * ask };
}

export function kalshiBookFingerprint(json) {
  const fp = json?.orderbook_fp || {};
  return JSON.stringify([fp.yes_dollars || [], fp.no_dollars || []]);
}

export class KalshiEventSource {
  constructor({ ticker, environment = 'production', baseUrl, maxIdleSec = 900, timeoutMs = 5000, fetchImpl = fetch, now = Date.now }) {
    if (!ticker) throw new Error('KALSHI_MARKET_TICKER is required: run `npm run markets:kalshi` to pick one');
    if (!validKalshiTicker(ticker)) throw new Error(`KALSHI_MARKET_TICKER "${ticker}" is not a valid Kalshi market ticker`);
    this.ticker = ticker;
    this.baseUrl = (baseUrl || (environment === 'demo' ? KALSHI_PUBLIC_DEMO : KALSHI_PUBLIC_PROD)).replace(/\/$/, '');
    this.maxIdleSec = Number(maxIdleSec) > 0 ? Number(maxIdleSec) : 900;
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
    this.now = now;
    this.info = null;
    this.lastFingerprint = null;
    this.sequence = null;
    this.hasObservedAdvance = false;
    this.lastAdvanceAtMs = null;
  }

  async getJson(pathname) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetch(`${this.baseUrl}${pathname}`, { headers: { accept: 'application/json' }, signal: controller.signal });
      if (!res.ok) throw new Error(`Kalshi ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const body = await res.text();
      if (body.length > MAX_BODY) throw new Error('Kalshi response too large');
      return JSON.parse(body);
    } finally {
      clearTimeout(timer);
    }
  }

  async market() {
    const json = await this.getJson(`/markets/${encodeURIComponent(this.ticker)}`);
    const m = json?.market;
    if (!m || m.ticker !== this.ticker) throw new Error(`Kalshi market not found: ${this.ticker}`);
    return m;
  }

  async init() {
    const m = await this.market();
    const status = String(m.status || '').toLowerCase();
    if (CLOSED.includes(status)) throw new Error(`Kalshi market ${this.ticker} is ${status}`);
    const end = Date.parse(m.close_time || '');
    this.info = {
      ticker: m.ticker,
      eventTicker: m.event_ticker || null,
      question: [m.title, m.yes_sub_title].filter(Boolean).join(' — ') || m.ticker,
      outcome: 'YES',
      endDateMs: Number.isFinite(end) ? end : null,
      status: status || null,
      rules: m.rules_primary || null,
      url: m.event_ticker ? `https://kalshi.com/markets/${String(m.event_ticker).toLowerCase()}` : null
    };
    return this.info;
  }

  async read() {
    if (!this.info) await this.init();
    const fetchedAtMs = this.now();
    let quote = null;
    let basis = 'UNVERIFIED_MARKET_FALLBACK';
    try {
      const book = await this.getJson(`/markets/${encodeURIComponent(this.ticker)}/orderbook`);
      quote = yesQuoteFromKalshiBook(book);
      if (quote) {
        const fp = kalshiBookFingerprint(book);
        if (this.lastFingerprint === null) {
          basis = 'AWAITING_FIRST_BOOK_UPDATE';
          this.sequence = fetchedAtMs;
        } else if (fp !== this.lastFingerprint) {
          basis = 'BOOK_CHANGED';
          this.sequence = Math.max(fetchedAtMs, (this.sequence || 0) + 1);
          this.hasObservedAdvance = true;
          this.lastAdvanceAtMs = fetchedAtMs;
        } else {
          basis = 'BOOK_UNCHANGED';
        }
        this.lastFingerprint = fp;
      }
    } catch { /* metadata fallback below: display only */ }

    if (!quote) {
      const m = await this.market();
      const bid = dollars(m.yes_bid_dollars);
      const ask = dollars(m.yes_ask_dollars);
      if (bid == null || ask == null || ask < bid) throw new Error(`Kalshi market ${this.ticker} has no usable YES bid/ask`);
      return { bid, ask, bidDepthUsd: null, askDepthUsd: null, observedAtMs: null, sequence: null, bookSequence: null,
        sequenceAdvanced: false, lastAdvanceAtMs: this.lastAdvanceAtMs, freshnessProven: false,
        freshnessBasis: 'UNVERIFIED_MARKET_FALLBACK', source: `kalshi:${this.ticker}` };
    }

    const live = this.hasObservedAdvance && fetchedAtMs - (this.lastAdvanceAtMs || 0) <= this.maxIdleSec * 1000;
    const trusted = live && (basis === 'BOOK_CHANGED' || basis === 'BOOK_UNCHANGED');
    return {
      ...quote,
      observedAtMs: trusted ? fetchedAtMs : null,
      sequence: this.sequence,
      bookSequence: this.sequence,
      sequenceAdvanced: basis === 'BOOK_CHANGED',
      lastAdvanceAtMs: this.lastAdvanceAtMs,
      freshnessProven: trusted,
      freshnessBasis: !live && this.hasObservedAdvance ? 'BOOK_IDLE_TOO_LONG' : basis,
      source: `kalshi:${this.ticker}`
    };
  }
}

/** Active markets for the given series, YES-quoted, for picking KALSHI_MARKET_TICKER. */
export async function listKalshiMarkets({ series = 'KXSOLD,KXSOL,KXSOLMAXY,KXSOLMINY', search = '', environment = 'production', baseUrl, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const base = (baseUrl || (environment === 'demo' ? KALSHI_PUBLIC_DEMO : KALSHI_PUBLIC_PROD)).replace(/\/$/, '');
  const needle = String(search || '').toLowerCase();
  const rows = [];
  for (const s of String(series).split(',').map((x) => x.trim()).filter(Boolean)) {
    // Kalshi pages at most 1000 per call; follow the cursor so later-dated markets are not cut off.
    const markets = [];
    let cursor = '';
    for (let page = 0; page < 10; page++) {
      const res = await fetchImpl(`${base}/markets?series_ticker=${encodeURIComponent(s)}&status=open&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`Kalshi ${res.status} listing ${s}`);
      const body = await res.json();
      markets.push(...(body.markets || []));
      cursor = body.cursor || '';
      if (!cursor || !(body.markets || []).length) break;
    }
    for (const m of markets) {
      const text = `${m.title || ''} ${m.yes_sub_title || ''} ${m.ticker}`.toLowerCase();
      if (needle && !text.includes(needle)) continue;
      rows.push({ ticker: m.ticker, series: s, title: [m.title, m.yes_sub_title].filter(Boolean).join(' — '), closes: m.close_time || null,
        yesBid: dollars(m.yes_bid_dollars), yesAsk: dollars(m.yes_ask_dollars), volume: m.volume_fp ?? m.volume ?? null, openInterest: m.open_interest_fp ?? m.open_interest ?? null });
    }
  }
  rows.sort((a, b) => String(a.closes).localeCompare(String(b.closes)));
  return { host: base, series, search: needle || null, count: rows.length, markets: rows };
}
