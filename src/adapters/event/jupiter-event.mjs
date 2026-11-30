/**
 * Jupiter Prediction Market event source (Solana-settled prediction markets).
 *
 * Base:     https://api.jup.ag/prediction/v1   (x-api-key: jup_…; server-side only)
 * Market:   GET /markets/{marketId}            status, closeTime (unix s), title, rulesPrimary, pricing
 * Event:    GET /events/{eventId}              metadata.title (the full question)
 * Book:     GET /orderbook/{marketId}          yes_dollars / no_dollars: [[price, size], ...] (bids)
 *
 * YES bid = best YES bid; YES ask = 1 − best NO bid. Depth = contracts × price in USD.
 * Note: Jupiter blocks the Prediction API from US and South Korean IPs.
 *
 * Freshness: the book carries no sequence. Each book is fingerprinted; when it changes the
 * sequence becomes the fetch time in ms (monotonic across restarts). An unchanged book keeps
 * its sequence, so the engine holds. The feed is trusted only after this process has seen the
 * book move, and only while the last move is within maxIdleSec. Fallback prices are display-only.
 */
export const JUPITER_PREDICTION_URL = 'https://api.jup.ag/prediction/v1';

const MAX_BODY = 512000;
const CLOSED = ['closed', 'cancelled', 'settled', 'resolved'];

export function validJupiterId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/.test(id);
}

const dollars = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
};
const micro = (v) => (v == null ? null : dollars(Number(v) / 1e6));

function bestBid(levels) {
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

/** Jupiter book → { bid, ask, bidDepthUsd, askDepthUsd } for YES, or null if a side is empty or crossed. */
export function yesQuoteFromJupiterBook(book) {
  const yes = bestBid(book?.yes_dollars);
  const no = bestBid(book?.no_dollars);
  if (!yes || !no) return null;
  const ask = Number((1 - no.price).toFixed(6));
  if (ask < yes.price) return null;
  return { bid: yes.price, ask, bidDepthUsd: yes.size * yes.price, askDepthUsd: no.size * ask };
}

export function jupiterBookFingerprint(book) {
  return JSON.stringify([book?.yes_dollars || [], book?.no_dollars || []]);
}

async function getJson(fetchImpl, url, apiKey, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { accept: 'application/json', ...(apiKey ? { 'x-api-key': apiKey } : {}) };
    const res = await fetchImpl(url, { headers, signal: controller.signal });
    const body = await res.text();
    if (!res.ok) {
      const hint = res.status === 403 ? ' (Jupiter blocks US/KR IPs: run the server outside those regions)' : res.status === 429 ? ' (rate limited: check JUPITER_API_KEY / plan)' : '';
      throw new Error(`Jupiter ${res.status}${hint}: ${body.slice(0, 160)}`);
    }
    if (body.length > MAX_BODY) throw new Error('Jupiter response too large');
    return JSON.parse(body);
  } finally {
    clearTimeout(timer);
  }
}

export class JupiterEventSource {
  constructor({ marketId, eventId, apiKey, baseUrl, maxIdleSec = 900, timeoutMs = 5000, fetchImpl = fetch, now = Date.now }) {
    if (!marketId) throw new Error('JUPITER_MARKET_ID is required: run `npm run markets:jupiter` (or open /api/debug/markets) to pick one');
    if (!validJupiterId(marketId)) throw new Error(`JUPITER_MARKET_ID "${marketId}" is not a valid Jupiter market id`);
    if (eventId && !validJupiterId(eventId)) throw new Error(`JUPITER_EVENT_ID "${eventId}" is not a valid Jupiter event id`);
    this.marketId = marketId;
    this.eventId = eventId || null;
    this.apiKey = apiKey || '';
    this.baseUrl = (baseUrl || JUPITER_PREDICTION_URL).replace(/\/$/, '');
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

  get(pathname) {
    return getJson(this.fetch, `${this.baseUrl}${pathname}`, this.apiKey, this.timeoutMs);
  }

  async market() {
    const m = await this.get(`/markets/${encodeURIComponent(this.marketId)}`);
    if (!m || m.marketId !== this.marketId) throw new Error(`Jupiter market not found: ${this.marketId}`);
    return m;
  }

  async init() {
    const m = await this.market();
    const status = String(m.status || '').toLowerCase();
    if (CLOSED.includes(status) || m.result) throw new Error(`Jupiter market ${this.marketId} is ${m.result ? `resolved ${m.result}` : status}`);
    let eventTitle = null;
    if (this.eventId) {
      try { const ev = await this.get(`/events/${encodeURIComponent(this.eventId)}`); eventTitle = ev?.metadata?.title || ev?.data?.metadata?.title || null; } catch { /* title is cosmetic */ }
    }
    const close = Number(m.closeTime);
    this.info = {
      marketId: m.marketId,
      eventId: this.eventId,
      provider: m.provider || null,
      question: [eventTitle, m.title].filter(Boolean).join(' — ') || m.marketId,
      outcome: 'YES',
      endDateMs: close > 0 ? close * 1000 : null,
      status: status || null,
      rules: m.rulesPrimary || null,
      url: null
    };
    return this.info;
  }

  async read() {
    if (!this.info) await this.init();
    const fetchedAtMs = this.now();
    let quote = null;
    let basis = 'UNVERIFIED_MARKET_FALLBACK';
    try {
      const book = await this.get(`/orderbook/${encodeURIComponent(this.marketId)}`);
      quote = yesQuoteFromJupiterBook(book);
      if (quote) {
        const fp = jupiterBookFingerprint(book);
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
    } catch { /* fallback below: display only */ }

    const source = `jupiter:${this.marketId}`;
    if (!quote) {
      const m = await this.market();
      const bid = micro(m.pricing?.sellYesPriceUsd);
      const ask = micro(m.pricing?.buyYesPriceUsd);
      if (bid == null || ask == null || ask < bid) throw new Error(`Jupiter market ${this.marketId} has no usable YES price`);
      return { bid, ask, bidDepthUsd: null, askDepthUsd: null, observedAtMs: null, sequence: null, bookSequence: null,
        sequenceAdvanced: false, lastAdvanceAtMs: this.lastAdvanceAtMs, freshnessProven: false,
        freshnessBasis: 'UNVERIFIED_MARKET_FALLBACK', source };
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
      source
    };
  }
}

/** Open markets in a category/subcategory (default: crypto / sol), for picking JUPITER_MARKET_ID. */
export async function listJupiterMarkets({ category = 'crypto', subcategory = 'sol', search = '', provider = '', apiKey = '', baseUrl, fetchImpl = fetch, timeoutMs = 15000, maxEvents = 200 } = {}) {
  const base = (baseUrl || JUPITER_PREDICTION_URL).replace(/\/$/, '');
  const needle = String(search || '').toLowerCase();
  const rows = [];
  const pageSize = 50;
  for (let start = 0; start < maxEvents; start += pageSize) {
    const qs = new URLSearchParams({ category, includeMarkets: 'true', start: String(start), end: String(start + pageSize) });
    if (subcategory) qs.set('subcategory', subcategory);
    if (provider) qs.set('provider', provider);
    const body = await getJson(fetchImpl, `${base}/events?${qs}`, apiKey, timeoutMs);
    const events = body?.data || [];
    for (const ev of events) {
      for (const m of ev.markets || []) {
        if (String(m.status || '').toLowerCase() !== 'open') continue;
        const title = [ev.metadata?.title, m.title].filter(Boolean).join(' — ');
        if (needle && !`${title} ${m.marketId}`.toLowerCase().includes(needle)) continue;
        const close = Number(m.closeTime);
        rows.push({ marketId: m.marketId, eventId: ev.eventId, provider: m.provider || null, title,
          closes: close > 0 ? new Date(close * 1000).toISOString() : null,
          yesBid: micro(m.pricing?.sellYesPriceUsd), yesAsk: micro(m.pricing?.buyYesPriceUsd), volume: m.pricing?.volume ?? null });
      }
    }
    if (events.length < pageSize || body?.pagination?.hasNext === false) break;
  }
  rows.sort((a, b) => String(a.closes).localeCompare(String(b.closes)));
  return { host: base, category, subcategory: subcategory || null, search: needle || null, count: rows.length, markets: rows };
}
