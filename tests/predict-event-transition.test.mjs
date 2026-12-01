import test from 'node:test';
import assert from 'node:assert/strict';
import { eventState, eventPollMs, createMarketSync, upsertMarket } from '../apps/predict/src/event-phase.js';

const now = 1_800_000_000;
const event = { slug: 'final', vaultPda: 'VAULT' };
const openVault = { vaultPda: 'VAULT', launched: false, commitEndTs: now + 600 };
const launchedVault = { vaultPda: 'VAULT', launched: true, market: 'MKT', commitEndTs: now - 5 };
const liveMarket = { marketPda: 'MKT', resolved: false, endTs: now + 3600 };

test('vault-only event walks funding → launching → opening → live without a reload', () => {
  assert.equal(eventState({ event, now }).phase, 'loading');
  assert.equal(eventState({ event, vaults: [openVault], now }).phase, 'funding');
  assert.equal(eventState({ event, vaults: [{ ...openVault, commitEndTs: now - 1 }], now }).phase, 'launching');
  const opening = eventState({ event, vaults: [launchedVault], now });
  assert.equal(opening.phase, 'opening');
  assert.equal(opening.marketPda, 'MKT', 'the launched market is known before it is loaded');
  assert.equal(eventState({ event, vaults: [launchedVault], markets: [liveMarket], now }).phase, 'live');
  assert.equal(eventState({ event, vaults: [launchedVault], markets: [{ ...liveMarket, endTs: now - 1 }], now }).phase, 'closed');
  assert.equal(eventState({ event, vaults: [launchedVault], markets: [{ ...liveMarket, resolved: true }], now }).phase, 'resolved');
});

test('polling speeds up around the launch and relaxes once live', () => {
  assert.equal(eventPollMs({ phase: 'opening', now }), 5_000);
  assert.equal(eventPollMs({ phase: 'launching', now }), 5_000);
  assert.equal(eventPollMs({ phase: 'funding', vault: { commitEndTs: now + 60 }, now }), 5_000);
  assert.equal(eventPollMs({ phase: 'funding', vault: { commitEndTs: now + 3600 }, now }), 30_000);
  assert.equal(eventPollMs({ phase: 'live', now }), 30_000);
});

test('a failed read of the launched market is retried with backoff, then delivered once', async () => {
  let t = 0, calls = 0; const delivered = [];
  const sync = createMarketSync({
    clock: () => t,
    fetchMarket: async pda => { calls += 1; if (calls < 3) throw Error('rpc lag'); return { marketPda: pda }; },
    onMarket: m => delivered.push(m.marketPda)
  });
  assert.equal(await sync.sync('MKT'), false);           // first read fails
  assert.equal(await sync.sync('MKT'), false);           // inside backoff: no new request
  assert.equal(calls, 1);
  t = 2_000; assert.equal(await sync.sync('MKT'), false); // second read fails
  t = 6_000; assert.equal(await sync.sync('MKT'), true);  // third succeeds
  assert.deepEqual(delivered, ['MKT']);
  t = 60_000; assert.equal(await sync.sync('MKT'), false); // already delivered: no repeat
  assert.equal(calls, 3);
});

test('concurrent renders share one in-flight read', async () => {
  let release, calls = 0;
  const sync = createMarketSync({
    fetchMarket: () => { calls += 1; return new Promise(r => { release = r; }); },
    onMarket: () => {}
  });
  const a = sync.sync('MKT'), b = sync.sync('MKT');
  release({ marketPda: 'MKT' });
  assert.deepEqual(await Promise.all([a, b]), [true, false]);
  assert.equal(calls, 1);
});

test('a read that returns a different market is not accepted', async () => {
  const delivered = [];
  const sync = createMarketSync({ fetchMarket: async () => ({ marketPda: 'OTHER' }), onMarket: m => delivered.push(m) });
  assert.equal(await sync.sync('MKT'), false);
  assert.deepEqual(delivered, []);
});

test('upsertMarket replaces a stale copy in place or adds the new market first', () => {
  const list = [{ marketPda: 'A', v: 1 }, { marketPda: 'B', v: 1 }];
  assert.deepEqual(upsertMarket(list, { marketPda: 'B', v: 2 }).map(m => `${m.marketPda}${m.v}`), ['A1', 'B2']);
  assert.deepEqual(upsertMarket(list, { marketPda: 'C', v: 1 }).map(m => m.marketPda), ['C', 'A', 'B']);
  assert.equal(list[1].v, 1, 'input list is not mutated');
});

test('submission checker recognises the built homepage by its marker, not its brand copy', async () => {
  const { isFuseHomepage } = await import('../src/predict/lifecycle-proof.mjs');
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../apps/predict/index.html', import.meta.url), 'utf8');
  assert.equal(isFuseHomepage(html), true, 'source homepage carries the marker');
  assert.equal(html.includes('KULT'), false, 'visible homepage no longer carries the old brand');
  assert.equal(isFuseHomepage(html.replace('name="fuse-app"', 'name="other-app"')), false);
  assert.equal(isFuseHomepage('<meta name="fuse-app" content="predict-arena">'), false, 'needs the real page, not just the tag');
  assert.equal(isFuseHomepage(undefined), false);
});
