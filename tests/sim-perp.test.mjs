import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SimPerpAdapter, SIM_MEMO_PREFIX } from '../src/adapters/perp/sim-perp.mjs';
import { makePerpAdapter } from '../src/adapters/perp/factory.mjs';

function sim({ price = 70, ageMs = 500, dataDir } = {}) {
  let now = 1_800_000_000_000;
  const memos = new Map();
  let n = 0;
  const a = new SimPerpAdapter({
    dataDir: dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'sim-')),
    walletPk: 'SimWallet', now: () => now,
    priceSource: async () => ({ price: a.__price ?? price, publishMs: now - ageMs }),
    sendMemo: async (text) => { const sig = `SIG${++n}`; memos.set(sig, { signer: 'SimWallet', text, slot: n }); return sig; },
    fetchMemo: async (sig) => memos.get(sig) || null
  });
  return { a, memos, tick: (ms) => { now += ms; } };
}

test('sim: opens, resizes and closes a long at the oracle price plus half spread, with a memo per fill', async () => {
  const { a, memos, tick } = sim();
  await a.init();
  const open = await a.executeTarget(15, { clientOrderId: 'f:1:15' });
  assert.equal(open.txSignature, 'SIG1');
  assert.ok(Math.abs(open.after.baseAmount - 0.2142) < 1e-9, `base ${open.after.baseAmount}`);
  const memo = memos.get('SIG1').text;
  assert.ok(memo.startsWith(SIM_MEMO_PREFIX));
  const body = JSON.parse(memo.slice(SIM_MEMO_PREFIX.length));
  assert.equal(body.simulated, true);
  assert.equal(body.side, 'long');
  assert.ok(Math.abs(body.fillPrice - 70.035) < 1e-9);

  tick(3000); a.__price = 80;
  const p = await a.getPosition();
  assert.ok(p.unrealizedPnlUsd > 2, 'price rise shows a profit');
  const down = await a.executeTarget(5, { reduceOnly: true });
  assert.ok(down.after.baseAmount < open.after.baseAmount);

  tick(3000);
  const flat = await a.close();
  assert.equal(flat.after.baseAmount, 0);
  assert.ok(a.state.realizedPnlUsd > 0);
  assert.equal(a.state.fills, 3);
});

test('sim: tiny changes are a no-op and produce no transaction', async () => {
  const { a } = sim();
  await a.init();
  await a.executeTarget(15);
  const r = await a.executeTarget(15.5);
  assert.equal(r.txSignature, null);
});

test('sim: refuses a stale oracle price', async () => {
  const { a } = sim({ ageMs: 120_000 });
  await a.init();
  await assert.rejects(a.getPosition(), /oracle price is 120s old/);
});

test('sim: position survives a restart from DATA_DIR', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-'));
  const first = sim({ dataDir: dir }).a; await first.init(); await first.executeTarget(15);
  const second = sim({ dataDir: dir }).a; await second.init();
  assert.ok(second.state.baseAmount > 0);
});

test('sim: fill verification re-reads the memo and checks signer, label and receipt amounts', async () => {
  const { a, memos } = sim();
  await a.init();
  const r = await a.executeTarget(15);
  const receipt = { baseAmountBefore: 0, baseAmountAfter: r.after.baseAmount };
  assert.deepEqual((await a.verifyFillTransaction(r.txSignature, receipt)).ok, true);
  assert.match((await a.verifyFillTransaction(r.txSignature, { ...receipt, baseAmountAfter: 9 })).why, /base-after differs/);
  memos.set('FORGED', { signer: 'Someone', text: memos.get(r.txSignature).text, slot: 1 });
  assert.match((await a.verifyFillTransaction('FORGED', receipt)).why, /not signed by the simulated venue/);
  assert.match((await a.verifyFillTransaction('NOPE', receipt)).why, /missing/);
});

test('sim: leverage check uses simulated collateral', async () => {
  const { a } = sim();
  await a.init();
  await assert.doesNotReject(a.assertRiskIncrease({ desiredExposureUsd: 30, policy: { maxLeverageBps: 20000 } }));
  await assert.rejects(a.assertRiskIncrease({ desiredExposureUsd: 60, policy: { maxLeverageBps: 20000 } }));
});

test('sim: refused off devnet by the factory', async () => {
  await assert.rejects(makePerpAdapter({ PERP_ADAPTER: 'sim', SOLANA_CLUSTER: 'mainnet-beta' }), /devnet only/);
});
