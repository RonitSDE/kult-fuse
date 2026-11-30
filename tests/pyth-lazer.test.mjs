import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchLazerUpdate } from '../src/adapters/perp/pyth-lazer.mjs';
import { VelocityPerpAdapter } from '../src/adapters/perp/velocity-perp.mjs';

const ok = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });

test('lazer: sends the bearer token and returns the signed payload and scaled price', async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, init }; return ok({ solana: { encoding: 'hex', data: 'abcd01' }, parsed: { timestampUs: '1796000000000000', priceFeeds: [{ priceFeedId: 6, price: '7012345678', exponent: -8 }] } }); };
  const u = await fetchLazerUpdate({ feedId: 6, token: 'tok', fetchImpl });
  assert.match(seen.url, /\/v1\/latest_price$/);
  assert.equal(seen.init.headers.authorization, 'Bearer tok');
  assert.deepEqual(JSON.parse(seen.init.body).priceFeedIds, [6]);
  assert.equal(u.messageHex, 'abcd01');
  assert.ok(Math.abs(u.price - 70.12345678) < 1e-9);
});

test('lazer: refuses without a token, on HTTP errors and on a missing payload', async () => {
  await assert.rejects(fetchLazerUpdate({ feedId: 6, token: '' }), /PYTH_LAZER_TOKEN is required/);
  await assert.rejects(fetchLazerUpdate({ feedId: 6, token: 't', fetchImpl: async () => ({ ok: false, status: 403, text: async () => 'No token specified' }) }), /Pyth Lazer 403/);
  await assert.rejects(fetchLazerUpdate({ feedId: 6, token: 't', fetchImpl: async () => ok({ parsed: { priceFeeds: [{ priceFeedId: 6, price: '1', exponent: 0 }] } }) }), /no signed solana payload/);
});

test('velocity: without a token no oracle refresh is attempted', async () => {
  const a = Object.create(VelocityPerpAdapter.prototype);
  a.opts = { pythLazerToken: '' }; a.lazerFeedId = 6;
  assert.equal(await a._freshOracle(), null);
});

test('velocity: with a fresh price the order tx is [compute, verify, oracle update, place] and verify points at the update', async () => {
  const a = Object.create(VelocityPerpAdapter.prototype);
  const calls = {};
  class Msg { constructor(m) { calls.msg = m; } compileToV0Message() { return {}; } }
  class Tx { constructor() {} sign() { calls.signed = true; } serialize() { return Buffer.from('tx'); } }
  Object.assign(a, {
    opts: { maxSlippageBps: 50 }, lazerFeedId: 6, kp: { publicKey: 'Payer' },
    web3: { ComputeBudgetProgram: { setComputeUnitLimit: () => 'CU' }, TransactionMessage: Msg, VersionedTransaction: Tx },
    _orderParams: () => 'PARAMS',
    client: {
      getPostPythLazerOracleUpdateIxs: async (ids, hex, pre, idx) => { calls.lazer = { ids, hex, idx }; return ['VERIFY', 'UPDATE']; },
      getPlaceAndTakePerpOrderIx: async () => 'PLACE',
      placeAndTakePerpOrder: async () => { throw new Error('must not use the stale-oracle path'); }
    },
    connection: {
      getLatestBlockhash: async () => ({ blockhash: 'bh', lastValidBlockHeight: 1 }),
      sendRawTransaction: async () => 'SIG',
      confirmTransaction: async () => ({ value: { err: null } })
    }
  });
  const sig = await a._boundedOrder('long', 0.2, false, 70, { messageHex: 'ab', price: 70 });
  assert.equal(sig, 'SIG');
  assert.deepEqual(calls.msg.instructions, ['CU', 'VERIFY', 'UPDATE', 'PLACE']);
  assert.deepEqual(calls.lazer, { ids: [6], hex: 'ab', idx: 2 });
  assert.equal(calls.signed, true);
});
