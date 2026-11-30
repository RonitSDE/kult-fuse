import test from 'node:test';
import assert from 'node:assert/strict';
import { VelocityPerpAdapter } from '../src/adapters/perp/velocity-perp.mjs';

// A server that started before `npm run venue:setup` created the venue account must pick it
// up later; otherwise collateral reads $0 forever and every risk increase fails.
function started({ accountExists }) {
  const a = Object.create(VelocityPerpAdapter.prototype);
  let attached = 0;
  Object.assign(a, {
    ready: true, hasUser: false, userPk: { toBase58: () => 'User111' },
    connection: { getAccountInfo: async () => (accountExists() ? { data: Buffer.alloc(0) } : null) },
    _attachUser: async function () { attached++; this.hasUser = true; this.user = { fetchAccounts: async () => {}, getTotalCollateral: () => 25 }; },
    sdk: { QUOTE_PRECISION: 1 }, _num: (v) => v
  });
  return { a, attached: () => attached };
}

test('venue account created after startup is attached on the next use', async () => {
  let exists = false;
  const { a, attached } = started({ accountExists: () => exists });
  assert.equal(await a.collateralUsd(), 0, 'no account yet');
  assert.equal(attached(), 0);
  exists = true;
  assert.equal(await a.collateralUsd(), 25, 'account appears: collateral is read');
  assert.equal(a.hasUser, true);
  await a.ensureReady();
  assert.equal(attached(), 1, 'attached once, not on every call');
});
