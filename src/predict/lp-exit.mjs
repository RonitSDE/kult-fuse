// Resumable liquidity exit for PREDICT pm-AMM markets.
//
// The exit is several transactions. Any of them can fail after an earlier one landed (wallet
// closed, RPC blip, SOL ran out), so the executor re-reads chain state before every step and asks
// this planner for the next one. Running the exit again after a failure resumes where it stopped.
//
// Program rules this follows (pm_amm/src/instructions):
// - claim_committer: vault launched, position not claimed; creates the committer's LpPosition.
// - withdraw_liquidity: rejected after resolution.
// - redeem_pair: burns 1 YES + 1 NO for 1 mUSDC.
// - claim_lp_residuals: mints pending YES+NO; fails with NoResidualsToClaim when nothing is due.
// - claim_winnings: market resolved (winning_side 1 = YES, 2 = NO); pays the winning balance.

/**
 * @param {object} s chain state
 * @param {boolean} s.resolved
 * @param {number} s.winningSide 1 YES, 2 NO, anything else = no payable side
 * @param {boolean} s.commitClaimable a launched-vault commitment not yet turned into LP shares
 * @param {boolean} s.hasLp an LpPosition account exists
 * @param {bigint|number} s.lpShares
 * @param {number} s.yes raw YES balance
 * @param {number} s.no raw NO balance
 * @param {boolean} [s.residualsPending] from residualsPending(); undefined means unknown
 * @param {Set<string>} attempted steps already tried in this run
 * @returns {{step:string, amountRaw?:number}|null}
 */
export function nextLpExitStep(s, attempted = new Set()) {
  if (s.commitClaimable && !attempted.has('claimCommitter')) return { step: 'claimCommitter' };
  if (!s.resolved) {
    if (BigInt(s.lpShares || 0) > 0n && !attempted.has('withdrawLiquidity')) return { step: 'withdrawLiquidity' };
    const pairs = Math.min(s.yes || 0, s.no || 0);
    if (pairs > 0 && !attempted.has('redeemPair')) return { step: 'redeemPair', amountRaw: pairs };
    return null;
  }
  // `residualsPending` false means the program would refuse with NoResidualsToClaim; skipping it
  // avoids a wallet popup for a transaction that cannot succeed. Unknown (undefined) still tries.
  if (s.hasLp && s.residualsPending !== false && !attempted.has('claimLpResiduals')) return { step: 'claimLpResiduals' };
  const winning = s.winningSide === 1 ? s.yes : s.winningSide === 2 ? s.no : 0;
  if (winning > 0 && !attempted.has('claimWinnings')) return { step: 'claimWinnings' };
  return null;
}

/** True when an LP exit still has work to do, for showing a resume button. */
export function lpExitPending(s) { return nextLpExitStep(s) !== null; }

export const LP_EXIT_JOURNAL_KIND = {
  claimCommitter: 'LP_ALLOCATION_CLAIM', withdrawLiquidity: 'LP_WITHDRAW', redeemPair: 'REDEEM_PAIRS',
  claimLpResiduals: 'LP_CLAIM', claimWinnings: 'CLAIM'
};

/**
 * The exit loop shared by the browser client and the lifecycle simulation.
 * @param {object} io
 * @param {() => Promise<object>} io.readState fresh planner state for the pinned wallet
 * @param {(next:{step:string, amountRaw?:number}, state:object) => Promise<string>} io.execute sends one step, returns its signature
 * @param {(err:unknown) => boolean} io.isNothingToClaim true for the program's NoResidualsToClaim error
 * @param {() => void} [io.assertActive] throws if the pinned wallet is no longer active
 * @param {(done:{step:string, signature:string, amountRaw:number}) => void} [io.onStep] called as each step confirms
 */
export async function runLpExitWith({ readState, execute, isNothingToClaim, assertActive = () => {}, onStep, maxSteps = 6 }) {
  const attempted = new Set(), completed = [];
  let state = null;
  for (let i = 0; i < maxSteps; i++) {
    assertActive();
    state = await readState();
    assertActive();
    const next = nextLpExitStep(state, attempted);
    if (!next) return { completed, state };
    attempted.add(next.step);
    try {
      const signature = await execute(next, state);
      const done = { step: next.step, signature, amountRaw: next.amountRaw || 0 };
      completed.push(done);
      onStep?.(done);
    } catch (e) {
      if (next.step === 'claimLpResiduals' && isNothingToClaim(e)) continue;
      if (e && typeof e === 'object') { e.completed = completed; e.failedStep = next.step; }
      throw e;
    }
  }
  return { completed, state };
}

/**
 * Mirrors claim_lp_residuals: something is owed when the position holds entry-side excess, or holds
 * shares while the market's per-share accumulators are ahead of its checkpoints. Until accrual has
 * run to expiry (resolution does a final accrual) the accumulators can still move, so that counts
 * as pending. Takes SDK-decoded accounts (BN fields).
 */
export function residualsPending(lp, market) {
  if (!lp || !market) return false;
  const b = (v) => BigInt(v?.toString?.() ?? v ?? 0);
  if (b(lp.excessYes) > 0n || b(lp.excessNo) > 0n) return true;
  if (b(lp.shares) === 0n) return false;
  if (b(market.lastAccrualTs) < b(market.endTs)) return true;
  return b(market.cumYesPerShare) > b(lp.yesPerShareCheckpoint) || b(market.cumNoPerShare) > b(lp.noPerShareCheckpoint);
}
