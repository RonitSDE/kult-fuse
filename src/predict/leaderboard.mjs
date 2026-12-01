// Arena standings for one market, built only from finalized, Fuse-attested swap receipts.
//
// A wallet's result is what its Fuse trades did: mUSDC received from sells, minus mUSDC spent on
// buys, plus the value of the YES/NO tokens those trades left it holding. While the market is open
// that value uses the live YES price; once it resolves, winning tokens are worth 1 mUSDC and losing
// tokens 0. Liquidity deposits, withdrawals and claims are excluded.
// A sale without a matching purchase in its own slot or an earlier slot leaves the wallet unranked.

const isFinal = (r) => r?.ok && r.evidence === 'FINALIZED_ONCHAIN_SWAP' && r.attribution === 'FUSE_API_ATTESTED';
const big = (v) => { try { return BigInt(v); } catch { return null; } };
const slotOf = receipt => Number.isSafeInteger(receipt.slot) && receipt.slot >= 0 ? receipt.slot : Infinity;

/**
 * Per-wallet trade totals for one market, in raw 6-decimal units (as strings, JSON-safe).
 * Receipts from before v2.1.4 carry no outcome token amount; those wallets are flagged `partial`
 * because their token holdings cannot be valued.
 */
export function positionsFromReceipts(receipts, marketPda, { yesMint, noMint } = {}) {
  const rows = new Map();
  const eligible = receipts.filter(r => isFinal(r) && r.marketPda === marketPda);
  // Receipts may arrive out of slot order. Purchases and sales in one slot are netted because
  // the receipt registry carries the slot, but not the transaction's position within the block.
  eligible.sort((a, b) => slotOf(a) - slotOf(b) ||
    Number(a.action === 'sell') - Number(b.action === 'sell'));
  for (const r of eligible) {
    const side = r.side ?? (r.outcomeMint === yesMint ? 'yes' : r.outcomeMint === noMint ? 'no' : null);
    if (side !== 'yes' && side !== 'no') continue;
    const p = rows.get(r.wallet) ?? { wallet: r.wallet, spent: 0n, received: 0n, yes: 0n, no: 0n, buys: 0, sells: 0, partial: false, firstSlot: Infinity };
    const slot = slotOf(r);
    const tokens = big(r.outcomeAmountRaw);
    if (tokens === null || tokens <= 0n || slot === Infinity) p.partial = true;
    if (r.action === 'sell') {
      p.sells++;
      p.received += big(r.mUsdcReceivedRaw) ?? BigInt(Math.round(Number(r.received || 0) * 1e6));
      if (tokens !== null && tokens > 0n) {
        if (tokens > p[side]) p.partial = true;
        p[side] -= tokens;
      }
    } else {
      p.buys++;
      p.spent += big(r.mUsdcSpentRaw) ?? BigInt(Math.round(Number(r.spent || 0) * 1e6));
      if (tokens !== null && tokens > 0n) p[side] += tokens;
    }
    p.firstSlot = Math.min(p.firstSlot, slot);
    rows.set(r.wallet, p);
  }
  return [...rows.values()].map(p => ({
    wallet: p.wallet, spentRaw: p.spent.toString(), receivedRaw: p.received.toString(),
    yesRaw: (p.yes > 0n ? p.yes : 0n).toString(), noRaw: (p.no > 0n ? p.no : 0n).toString(),
    buys: p.buys, sells: p.sells, partial: p.partial, firstSlot: Number.isFinite(p.firstSlot) ? p.firstSlot : null
  }));
}

/**
 * Rank wallets. Pass `winningSide` ('yes' | 'no') for a resolved market, or `priceYes` (0..1) for
 * an open one. Result is in mUSDC; return is result / spent. Ties go to the earlier trader.
 */
export function rankPositions(positions, { priceYes = null, winningSide = null } = {}) {
  const valueOf = (p) => {
    const yes = Number(p.yesRaw) / 1e6, no = Number(p.noRaw) / 1e6;
    if (winningSide === 'yes') return yes;
    if (winningSide === 'no') return no;
    if (Number.isFinite(priceYes) && priceYes >= 0 && priceYes <= 1) return yes * priceYes + no * (1 - priceYes);
    return null;
  };
  return positions.map(p => {
    const spent = Number(p.spentRaw) / 1e6, received = Number(p.receivedRaw) / 1e6, held = valueOf(p);
    const result = held === null || p.partial ? null : received + held - spent;
    return { ...p, spent, received, holdingValue: held, result, returnPct: result === null || !(spent > 0) ? null : result / spent * 100 };
  }).sort((a, b) =>
    (b.result ?? -Infinity) - (a.result ?? -Infinity) ||
    (a.firstSlot ?? Infinity) - (b.firstSlot ?? Infinity) || (a.wallet < b.wallet ? -1 : 1)
  ).map((row, i) => ({ ...row, rank: row.result === null ? null : i + 1 }));
}
