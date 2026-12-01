import { anchorIx, decodeBase58 } from './proof.mjs';
import { isBase58 } from './attestation.mjs';
import { tokenDelta, verifySellEvidence } from './evidence.mjs';
import { DEVNET_MUSDC, PROGRAM_ID } from './policy.mjs';

const fail = message => { throw new Error(message); };
const explorer = signature => `https://solscan.io/tx/${signature}?cluster=devnet`;

export function httpsUrl(value, label) {
  let url;
  try { url = new URL(value); } catch { fail(`${label} must be a public HTTPS URL`); }
  if (url.protocol !== 'https:' || url.username || url.password) fail(`${label} must be a public HTTPS URL`);
  return url;
}
function ixFrom(tx, name, accounts) {
  const instructions = tx.transaction.message.instructions.filter(instruction => {
    try {
      return String(instruction.programId) === PROGRAM_ID &&
        decodeBase58(instruction.data).subarray(0, 8).equals(anchorIx(name)) &&
        accounts.every(([index, address]) => String(instruction.accounts[index]) === address);
    } catch { return false; }
  });
  if (instructions.length !== 1) fail(`Expected one matching ${name} PREDICT instruction`);
  const ix = instructions[0];
  const signer = String(ix.accounts[0]);
  if (!tx.transaction.message.accountKeys.some(key => String(key.pubkey) === signer && key.signer)) {
    fail(`${name} lacks the expected wallet signer`);
  }
  return { signer, data: decodeBase58(ix.data) };
}

export function validateLifecycleInput(input) {
  const { vaultPda, marketPda, createVault, commitments, launch, swaps, sell, resolution, claim, committerPayout } = input ?? {};
  if (![vaultPda, marketPda].every(key => isBase58(key, 32))) fail('Valid vault and market addresses are required');
  if (!Array.isArray(commitments) || commitments.length < 2 || commitments.length > 20 ||
      !Array.isArray(swaps) || swaps.length < 3 || swaps.length > 30) {
    fail('Supply selected signatures for at least two commitments and three swaps');
  }
  if (!sell) fail('Supply one finalized Fuse sell for the featured market ("sell")');
  if (committerPayout && !['allocation', 'residuals', 'claim'].every(key => isBase58(committerPayout[key], 64))) {
    fail('Committer payout requires allocation, residuals and claim signatures');
  }
  const optional = committerPayout ? [committerPayout.allocation, committerPayout.residuals, committerPayout.claim] : [];
  const signatures = [createVault, ...commitments, launch, ...swaps, sell, resolution, claim, ...optional];
  if (signatures.some(value => !isBase58(value, 64)) || new Set(signatures).size !== signatures.length) {
    fail('Every lifecycle step requires a distinct Solana transaction signature');
  }
  return { vaultPda, marketPda, createVault, commitments, launch, swaps, sell, resolution, claim, committerPayout };
}

// The CLI supplies finalized RPC reads and public receipts. The native harness supplies the same
// transaction shape and registry receipts so it exercises the same proof rules.
export async function verifyLifecycle({ input, stats, fetchVault, fetchMarket, lookup, receiptFor }) {
  const { vaultPda, marketPda, createVault, commitments, launch, swaps, sell, resolution, claim, committerPayout } =
    validateLifecycleInput(input);
  const [vault, market] = await Promise.all([
    fetchVault(vaultPda), fetchMarket(marketPda)
  ]);
  if (!vault?.launched || vault.market.toBase58() !== marketPda || vault.collateralMint.toBase58() !== DEVNET_MUSDC ||
      !market?.resolved || market.collateralMint.toBase58() !== DEVNET_MUSDC) fail('Vault must link to a resolved PREDICT mUSDC market');

  const receipts = [];
  async function transaction(signature, label) {
    const tx = await lookup(signature);
    if (tx?.meta?.err !== null || tx.transaction.signatures[0] !== signature || !Number.isSafeInteger(tx.blockTime)) {
      fail(`${label} is missing, failed or not finalized`);
    }
    receipts.push({ label, signature, slot: tx.slot, blockTime: tx.blockTime, explorer: explorer(signature) });
    return tx;
  }
  const opened = await transaction(createVault, 'Vault created');
  const { signer: creator } = ixFrom(opened, 'initialize_vault', [[1, vaultPda], [2, DEVNET_MUSDC]]);
  if (creator !== vault.authority.toBase58()) fail('Vault creator does not match the onchain authority');

  const fundedBy = new Set();
  const fundingSides = new Set();
  let fundedRaw = 0n;
  let latestFundingSlot = opened.slot;
  for (const signature of commitments) {
    const tx = await transaction(signature, 'Liquidity commitment');
    const { signer, data } = ixFrom(tx, 'vault_commit', [[1, vaultPda], [2, DEVNET_MUSDC]]);
    if (tx.slot < opened.slot || data.length !== 17 || data[8] > 1) fail('Commitment order or parameters do not match');
    const amount = data.readBigUInt64LE(9);
    if (amount < 1_000_000n || tokenDelta(tx, signer, DEVNET_MUSDC) !== -amount) fail('Commitment lacks the expected mUSDC debit');
    fundedBy.add(signer);
    fundingSides.add(data[8]);
    fundedRaw += amount;
    latestFundingSlot = Math.max(latestFundingSlot, tx.slot);
  }
  if (fundedBy.size < 2 || fundingSides.size !== 2) fail('Provide two distinct committing wallets and both funding sides');
  const launched = await transaction(launch, 'Market launched');
  ixFrom(launched, 'launch_vault_market', [[1, vaultPda], [2, marketPda], [3, DEVNET_MUSDC]]);
  if (launched.slot < latestFundingSlot) fail('Market launch preceded the supplied commitments');

  const tradedBy = new Set();
  const sides = new Set();
  let latestTradeSlot = launched.slot;
  let tradedMUsdc = 0;
  for (const signature of swaps) {
    const tx = await transaction(signature, 'Finalized Fuse buy');
    const { signer: wallet, data } = ixFrom(tx, 'swap', [[1, marketPda], [2, DEVNET_MUSDC],
      [3, market.yesMint.toBase58()], [4, market.noMint.toBase58()]]);
    if (tx.slot < launched.slot || tx.blockTime >= Number(market.endTs) || data.length !== 25 || data[8] > 1) fail('Each "swaps" entry must be a buy (mUSDC→YES or mUSDC→NO) after launch');
    const side = data[8] === 0 ? 'yes' : 'no';
    const amount = data.readBigUInt64LE(9);
    const outcomeMint = (side === 'yes' ? market.yesMint : market.noMint).toBase58();
    if (tokenDelta(tx, wallet, DEVNET_MUSDC) !== -amount ||
        tokenDelta(tx, wallet, outcomeMint) < data.readBigUInt64LE(17)) fail('Swap token movements did not match');
    const receipt = await receiptFor(signature);
    if (receipt.signature !== signature || receipt.marketPda !== marketPda || receipt.side !== side ||
        receipt.wallet !== wallet || receipt.outcomeMint !== outcomeMint || receipt.mUsdcSpentRaw !== amount.toString() ||
        receipt.slot !== tx.slot || receipt.evidence !== 'FINALIZED_ONCHAIN_SWAP' ||
        receipt.attribution !== 'FUSE_API_ATTESTED') fail('Public scoreboard receipt did not match the finalized transaction');
    tradedBy.add(wallet);
    sides.add(side);
    tradedMUsdc += Number(amount) / 1e6;
    latestTradeSlot = Math.max(latestTradeSlot, tx.slot);
  }
  // The sell is verified on its own: the buys above keep their YES and NO coverage unchanged.
  const sellTx = await transaction(sell, 'Finalized Fuse sell');
  const sellIx = ixFrom(sellTx, 'swap', [[1, marketPda], [2, DEVNET_MUSDC],
    [3, market.yesMint.toBase58()], [4, market.noMint.toBase58()]]);
  const sold = verifySellEvidence({ tx: sellTx, data: sellIx.data, wallet: sellIx.signer,
    market: { marketPda, yesMint: market.yesMint.toBase58(), noMint: market.noMint.toBase58(), endTs: Number(market.endTs) },
    launchSlot: launched.slot, receipt: await receiptFor(sell) });
  latestTradeSlot = Math.max(latestTradeSlot, sold.slot);
  if (!Number.isInteger(stats.sells) || stats.sells < 1) fail('Scoreboard must count the finalized sell');

  if (tradedBy.size < 2 || sides.size !== 2 || stats.finalizedSwaps < swaps.length + 1 ||
      stats.uniqueTradingWallets < tradedBy.size || !Number.isFinite(stats.mUsdcVolume) ||
      stats.mUsdcVolume + 0.000001 < tradedMUsdc + Number(sold.receivedRaw) / 1e6) fail('Scoreboard must show both sides, two distinct trading wallets and the selected finalized swaps');

  const resolved = await transaction(resolution, 'Market resolved');
  const resolvedIx = ixFrom(resolved, 'resolve_market', [[0, market.authority.toBase58()], [1, marketPda]]);
  const winning = resolvedIx.data[8];
  if (resolved.slot < latestTradeSlot || resolved.blockTime < Number(market.endTs) || resolvedIx.data.length !== 9 || ![0, 1].includes(winning) ||
      Number(market.winningSide) !== winning + 1) fail('Resolution timing or winning outcome did not match');
  const source = httpsUrl(input.resolutionEvidenceUrl, 'resolutionEvidenceUrl');
  const claimTx = await transaction(claim, 'Winnings claimed');
  const { signer: claimant } = ixFrom(claimTx, 'claim_winnings', [[1, marketPda], [2, DEVNET_MUSDC]]);
  const winningMint = (winning === 0 ? market.yesMint : market.noMint).toBase58();
  const payout = tokenDelta(claimTx, claimant, DEVNET_MUSDC);
  if (claimTx.slot < resolved.slot || !tradedBy.has(claimant) ||
      payout <= 0n || tokenDelta(claimTx, claimant, winningMint) !== -payout) {
    fail('Claim must pay test mUSDC to a verified trading wallet and burn the winning tokens');
  }
  let lpPayoutMUsdc;
  if (committerPayout) {
    const allocation = await transaction(committerPayout.allocation, 'Vault LP allocation claimed');
    const { signer: committer } = ixFrom(allocation, 'claim_committer', [[1, vaultPda], [2, marketPda]]);
    if (!fundedBy.has(committer) || allocation.slot < launched.slot) fail('LP allocation must belong to a recorded committer');
    const residuals = await transaction(committerPayout.residuals, 'LP residuals claimed');
    ixFrom(residuals, 'claim_lp_residuals', [[0, committer], [1, marketPda],
      [2, market.yesMint.toBase58()], [3, market.noMint.toBase58()]]);
    const lpClaim = await transaction(committerPayout.claim, 'Committer payout received');
    ixFrom(lpClaim, 'claim_winnings', [[0, committer], [1, marketPda], [2, DEVNET_MUSDC]]);
    const receiptPayout = tokenDelta(lpClaim, committer, DEVNET_MUSDC);
    const residualWinningTokens = tokenDelta(residuals, committer, winningMint);
    if (residuals.slot < allocation.slot || lpClaim.slot < Math.max(residuals.slot, resolved.slot) ||
        receiptPayout <= 0n || receiptPayout < residualWinningTokens || residualWinningTokens <= 0n ||
        tokenDelta(lpClaim, committer, winningMint) !== -receiptPayout) {
      fail('Committer payout must follow the LP allocation and pay the winning residual tokens');
    }
    lpPayoutMUsdc = Number(residualWinningTokens) / 1e6;
  }
  const openingPriceBps = Number(market.initialPriceBps);
  if (!Number.isInteger(openingPriceBps) || openingPriceBps < 0 || openingPriceBps > 10000) fail('Opening price unavailable');
  return {
    vaultPda, marketPda, openingPriceBps, winningSide: winning === 0 ? 'yes' : 'no',
    wallets: { commitmentAddresses: fundedBy.size, tradingAddresses: tradedBy.size },
    selectedFundingMUsdc: Number(fundedRaw) / 1e6, selectedTradeMUsdc: Number(tradedMUsdc.toFixed(6)),
    sell: { side: sold.side, outcomeTokensSold: Number(sold.amountRaw) / 1e6, mUsdcReceived: Number(sold.receivedRaw) / 1e6 },
    claimMUsdc: Number(payout) / 1e6, lpPayoutMUsdc, resolutionEvidenceUrl: source.href,
    receipts
  };
}

// The submission checker's test that PUBLIC_URL serves this app. It keys on a stable marker the
// build always emits, not on brand copy, so renaming the visible product can't break the proof run.
export const APP_MARKER = 'predict-arena';
export function isFuseHomepage(html) {
  if (typeof html !== 'string') return false;
  const marker = /<meta\s+[^>]*name=["']fuse-app["'][^>]*>/i.exec(html)?.[0] ?? '';
  return new RegExp(`content=["']${APP_MARKER}["']`, 'i').test(marker) && html.includes('Market lifecycle');
}
