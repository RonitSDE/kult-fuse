import test from 'node:test';
import assert from 'node:assert/strict';
import { matchingFillRecord } from '../src/adapters/store/fuse-evidence.mjs';

const hash = 'ab'.repeat(32);
const receipt = { hash, sequence: 8, filledExposureAfterUsd: 25.43 };
const event = { name: 'FillRecorded', data: { fuse: { toBase58: () => 'expected-pda' },
  receiptHash: [...Buffer.from(hash, 'hex')], executionNonce: { toString: () => '8' },
  filledExposureUsd: { toString: () => '25' } } };
test('Fuse anchor matches mandate, receipt hash, execution nonce and filled amount', () => {
  assert.equal(matchingFillRecord([event], { fusePda: 'expected-pda', receipt }), true);
  assert.equal(matchingFillRecord([event], { fusePda: 'other-pda', receipt }), false);
  assert.equal(matchingFillRecord([event], { fusePda: 'expected-pda', receipt: { ...receipt, hash: 'cd'.repeat(32) } }), false);
  assert.equal(matchingFillRecord([event], { fusePda: 'expected-pda', receipt: { ...receipt, sequence: 9 } }), false);
});

test('Fuse anchor: snake_case event fields and a fractional fill truncated on chain still match', () => {
  // Real devnet case: receipt filled $24.9993, record_fill stored Math.trunc → 24.
  const r = { hash, sequence: 1, filledExposureAfterUsd: 24.9993190429 };
  const ev = { name: 'FillRecorded', data: { fuse: { toBase58: () => 'pda' },
    receipt_hash: [...Buffer.from(hash, 'hex')], execution_nonce: { toString: () => '1' },
    filled_exposure_usd: { toString: () => '24' } } };
  assert.equal(matchingFillRecord([ev], { fusePda: 'pda', receipt: r }), true);
  assert.equal(matchingFillRecord([ev], { fusePda: 'pda', receipt: { ...r, filledExposureAfterUsd: 25.2 } }), false);
});

test('Fuse anchor: Anchor 0.31 Program coder names the event "fillRecorded"', () => {
  const ev = { ...event, name: 'fillRecorded' };
  assert.equal(matchingFillRecord([ev], { fusePda: 'expected-pda', receipt }), true);
  assert.equal(matchingFillRecord([{ ...event, name: 'TargetSet' }], { fusePda: 'expected-pda', receipt }), false);
});
