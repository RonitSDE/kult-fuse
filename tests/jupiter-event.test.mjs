import test from 'node:test';
import assert from 'node:assert/strict';
import { JupiterEventSource, yesQuoteFromJupiterBook, listJupiterMarkets, JUPITER_PREDICTION_URL } from '../src/adapters/event/jupiter-event.mjs';

const M = 'POLY-7397584';
const E = 'POLY-7397500';
const market = { provider: 'polymarket', marketId: M, status: 'open', result: null, title: '70', closeTime: 1796403600,
  rulesPrimary: 'Resolves YES if SOL/USDT closes above 70…', pricing: { buyYesPriceUsd: 570000, sellYesPriceUsd: 520000 } };
const event = { eventId: E, metadata: { title: 'Solana above ___ on December 4?' } };
const bookA = { yes_dollars: [['0.4500', 150], ['0.5200', 35]], no_dollars: [['0.3800', 5000], ['0.4300', 85]] };
const bookB = { yes_dollars: [['0.5300', 100]], no_dollars: [['0.4300', 85]] };

function fakeFetch(state) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, headers: init?.headers });
    let body;
    if (url.includes('/orderbook/')) body = state.book;
    else if (url.includes(`/markets/${M}`)) body = state.market ?? market;
    else if (url.includes(`/events/${E}`)) body = event;
    else if (url.includes('/events?')) body = { data: [{ eventId: E, metadata: event.metadata, markets: [market, { ...market, marketId: 'POLY-1', status: 'closed' }] }], pagination: { hasNext: false } };
    if (body === undefined) return { ok: false, status: 404, text: async () => 'nope' };
    if (body instanceof Error) return { ok: false, status: state.status || 503, text: async () => 'blocked' };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return { impl, calls };
}

test('jupiter book → YES quote: ask is 1 − best NO bid, depth in USD; empty or crossed → null', () => {
  const q = yesQuoteFromJupiterBook(bookA);
  assert.equal(q.bid, 0.52);
  assert.equal(q.ask, 0.57);
  assert.ok(Math.abs(q.bidDepthUsd - 18.2) < 1e-9);
  assert.ok(Math.abs(q.askDepthUsd - 48.45) < 1e-9);
  assert.equal(yesQuoteFromJupiterBook({ yes_dollars: [], no_dollars: [['0.5', 1]] }), null);
  assert.equal(yesQuoteFromJupiterBook({ yes_dollars: [['0.7', 1]], no_dollars: [['0.5', 1]] }), null);
});

test('rejects missing or malformed ids', () => {
  assert.throws(() => new JupiterEventSource({}), /JUPITER_MARKET_ID is required/);
  assert.throws(() => new JupiterEventSource({ marketId: '../x' }), /not a valid/);
});

test('sends the API key header and builds the question from event + market titles', async () => {
  const f = fakeFetch({ book: bookA });
  const src = new JupiterEventSource({ marketId: M, eventId: E, apiKey: 'jup_test', fetchImpl: f.impl });
  const info = await src.init();
  assert.ok(f.calls[0].url.startsWith(JUPITER_PREDICTION_URL));
  assert.equal(f.calls[0].headers['x-api-key'], 'jup_test');
  assert.equal(info.question, 'Solana above ___ on December 4? — 70');
  assert.equal(info.endDateMs, 1796403600 * 1000);
  assert.equal(info.outcome, 'YES');
});

test('closed or resolved markets are refused', async () => {
  await assert.rejects(new JupiterEventSource({ marketId: M, fetchImpl: fakeFetch({ market: { ...market, status: 'closed' } }).impl }).init(), /closed/);
  await assert.rejects(new JupiterEventSource({ marketId: M, fetchImpl: fakeFetch({ market: { ...market, result: 'yes' } }).impl }).init(), /resolved yes/);
});

test('freshness: untrusted until the book moves; unchanged book holds; idle feed fails closed', async () => {
  const state = { book: bookA };
  let now = 2_000_000;
  const src = new JupiterEventSource({ marketId: M, fetchImpl: fakeFetch(state).impl, now: () => now, maxIdleSec: 60 });
  const first = await src.read();
  assert.equal(first.freshnessProven, false);
  assert.equal(first.freshnessBasis, 'AWAITING_FIRST_BOOK_UPDATE');
  assert.equal(first.source, `jupiter:${M}`);

  now += 3000; state.book = bookB;
  const moved = await src.read();
  assert.equal(moved.freshnessProven, true);
  assert.equal(moved.freshnessBasis, 'BOOK_CHANGED');
  assert.ok(moved.sequence > first.sequence);

  now += 3000;
  const same = await src.read();
  assert.equal(same.sequence, moved.sequence);
  assert.equal(same.freshnessBasis, 'BOOK_UNCHANGED');

  now += 61_000;
  const idle = await src.read();
  assert.equal(idle.freshnessProven, false);
  assert.equal(idle.freshnessBasis, 'BOOK_IDLE_TOO_LONG');
});

test('orderbook failure falls back to market pricing as display-only', async () => {
  const o = await new JupiterEventSource({ marketId: M, fetchImpl: fakeFetch({ book: new Error('x') }).impl }).read();
  assert.equal(o.bid, 0.52); assert.equal(o.ask, 0.57);
  assert.equal(o.freshnessProven, false);
  assert.equal(o.sequence, null);
});

test('a geo-block (403) explains itself', async () => {
  const f = fakeFetch({ market: new Error('x'), status: 403 });
  await assert.rejects(new JupiterEventSource({ marketId: M, fetchImpl: f.impl }).init(), /US\/KR IPs/);
});

test('lists only open markets with event ids', async () => {
  const out = await listJupiterMarkets({ fetchImpl: fakeFetch({}).impl });
  assert.equal(out.count, 1);
  assert.equal(out.markets[0].marketId, M);
  assert.equal(out.markets[0].eventId, E);
  assert.equal(out.markets[0].yesBid, 0.52);
  assert.equal(out.markets[0].yesAsk, 0.57);
});
