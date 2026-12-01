import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Runtime as FuseRuntime } from '../src/http/runtime.mjs';

const sig = (c) => c.repeat(88);
const archive = {
  savedAt: '2026-12-01T09:00:00.000Z',
  market: { kind: 'jupiter', id: 'POLY-1', ticker: 'POLY-1', question: 'Solana above $70 on December 7?', provider: 'polymarket', endDateMs: 1_796_000_000_000 },
  policyHash: 'abc',
  program: { value: 'C43aRCCQyAw28vCZ4GRTr8yPt7dTc8CbiY26VdZRRcEv', url: null },
  fuseAccount: { value: 'AQHD73ShXr4eW5CDeC89kPzrXrpNUWrkLU9xm2kA8TAY', url: null },
  transactions: { create: { value: sig('A'), url: null }, kill: { value: sig('B'), url: null } },
  verifiedRun: { source: 'live', receipts: [{ hash: 'h1', txSignature: sig('C') }, { hash: 'h2', txSignature: sig('D') }] },
  verification: { status: 'VERIFIED', summary: 'All checks passed', checks: [{ name: 'a', ok: true }, { name: 'b', ok: true }], fills: [] }
};

async function setupRuntime(withArchive) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fuse-rec-'));
  if (withArchive) await fs.writeFile(path.join(dir, 'verified-run.json'), JSON.stringify(archive));
  // No JUPITER_MARKET_ID: the runtime cannot go live and falls back to setup mode, as it would
  // after the signal market closes.
  const rt = new FuseRuntime({ DATA_DIR: dir, EVENT_SOURCE: 'jupiter', PERP_ADAPTER: 'sim', POLICY_FILE: './policy.example.json' });
  await rt.start();
  return rt;
}

test('perps: when not live, the last verified run stays visible and labelled as recorded', async () => {
  const rt = await setupRuntime(true);
  assert.equal(rt.live, false);
  const proof = await rt.proof();
  assert.equal(proof.archived.savedAt, archive.savedAt);
  assert.equal(proof.fuseAccount.value, archive.fuseAccount.value);
  assert.equal(proof.verifiedRun.source, 'archive', 'never presented as the live run');
  assert.equal(proof.verifiedRun.receipts.length, 2);
  const v = await rt.verify();
  assert.equal(v.archived, true); assert.equal(v.status, 'VERIFIED');
  assert.match(v.summary, /Recorded run, verified against Solana devnet on 2026-12-01/);
  const state = await rt.getState();
  assert.equal(state.mode, 'setup');
  assert.deepEqual(state.archive, { savedAt: archive.savedAt, market: archive.market, checks: 2, passed: 2 });
  assert.equal(state.receipts.length, 2);
});

test('perps: with nothing recorded, setup mode reports no proof rather than inventing one', async () => {
  const rt = await setupRuntime(false);
  const proof = await rt.proof();
  assert.equal(proof.verifiedRun, null); assert.equal(proof.archived, undefined);
  const v = await rt.verify();
  assert.equal(v.status, 'NOT_LIVE'); assert.equal(v.ok, false);
  assert.equal((await rt.getState()).archive, null);
});

test('perps: a verified live run is written once to the data disk and survives a restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fuse-rec-'));
  const rt = new FuseRuntime({ DATA_DIR: dir, EVENT_SOURCE: 'jupiter', PERP_ADAPTER: 'sim' });
  rt.market = archive.market;
  const body = { program: archive.program, fuseAccount: archive.fuseAccount, transactions: archive.transactions, verifiedRun: archive.verifiedRun };
  await rt.archiveVerifiedRun(body, archive.verification);
  const first = JSON.parse(await fs.readFile(path.join(dir, 'verified-run.json'), 'utf8'));
  assert.equal(first.market.question, archive.market.question);
  assert.equal(first.verification.status, 'VERIFIED');
  await new Promise(r => setTimeout(r, 5));
  await rt.archiveVerifiedRun(body, archive.verification);
  const again = JSON.parse(await fs.readFile(path.join(dir, 'verified-run.json'), 'utf8'));
  assert.equal(again.savedAt, first.savedAt, 'same run is not rewritten on every proof request');
  const restarted = new FuseRuntime({ DATA_DIR: dir, EVENT_SOURCE: 'jupiter', PERP_ADAPTER: 'sim' });
  await restarted.start();
  assert.equal((await restarted.proof()).archived.savedAt, first.savedAt);
});
