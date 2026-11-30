import test from 'node:test';
import assert from 'node:assert/strict';
import { KalshiEventSource, yesQuoteFromKalshiBook, listKalshiMarkets } from '../src/adapters/event/kalshi-event.mjs';
import { KALSHI_PUBLIC_PROD } from '../src/adapters/event/kalshi-observer.mjs';

const T = 'KXSOL-26DEC31-T150';
const market = { ticker: T, event_ticker: 'KXSOL-26DEC31', title: 'SOL price on Dec 31?', yes_sub_title: '$150 or above', status: 'active',
  close_time: '2026-12-31T21:00:00Z', yes_bid_dollars: '0.4100', yes_ask_dollars: '0.4400', rules_primary: 'Resolves YES if…' };
const bookA = { orderbook_fp: { yes_dollars: [['0.4000', '900.00'], ['0.4100', '300.00']], no_dollars: [['0.5500', '50.00'], ['0.5700', '200.00']] } };
const bookB = { orderbook_fp: { yes_dollars: [['0.4200', '100.00']], no_dollars: [['0.5700', '200.00']] } };

function fakeFetch(state) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    let body;
    if (url.endsWith('/orderbook')) body = state.book;
    else if (url.includes(`/markets/${T}`)) body = { market: state.market ?? market };
    else if (url.includes('/markets?')) body = { markets: [market] };
    if (body === undefined) return { ok: false, status: 404, text: async () => 'nope' };
    if (body instanceof Error) return { ok: false, status: 503, text: async () => 'down' };
    return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
  };
  return { impl, calls };
}

test('kalshi book → YES quote: ask is 1 − best NO bid, depth in USD; empty or crossed → null', () => {
  const q = yesQuoteFromKalshiBook(bookA);
  assert.equal(q.bid, 0.41);
  assert.equal(q.ask, 0.43);
  assert.ok(Math.abs(q.bidDepthUsd - 123) < 1e-9);
  assert.ok(Math.abs(q.askDepthUsd - 86) < 1e-9);
  assert.equal(yesQuoteFromKalshiBook({ orderbook_fp: { yes_dollars: [], no_dollars: [['0.5', '1']] } }), null);
  assert.equal(yesQuoteFromKalshiBook({ orderbook_fp: { yes_dollars: [['0.7', '1']], no_dollars: [['0.5', '1']] } }), null);
});

test('rejects missing or malformed tickers', () => {
  assert.throws(() => new KalshiEventSource({}), /KALSHI_MARKET_TICKER is required/);
  assert.throws(() => new KalshiEventSource({ ticker: '../etc' }), /not a valid/);
});

test('binds market metadata from the public prod host, no key', async () => {
  const f = fakeFetch({ book: bookA });
  const src = new KalshiEventSource({ ticker: T, fetchImpl: f.impl });
  const info = await src.init();
  assert.ok(f.calls[0].startsWith(KALSHI_PUBLIC_PROD));
  assert.equal(info.question, 'SOL price on Dec 31? — $150 or above');
  assert.equal(info.endDateMs, Date.parse('2026-12-31T21:00:00Z'));
  assert.equal(info.outcome, 'YES');
});

test('closed markets are refused', async () => {
  const f = fakeFetch({ book: bookA, market: { ...market, status: 'settled' } });
  await assert.rejects(new KalshiEventSource({ ticker: T, fetchImpl: f.impl }).init(), /settled/);
});

test('freshness: untrusted until the book moves; unchanged book holds the same sequence; idle feed fails closed', async () => {
  const state = { book: bookA };
  let now = 1_000_000;
  const f = fakeFetch(state);
  const src = new KalshiEventSource({ ticker: T, fetchImpl: f.impl, now: () => now, maxIdleSec: 60 });

  const first = await src.read();
  assert.equal(first.freshnessProven, false);
  assert.equal(first.freshnessBasis, 'AWAITING_FIRST_BOOK_UPDATE');
  assert.equal(first.source, `kalshi:${T}`);

  now += 5000; state.book = bookB;
  const moved = await src.read();
  assert.equal(moved.freshnessProven, true);
  assert.equal(moved.freshnessBasis, 'BOOK_CHANGED');
  assert.equal(moved.observedAtMs, now);
  assert.ok(Number.isSafeInteger(moved.sequence) && moved.sequence > first.sequence);

  now += 5000;
  const same = await src.read();
  assert.equal(same.freshnessBasis, 'BOOK_UNCHANGED');
  assert.equal(same.sequence, moved.sequence, 'unchanged book keeps its sequence, so the engine holds');
  assert.equal(same.freshnessProven, true);

  now += 61_000;
  const idle = await src.read();
  assert.equal(idle.freshnessProven, false);
  assert.equal(idle.freshnessBasis, 'BOOK_IDLE_TOO_LONG');
});

test('book outage falls back to market prices as display-only', async () => {
  const f = fakeFetch({ book: new Error('down') });
  const o = await new KalshiEventSource({ ticker: T, fetchImpl: f.impl }).read();
  assert.equal(o.bid, 0.41); assert.equal(o.ask, 0.44);
  assert.equal(o.freshnessProven, false);
  assert.equal(o.sequence, null);
  assert.equal(o.freshnessBasis, 'UNVERIFIED_MARKET_FALLBACK');
});

test('lists open markets for picking a ticker', async () => {
  const f = fakeFetch({ book: bookA });
  const out = await listKalshiMarkets({ series: 'KXSOL', fetchImpl: f.impl });
  assert.equal(out.count, 1);
  assert.equal(out.markets[0].ticker, T);
  assert.equal(out.markets[0].yesBid, 0.41);
  assert.match(f.calls[0], /series_ticker=KXSOL&status=open&limit=1000/);
});

test('accepts real tickers with decimal strikes', () => {
  assert.doesNotThrow(() => new KalshiEventSource({ ticker: 'KXSOLD-26NOV3011-T69.7499' }));
});
