import assert from 'node:assert/strict';
import test from 'node:test';
import { positionsFromReceipts, rankPositions } from '../src/predict/leaderboard.mjs';

const M = 'Market111111111111111111111111111111111111', OTHER = 'Other1111111111111111111111111111111111111';
const fin = { ok: true, evidence: 'FINALIZED_ONCHAIN_SWAP', attribution: 'FUSE_API_ATTESTED' };
const buy = (wallet, side, spent, tokens, slot = 10, extra = {}) =>
  ({ ...fin, wallet, marketPda: M, side, action: 'buy', mUsdcSpentRaw: String(spent), outcomeAmountRaw: String(tokens), slot, ...extra });
const sell = (wallet, side, tokens, received, slot = 20) =>
  ({ ...fin, wallet, marketPda: M, side, action: 'sell', mUsdcReceivedRaw: String(received), outcomeAmountRaw: String(tokens), slot });

const receipts = [
  buy('alice', 'yes', 10_000_000, 18_000_000, 5),
  buy('bob', 'no', 10_000_000, 20_000_000, 6),
  buy('carol', 'yes', 5_000_000, 9_000_000, 7), sell('carol', 'yes', 9_000_000, 6_000_000, 8),
  buy('dave', 'yes', 1_000_000, 2_000_000, 9, { attribution: 'NONE' }),          // not attested: ignored
  buy('erin', 'yes', 1_000_000, 2_000_000, 9, { evidence: 'CONFIRMED_ONCHAIN_SWAP' }), // not final: ignored
  buy('frank', 'yes', 1_000_000, 2_000_000, 9, { marketPda: OTHER })               // other market: ignored
];

test('v2.2.0 standings count only finalized, attested trades on this market', () => {
  const positions = positionsFromReceipts(receipts, M);
  assert.deepEqual(positions.map(p => p.wallet).sort(), ['alice', 'bob', 'carol']);
  const carol = positions.find(p => p.wallet === 'carol');
  assert.equal(carol.yesRaw, '0'); assert.equal(carol.spentRaw, '5000000'); assert.equal(carol.receivedRaw, '6000000');
  assert.equal(carol.buys, 1); assert.equal(carol.sells, 1);
});

test('v2.2.0 resolved market: winning tokens pay 1, losers 0, ranked by result', () => {
  const rows = rankPositions(positionsFromReceipts(receipts, M), { winningSide: 'yes' });
  assert.deepEqual(rows.map(r => [r.wallet, r.rank, Number(r.result.toFixed(6))]), [['alice', 1, 8], ['carol', 2, 1], ['bob', 3, -10]]);
  assert.equal(rows[0].returnPct, 80);
  const noWins = rankPositions(positionsFromReceipts(receipts, M), { winningSide: 'no' });
  assert.deepEqual(noWins.map(r => r.wallet), ['bob', 'carol', 'alice']);
  assert.equal(noWins[0].result, 10);
});

test('v2.2.0 open market: marked at the live YES price', () => {
  const rows = rankPositions(positionsFromReceipts(receipts, M), { priceYes: 0.5 });
  const alice = rows.find(r => r.wallet === 'alice'), bob = rows.find(r => r.wallet === 'bob');
  assert.ok(Math.abs(alice.result - (-1)) < 1e-9);   // 18 YES × 0.5 − 10
  assert.ok(Math.abs(bob.result - 0) < 1e-9);        // 20 NO × 0.5 − 10
  assert.equal(rows[0].wallet, 'carol');             // sold for a 1 mUSDC gain, holds nothing
});

test('v2.2.0 ties go to the earlier trader; unvalued rows rank last without a number', () => {
  const tie = [buy('late', 'yes', 1_000_000, 2_000_000, 50), buy('early', 'yes', 1_000_000, 2_000_000, 40)];
  assert.deepEqual(rankPositions(positionsFromReceipts(tie, M), { winningSide: 'yes' }).map(r => r.wallet), ['early', 'late']);
  const legacy = [...tie, { ...fin, wallet: 'old', marketPda: M, side: 'yes', action: 'buy', spent: 1, slot: 1 }];
  const rows = rankPositions(positionsFromReceipts(legacy, M), { winningSide: 'yes' });
  assert.equal(rows.at(-1).wallet, 'old'); assert.equal(rows.at(-1).rank, null); assert.equal(rows.at(-1).result, null);
  assert.equal(rankPositions(positionsFromReceipts(tie, M), {})[0].result, null, 'no price and no result: no ranking');
});

test('v2.2.0 receipts without a side are matched by outcome mint', () => {
  const r = { ...buy('x', undefined, 1_000_000, 2_000_000), side: undefined, outcomeMint: 'NOMINT' };
  assert.equal(positionsFromReceipts([r], M, { yesMint: 'YESMINT', noMint: 'NOMINT' })[0].noRaw, '2000000');
});

test('standings require a cost basis from counted purchases for each sold outcome', () => {
  const ledger = [
    sell('basis-missing', 'yes', 2_000_000, 1_000_000, 20),
    buy('basis-missing', 'yes', 2_000_000, 3_000_000, 30),
    buy('wrong-side', 'no', 2_000_000, 3_000_000, 10),
    sell('wrong-side', 'yes', 2_000_000, 1_000_000, 20),
    sell('valid', 'yes', 2_000_000, 1_000_000, 20),
    buy('valid', 'yes', 1_000_000, 3_000_000, 10),
    sell('same-slot', 'yes', 1_000_000, 900_000, 10),
    buy('same-slot', 'yes', 1_000_000, 2_000_000, 10)
  ];
  const rows = rankPositions(positionsFromReceipts(ledger, M), { winningSide: 'yes' });
  assert.deepEqual(rows.map(r => [r.wallet, r.rank, r.result === null]), [
    ['valid', 1, false], ['same-slot', 2, false], ['wrong-side', null, true], ['basis-missing', null, true]
  ]);
});

// ---- security: per-client limiter --------------------------------------------------------------
import { createClientLimiter, clientKey } from '../src/http/verify-limiter.mjs';

test('v2.2.0 per-client limiter caps one client without starving others, and resets each window', () => {
  let now = 0;
  const limiter = createClientLimiter({ maxPerMinute: 3, clock: () => now });
  assert.deepEqual([1, 2, 3, 4].map(() => limiter.allow('a')), [true, true, true, false]);
  assert.equal(limiter.allow('b'), true, 'another client is unaffected');
  now = 60_000;
  assert.equal(limiter.allow('a'), true, 'new window');
});

test('v2.2.0 client key: socket by default, never a client-chosen X-Forwarded-For entry', () => {
  const req = (xff, sock, extra = {}) => ({ headers: { 'x-forwarded-for': xff, ...extra }, socket: { remoteAddress: sock } });
  assert.equal(clientKey(req('6.6.6.6', '203.0.113.9'), ''), '203.0.113.9', 'direct: socket address');
  assert.equal(clientKey(req('6.6.6.6', '10.1.1.1'), ''), null, 'unconfigured proxy in front: no per-client bucket rather than one shared bucket');
  assert.equal(clientKey(req('6.6.6.6, 198.51.100.7, 10.0.0.1', '10.0.0.2'), '1'), '198.51.100.7', 'right-most public hop');
  assert.equal(clientKey(req('6.6.6.6', '10.0.0.2', { 'true-client-ip': '198.51.100.7' }), 'cloudflare'), '198.51.100.7', 'Cloudflare header');
  assert.equal(clientKey(req('', '10.0.0.2'), 'cloudflare'), null);
  assert.equal(createClientLimiter({ maxPerMinute: 0 }).allow(null), true, 'unknown client: global limits only');
});

// ---- standings API ------------------------------------------------------------------------------
import { handlePredictApi } from '../src/predict/api.mjs';
function fakeRes() {
  return { status: 0, headers: {}, body: '', setHeader(k, v) { this.headers[k] = v; }, writeHead(s, h) { this.status = s; Object.assign(this.headers, h); }, end(b) { this.body = b; } };
}
test('v2.2.0 standings route validates the market address', async () => {
  const res = fakeRes();
  await handlePredictApi({ method: 'GET', headers: {}, socket: { remoteAddress: '1.1.1.1' } }, res, new URL('http://x/api/predict/standings?market=not-a-key'));
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /market/);
});

// ---- LP exit: skip a claim the program would refuse --------------------------------------------
import { residualsPending, nextLpExitStep } from '../src/predict/lp-exit.mjs';
test('v2.2.0 residualsPending mirrors claim_lp_residuals', () => {
  const market = { endTs: 100, lastAccrualTs: 100, cumYesPerShare: 50n, cumNoPerShare: 50n };
  const lp = { shares: 10n, yesPerShareCheckpoint: 50n, noPerShareCheckpoint: 50n, excessYes: 0n, excessNo: 0n };
  assert.equal(residualsPending(lp, market), false, 'already claimed up to the accumulators');
  assert.equal(residualsPending({ ...lp, yesPerShareCheckpoint: 40n }, market), true);
  assert.equal(residualsPending({ ...lp, excessNo: 1n, shares: 0n }, market), true, 'entry excess is owed even with no shares');
  assert.equal(residualsPending({ ...lp, shares: 0n }, market), false);
  assert.equal(residualsPending(lp, { ...market, lastAccrualTs: 90 }), true, 'accrual not final yet: try');
  assert.equal(residualsPending(null, market), false);
  const state = { resolved: true, winningSide: 1, hasLp: true, lpShares: 10n, yes: 0, no: 0 };
  assert.equal(nextLpExitStep({ ...state, residualsPending: false }), null, 'no popup for a claim that cannot succeed');
  assert.deepEqual(nextLpExitStep({ ...state, residualsPending: true }), { step: 'claimLpResiduals' });
  assert.deepEqual(nextLpExitStep(state), { step: 'claimLpResiduals' }, 'unknown still tries');
});
