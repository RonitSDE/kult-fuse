// Fuse lifecycle simulation.
//
// Runs the full Fuse flow against the real PREDICT pm-AMM program executing in the Solana runtime
// (solana-program-test, via the Rust harness in this folder), using Fuse's own code wherever the
// browser or server would: the @pm-amm/sdk client and its send.* calls, the tagged swap builder,
// the server attestation + verifier + receipt registry, the exact buy/sell quotes, the LP-exit
// loop, standings and the sell evidence check. Nothing here talks to devnet.
//
//   cargo build --manifest-path tools/lifecycle-sim/Cargo.toml
//   node tools/lifecycle-sim/drive.mjs            (SIM_BIN overrides the harness path)
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTradeAttestation, normalizeTradeIntent } from '../../src/predict/attestation.mjs';
import { createPredictRegistry } from '../../src/predict/registry.mjs';
import { buildTaggedSwapIxs } from '../../src/predict/tagged-swap.mjs';
import { marketState, sellQuote, buyQuote } from '../../src/predict/pricing.mjs';
import { runLpExitWith, residualsPending } from '../../src/predict/lp-exit.mjs';
import { rankPositions } from '../../src/predict/leaderboard.mjs';
import { verifySellEvidence } from '../../src/predict/evidence.mjs';
import { verifyLifecycle } from '../../src/predict/lifecycle-proof.mjs';
import { recheckBeforeBroadcast, DEVNET_MUSDC, PROGRAM_ID } from '../../src/predict/policy.mjs';
import { pinWallet, WalletChangedError } from '../../src/predict/pinned-wallet.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../../apps/predict/package.json'));
const web3 = require('@solana/web3.js');
const splToken = require('@solana/spl-token');
const sdk = require('@pm-amm/sdk');
const math = require('@pm-amm/sdk/math');
const { AnchorProvider } = require('@anchor-lang/core');
const bs58 = require('bs58').default ?? require('bs58');
const { PublicKey, Transaction, Keypair } = web3;

// ---------------------------------------------------------------- chain harness (stdin/stdout)
const bin = process.env.SIM_BIN || path.join(here, 'target/debug/fuse-sim');
const child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'inherit'] });
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
// Native program logs share stdout with the harness; replies are the lines tagged @@SIM.
const programLog = [];
async function reply() {
  for (;;) {
    const { value, done } = await lines.next();
    if (done) throw new Error('Simulation harness exited');
    if (value.startsWith('@@SIM ')) return JSON.parse(value.slice(6));
    programLog.push(value);
  }
}
const call = async (cmd) => { child.stdin.write(JSON.stringify(cmd) + '\n'); return reply(); };
const ready = await reply();
if (ready.programId !== PROGRAM_ID) throw new Error('Harness is not running the PREDICT program');

// The browser's clock tracks the chain's; make this process do the same so quote age, attestation
// TTL and the verifier's time window all see chain time.
let chainUnix = ready.unix;
const realNow = Date.now.bind(Date);
const started = realNow();
Date.now = () => chainUnix * 1000 + ((realNow() - started) % 1000);
async function warpTo(unix) { const r = await call({ cmd: 'clock', unix, advanceSlots: 50 }); chainUnix = r.unix; return r; }
async function syncClock() { const r = await call({ cmd: 'now' }); chainUnix = r.unix; return r; }

// ---------------------------------------------------------------- RPC-shaped views of the harness
const b64 = (buf) => Buffer.from(buf).toString('base64');
const connection = new Proxy({
  rpcEndpoint: 'sim://local', commitment: 'confirmed',
  async getAccountInfo(key) {
    const a = await call({ cmd: 'account', pubkey: new PublicKey(key).toBase58() });
    return a && { data: Buffer.from(a.data, 'base64'), owner: new PublicKey(a.owner), lamports: a.lamports, executable: false, rentEpoch: 0 };
  },
  async getMultipleAccountsInfo(keys) { return Promise.all(keys.map(k => this.getAccountInfo(k))); },
  async getLatestBlockhash() { const { blockhash } = await call({ cmd: 'blockhash' }); return { blockhash, lastValidBlockHeight: 1e9 }; },
  async getAccountInfoAndContext(key) { return { context: { slot: 0 }, value: await this.getAccountInfo(key) }; }
}, { get(t, p) { if (p in t || typeof p === 'symbol' || p === 'then') return t[p]; throw new Error(`simulation connection lacks ${String(p)}`); } });

const keys = {}; const names = new Map();
async function wallet(name) {
  if (!keys[name]) { keys[name] = new PublicKey((await call({ cmd: 'key', name })).pubkey); names.set(keys[name].toBase58(), name); }
  return keys[name];
}
const txs = new Map(); // signature -> RPC jsonParsed-shaped finalized transaction

// Shaped exactly like @solana/web3.js Connection.getParsedTransaction: program ids, instruction
// accounts and account keys are PublicKey objects (not strings); token balance owner/mint are
// strings. (v2.2.0's verifier compared program ids as strings and was caught on devnet; this keeps
// the simulation from hiding that class of bug.)
function rpcShape(ixs, r) {
  const parsedIx = (ix) => {
    const programId = new PublicKey(ix.programId);
    const id = programId.toBase58();
    if (id === 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr') return { programId, program: 'spl-memo', parsed: Buffer.from(ix.data).toString('utf8') };
    if (id === 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL') return { programId, program: 'spl-associated-token-account', parsed: { type: ix.data[0] === 1 ? 'createIdempotent' : 'create' } };
    return { programId, accounts: ix.keys.map(k => new PublicKey(k.pubkey)), data: bs58.encode(ix.data) };
  };
  const balances = rows => rows.map(({ pubkey, ...row }) => row);
  return { slot: r.slot, blockTime: r.blockTime,
    meta: { err: null, preTokenBalances: balances(r.preTokenBalances), postTokenBalances: balances(r.postTokenBalances), innerInstructions: [], logMessages: r.logs },
    transaction: { signatures: [r.signature], message: {
      accountKeys: r.accountKeys.map(k => ({ pubkey: new PublicKey(k.pubkey), signer: k.signer, writable: k.writable, source: 'transaction' })),
      recentBlockhash: r.recentBlockhash, instructions: ixs.map(parsedIx) } } };
}
async function send(ixs, signerName, { recentBlockhash, extraSigners = [] } = {}) {
  const r = await call({ cmd: 'send', signers: [signerName], recentBlockhash, extraSigners: extraSigners.map(k => bs58.encode(k.secretKey)),
    ixs: ixs.map(ix => ({ programId: ix.programId.toBase58(), data: b64(ix.data), keys: ix.keys.map(k => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })) })) });
  await syncClock();
  if (!r.ok) { const e = new Error(`${r.error}\n${(r.logs || []).filter(l => /Error|failed/i.test(l)).join('\n')}`); e.logs = r.logs; throw e; }
  txs.set(r.signature, rpcShape(ixs, r));
  return r;
}
// The SDK client exactly as the browser builds it, with sendAndConfirm routed to the harness.
class SimProvider extends AnchorProvider {
  constructor(name, pubkey) { super(connection, { publicKey: pubkey, signTransaction: async t => t, signAllTransactions: async t => t }, { commitment: 'confirmed' }); this.name = name; }
  async sendAndConfirm(tx, signers = []) { return (await send(tx.instructions, this.name, { extraSigners: signers })).signature; }
}
const clientFor = async (name) => sdk.PmAmmClient.fromProvider(new SimProvider(name, await wallet(name)), new PublicKey(PROGRAM_ID), new PublicKey(DEVNET_MUSDC));
const reader = sdk.PmAmmClient.readOnly(connection, new PublicKey(PROGRAM_ID), new PublicKey(DEVNET_MUSDC));

async function balances(name) {
  const rows = await call({ cmd: 'tokenAccounts', owner: (await wallet(name)).toBase58() });
  const by = (mint) => rows.filter(r => r.mint === mint).reduce((n, r) => n + Number(r.uiTokenAmount.amount), 0);
  return { usdc: by(DEVNET_MUSDC), yes: market ? by(market.yesMint.toBase58()) : 0, no: market ? by(market.noMint.toBase58()) : 0 };
}

// ---------------------------------------------------------------- reporting
const results = []; let failures = 0;
function check(name, ok, detail = '') { results.push({ name, ok, detail }); if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); }
const fmt = (raw) => (raw / 1e6).toFixed(6);

// ---------------------------------------------------------------- server side, as deployed
const attestKey = (await import('node:crypto')).randomBytes(32).toString('hex');
const attestation = createTradeAttestation(attestKey);
let market, marketPda;
// Same wiring as createDefaultPredictRegistry: mints derived from the market PDA, attest() normalizes.
const program = new PublicKey(PROGRAM_ID);
const registry = {
  ...createPredictRegistry({
    storePath: path.join(await mkdtemp(path.join(os.tmpdir(), 'fuse-sim-')), 'receipts.json'),
    lookup: async (sig) => txs.get(sig) ?? null, lookupConfirmed: async (sig) => txs.get(sig) ?? null,
    resolveMarketMints: async (address) => {
      const m = new PublicKey(address);
      const mint = seed => PublicKey.findProgramAddressSync([Buffer.from(seed), m.toBuffer()], program)[0].toBase58();
      return { yes: mint('yes_mint'), no: mint('no_mint') };
    },
    attestation, retryDelaysMs: [0], recheckMs: 0
  }),
  attest: (body) => attestation.issue(normalizeTradeIntent(body))
};
const deps = { web3, splToken, sdk };

async function freshMarket() { market = await reader.fetchMarket(new PublicKey(marketPda)); return market; }

/** The browser's trade path: quote, attest, build the tagged swap, recheck, send, verify. */
async function trade(name, action, side, amountRaw, { slippageBps = 100 } = {}) {
  await freshMarket();
  const state = marketState(market, math, chainUnix);
  const q = action === 'buy' ? buyQuote(state, side, amountRaw, math) : sellQuote(state, side, amountRaw, math);
  const quotedRaw = q.quotedRaw ?? q.netRaw;
  const minOutRaw = Math.floor(quotedRaw * (10_000 - slippageBps) / 10_000);
  const w = (await wallet(name)).toBase58();
  const { blockhash } = await call({ cmd: 'blockhash' });
  const memo = registry.attest({ wallet: w, marketPda, blockhash, side, amountRaw, minOutRaw, ...(action === 'sell' ? { action } : {}) });
  const client = await clientFor(name);
  const dir = action === 'buy' ? (side === 'yes' ? 'usdcToYes' : 'usdcToNo') : (side === 'yes' ? 'yesToUsdc' : 'noToUsdc');
  const ixs = await buildTaggedSwapIxs(deps, client, { marketPda, authority: market.authority.toBase58(), collateralMint: DEVNET_MUSDC }, dir, amountRaw, minOutRaw, memo);
  const recheck = recheckBeforeBroadcast({ action, wallet: w, activeWallet: w, signer: w, marketPda, amount: amountRaw / 1e6,
    market: { resolved: market.resolved, endTs: Number(market.endTs) },
    mandate: { wallet: w, marketPda, maxSingle: 1e9, maxTotal: 1e9, spent: 0, killed: false, expiresAtMs: Date.now() + 3_600_000 } });
  if (!recheck.ok) throw new Error(recheck.reason);
  const before = await balances(name);
  const r = await send(ixs, name, { recentBlockhash: blockhash });
  const after = await balances(name);
  const got = action === 'buy' ? after[side] - before[side] : after.usdc - before.usdc;
  const verified = await registry.record({ signature: r.signature, wallet: w, marketPda });
  return { signature: r.signature, quotedRaw, minOutRaw, got, verified, tx: txs.get(r.signature), memo, ixs, blockhash };
}

// ================================================================= scenario
const T0 = chainUnix;
console.log(`PREDICT program ${PROGRAM_ID} running natively in solana-program-test · chain clock ${new Date(T0 * 1000).toISOString()}\n`);
for (const n of ['creator', 'alice', 'bob', 'carol', 'lp', 'c1', 'c2']) { await wallet(n); await call({ cmd: 'fund', owner: keys[n].toBase58(), amount: 1_000_000_000 }); }

// 1. The crowd creates the market: vault, two commitments, launch.
const creator = await clientFor('creator');
const vault = await creator.send.createVault({ name: 'Will SOL close the week above $200?', commitDurationSecs: 3600, marketDurationSecs: 7 * 86400, minTotalUsdc: 100 });
check('vault created via send.createVault', !!vault.vaultPda);
const shortVault = await creator.send.createVault({
  name: 'Underfunded vault rehearsal', commitDurationSecs: 3600, marketDurationSecs: 7 * 86400, minTotalUsdc: 100
});
const shortVaultKey = new PublicKey(shortVault.vaultPda);
const launchPayer = await clientFor('alice');
const funder = await clientFor('c1');
await funder.send.vaultCommit(shortVaultKey, 'yes', 5);
async function launchError(vaultKey) {
  try { await launchPayer.send.launchVaultMarket(vaultKey); return null; }
  catch (error) { return sdk.mapAnchorError(error)?.name ?? error.message; }
}
const commitments = [
  await (await clientFor('c1')).send.vaultCommit(new PublicKey(vault.vaultPda), 'yes', 120),
  await (await clientFor('c2')).send.vaultCommit(new PublicKey(vault.vaultPda), 'no', 80)
];
const v1 = await reader.fetchVault(new PublicKey(vault.vaultPda));
const committed = Object.entries(v1).filter(([k]) => /^total(Yes|No)$|^(yes|no)Total$/.test(k)).reduce((n, [, v]) => n + Number(v.toString()), 0);
check('two commitments recorded (YES 120 + NO 80 mUSDC)', committed === 200_000_000, `vault fields: ${Object.keys(v1).join(', ')}`);
const vaultKey = new PublicKey(vault.vaultPda);
const earlyLaunch = await launchError(vaultKey);
check('well-funded vault refuses launch while commitments are open', earlyLaunch === 'CommitPhaseNotEnded', earlyLaunch);
await warpTo(T0 + 3601);
const belowTarget = await launchError(shortVaultKey);
check('underfunded vault refuses launch after commitments close', belowTarget === 'VaultBelowMinTotal', belowTarget);
const beforeRefund = (await balances('c1')).usdc;
await funder.send.refundCommit(shortVaultKey);
check('underfunded vault returns the full 5 mUSDC commitment', (await balances('c1')).usdc - beforeRefund === 5_000_000);
const launched = await launchPayer.send.launchVaultMarket(vaultKey);
marketPda = launched.marketPda;
await freshMarket();
check('market launched by a non-creator payer; authority is the vault creator', market.authority.equals(keys.creator), market.authority.toBase58());
const opening = marketState(market, math, chainUnix).price;
check('opening YES price reflects commitments (120 YES / 80 NO)', Math.abs(opening - 0.6) < 1e-5, `YES ${(opening * 100).toFixed(2)}%`);

// 2. Trades through Fuse's attested path.
const buys = [['alice', 'yes', 25_000_000], ['bob', 'no', 20_000_000], ['carol', 'yes', 10_000_000]];
const buyResults = {};
for (const [n, side, amt] of buys) {
  const r = await trade(n, 'buy', side, amt);
  buyResults[n] = r;
  check(`${n} buys ${side.toUpperCase()} for ${fmt(amt)} mUSDC: finalized + attested receipt`, r.verified.verified && r.verified.receipt.attribution === 'FUSE_API_ATTESTED', r.verified.reason || '');
  check(`  buy quote never overstates the fill and is within 10 ppm of it`, r.got >= r.quotedRaw && r.got - r.quotedRaw <= Math.max(2, r.quotedRaw * 1e-5),
    `quoted ${fmt(r.quotedRaw)}, got ${fmt(r.got)}, Δ ${r.got - r.quotedRaw} raw`);
}

// Half a day later (accrual rescales reserves), alice sells part of her position.
await warpTo(chainUnix + 12 * 3600);
const aliceHeld = (await balances('alice')).yes;
const sell = await trade('alice', 'sell', 'yes', Math.floor(aliceHeld * 0.4));
check('alice sells 40% of her YES before expiry: finalized + attested receipt', sell.verified.verified && sell.verified.receipt.action === 'sell', sell.verified.reason || '');
check('  sell quote never overstates the payout and is within 10 ppm (after 12h of accrual)', sell.got >= sell.quotedRaw && sell.got - sell.quotedRaw <= Math.max(2, sell.quotedRaw * 1e-5),
  `quoted ${fmt(sell.quotedRaw)}, got ${fmt(sell.got)}, Δ ${sell.got - sell.quotedRaw} raw`);
const bobSellTokens = Math.floor((await balances('bob')).no * 0.25);
const bobSell = await trade('bob', 'sell', 'no', bobSellTokens);
check('bob sells 25% of his NO: quote never overstates the payout, within 10 ppm', bobSell.got >= bobSell.quotedRaw && bobSell.got - bobSell.quotedRaw <= Math.max(2, bobSell.quotedRaw * 1e-5), `Δ ${bobSell.got - bobSell.quotedRaw} raw`);

// Abuse cases the verifier must refuse.
{
  const w = keys.carol.toBase58();
  const { blockhash } = await call({ cmd: 'blockhash' });
  const memo = registry.attest({ wallet: w, marketPda, blockhash, side: 'yes', amountRaw: 2_000_000, minOutRaw: 1 });
  const client = await clientFor('carol');
  const ixs = await buildTaggedSwapIxs(deps, client, { marketPda, authority: market.authority.toBase58(), collateralMint: DEVNET_MUSDC }, 'usdcToYes', 3_000_000, 1, memo);
  const r = await send(ixs, 'carol', { recentBlockhash: blockhash });
  const v = await registry.record({ signature: r.signature, wallet: w, marketPda });
  check('a trade that spends more than its attestation is not counted', !v.verified, v.reason);
  const replay = await buildTaggedSwapIxs(deps, client, { marketPda, authority: market.authority.toBase58(), collateralMint: DEVNET_MUSDC }, 'usdcToYes', 2_000_000, 1, buyResults.carol.memo);
  const r2 = await send(replay, 'carol', { recentBlockhash: blockhash });
  const v2 = await registry.record({ signature: r2.signature, wallet: w, marketPda });
  check('replaying another trade’s attestation is not counted', !v2.verified, v2.reason);
}

// The signed minimum is enforced by the program, not just by Fuse.
{
  await freshMarket();
  const w = keys.bob.toBase58();
  const q = buyQuote(marketState(market, math, chainUnix), 'yes', 5_000_000, math);
  const tooHigh = Math.floor(q.quotedRaw * 1.01);
  const { blockhash } = await call({ cmd: 'blockhash' });
  const memo = registry.attest({ wallet: w, marketPda, blockhash, side: 'yes', amountRaw: 5_000_000, minOutRaw: tooHigh });
  const ixs = await buildTaggedSwapIxs(deps, await clientFor('bob'), { marketPda, authority: market.authority.toBase58(), collateralMint: DEVNET_MUSDC }, 'usdcToYes', 5_000_000, tooHigh, memo);
  const usdcBefore = (await balances('bob')).usdc;
  let refused = '';
  try { await send(ixs, 'bob', { recentBlockhash: blockhash }); } catch (e) { refused = sdk.mapAnchorError(e)?.name || e.message.split('\n')[0]; }
  check('a fill below the signed minimum is rejected by the program; no funds move', !!refused && (await balances('bob')).usdc === usdcBefore, refused);
}

// 3. A direct LP deposits, then exits before resolution; redemption fails once and resumes.
const lpClient = await clientFor('lp');
await lpClient.send.depositLiquidity(new PublicKey(marketPda), 50);
const lpBefore = await balances('lp');
const lpReader = async () => {
  const lp = await reader.fetchLpPosition(new PublicKey(marketPda), keys.lp);
  const b = await balances('lp'); await freshMarket();
  return { resolved: market.resolved, winningSide: Number(market.winningSide), commitClaimable: false, hasLp: !!lp, residualsPending: residualsPending(lp, market), lpShares: lp ? BigInt(lp.shares.toString()) : 0n, yes: b.yes, no: b.no };
};
const saved = [];
let failRedeemOnce = true;
const lpExec = (next, state) => {
  if (next.step === 'redeemPair' && failRedeemOnce) { failRedeemOnce = false; throw new Error('wallet popup closed'); }
  return next.step === 'withdrawLiquidity' ? lpClient.send.withdrawLiquidity(new PublicKey(marketPda), sdk.bn(state.lpShares))
    : next.step === 'redeemPair' ? lpClient.send.redeemPair(new PublicKey(marketPda), next.amountRaw)
    : next.step === 'claimLpResiduals' ? lpClient.send.claimLpResiduals(new PublicKey(marketPda)) : lpClient.send.claimWinnings(new PublicKey(marketPda));
};
let firstRun;
try { await runLpExitWith({ readState: lpReader, execute: lpExec, isNothingToClaim: e => sdk.mapAnchorError(e)?.name === 'NoResidualsToClaim', onStep: d => saved.push(d) }); }
catch (e) { firstRun = e; }
check('LP withdrawal lands, then redemption fails: withdrawal receipt already saved', firstRun?.failedStep === 'redeemPair' && saved.length === 1 && saved[0].step === 'withdrawLiquidity');
const resumed = await runLpExitWith({ readState: lpReader, execute: lpExec, isNothingToClaim: e => sdk.mapAnchorError(e)?.name === 'NoResidualsToClaim', onStep: d => saved.push(d) });
const lpAfter = await balances('lp');
check('clicking again resumes with the redemption only', resumed.completed.length === 1 && resumed.completed[0].step === 'redeemPair', resumed.completed.map(c => c.step).join(','));
check('LP ends with mUSDC back and at most one side left over', Math.min(lpAfter.yes, lpAfter.no) === 0,
  `deposited 50.000000, back ${fmt(lpAfter.usdc - lpBefore.usdc)} mUSDC + ${fmt(lpAfter.yes)} YES + ${fmt(lpAfter.no)} NO`);

// Wallet switch mid-exit must stop before anything is signed.
{
  let active = { publicKey: keys.c1 };
  const pinned = pinWallet({ publicKey: keys.c1, signTransaction: async t => t, signAllTransactions: async t => t }, () => active);
  active = { publicKey: keys.c2 };
  let stopped = false;
  try { await runLpExitWith({ assertActive: () => pinned.assertActive(), readState: async () => ({}), execute: async () => 'x', isNothingToClaim: () => false }); }
  catch (e) { stopped = e instanceof WalletChangedError; }
  check('LP exit stops when the active wallet changes', stopped);
}

// 4. Expiry, resolution by the vault creator, claims.
await warpTo(Number(market.endTs) + 5);
let lateBuyRefused = false;
try { await trade('carol', 'buy', 'yes', 1_000_000); } catch { lateBuyRefused = true; }
check('trading is refused after expiry', lateBuyRefused);
const resolution = await creator.send.resolveMarket(new PublicKey(marketPda), 'yes');
await freshMarket();
check('vault creator resolves the market YES', market.resolved && Number(market.winningSide) === 1);

const claims = {};
const before = {}; for (const n of ['alice', 'bob', 'carol']) before[n] = await balances(n);
for (const n of ['alice', 'bob', 'carol']) {
  const b = await balances(n);
  if (b.yes > 0 || b.no > 0) {
    try { claims[n] = await (await clientFor(n)).send.claimWinnings(new PublicKey(marketPda)); } catch (e) { if (b.yes > 0) throw e; }
  }
}
const paid = {}; for (const n of ['alice', 'bob', 'carol']) paid[n] = (await balances(n)).usdc - before[n].usdc;
check('winners are paid 1 mUSDC per YES token', paid.alice === before.alice.yes && paid.carol === before.carol.yes, `alice +${fmt(paid.alice)}, carol +${fmt(paid.carol)}, bob +${fmt(paid.bob)}`);

// Committers claim from the vault view: allocation → pool share → winnings, via the shared loop.
let committerPayout;
for (const n of ['c1', 'c2']) {
  const client = await clientFor(n);
  const vaultPk = new PublicKey(vault.vaultPda);
  const readState = async () => {
    const [lp, commit, b] = await Promise.all([reader.fetchLpPosition(new PublicKey(marketPda), keys[n]), reader.fetchCommitPosition(vaultPk, keys[n]).catch(() => null), balances(n)]);
    await freshMarket();
    const claimable = !!commit && !commit.claimed && (Number(commit.yesAmount ?? 0) + Number(commit.noAmount ?? 0)) > 0;
    return { resolved: market.resolved, winningSide: Number(market.winningSide), commitClaimable: claimable, hasLp: !!lp, residualsPending: residualsPending(lp, market), lpShares: lp ? BigInt(lp.shares.toString()) : 0n, yes: b.yes, no: b.no };
  };
  const start = await balances(n);
  const steps = [];
  const out = await runLpExitWith({ readState, isNothingToClaim: e => sdk.mapAnchorError(e)?.name === 'NoResidualsToClaim', onStep: d => steps.push(d.step),
    execute: (next) => next.step === 'claimCommitter' ? client.send.claimCommitter(vaultPk, new PublicKey(marketPda))
      : next.step === 'claimLpResiduals' ? client.send.claimLpResiduals(new PublicKey(marketPda)) : client.send.claimWinnings(new PublicKey(marketPda)) });
  if (n === 'c1') {
    const signatureFor = step => out.completed.find(item => item.step === step)?.signature;
    committerPayout = { allocation: signatureFor('claimCommitter'), residuals: signatureFor('claimLpResiduals'),
      claim: signatureFor('claimWinnings') };
  }
  const end = await balances(n);
  check(`${n} claims LP payout after resolution (${steps.join(' → ')})`, steps[0] === 'claimCommitter' && end.usdc > start.usdc && end.yes === 0,
    `+${fmt(end.usdc - start.usdc)} mUSDC; leftover NO ${fmt(end.no)}`);
  let sent = 0;
  const again = await runLpExitWith({ readState, isNothingToClaim: e => sdk.mapAnchorError(e)?.name === 'NoResidualsToClaim', execute: async () => { sent++; return 'x'; } }).catch(e => e);
  check(`  ${n}: a second click opens no wallet popup (nothing left to send)`, !(again instanceof Error) && sent === 0);
}

// 5. Standings and evidence from the server's own receipts.
const positions = await registry.standings(marketPda);
const rows = rankPositions(positions, { winningSide: 'yes' });
console.log('\nFinal standings (finalized, attested Fuse trades):');
for (const r of rows) console.log(`  #${r.rank} ${names.get(r.wallet).padEnd(6)} spent ${r.spent.toFixed(2).padStart(7)}  received ${r.received.toFixed(2).padStart(6)}  holding ${(Number(r.yesRaw) / 1e6).toFixed(2)} YES / ${(Number(r.noRaw) / 1e6).toFixed(2)} NO  result ${r.result >= 0 ? '+' : ''}${r.result.toFixed(6)}`);
for (const n of ['alice', 'bob']) {
  const row = rows.find(r => r.wallet === keys[n].toBase58());
  const chainNet = (await balances(n)).usdc - 1_000_000_000;
  check(`standings result for ${n} equals the wallet's actual on-chain mUSDC change`, Math.abs(Math.round(row.result * 1e6) - chainNet) <= 1, `standings ${row.result.toFixed(6)}, chain ${fmt(chainNet)}`);
}
const carolRow = rows.find(r => r.wallet === keys.carol.toBase58());
check('carol’s uncounted trades (over-spend, replay) are excluded from her result', carolRow.buys === 1, `counted buys ${carolRow.buys}`);
const stats = await registry.stats();
check('scoreboard counts 3 buys and 2 sells from 3 wallets', stats.buys === 3 && stats.sells === 2 && stats.uniqueTradingWallets === 3, JSON.stringify({ buys: stats.buys, sells: stats.sells, wallets: stats.uniqueTradingWallets }));
const sellReceipt = await registry.receipt(sell.signature);
const swapIx = sell.ixs.find(ix => ix.programId.toBase58() === PROGRAM_ID);
const ev = verifySellEvidence({ tx: sell.tx, data: Buffer.from(swapIx.data), wallet: keys.alice.toBase58(),
  market: { marketPda, yesMint: market.yesMint.toBase58(), noMint: market.noMint.toBase58(), endTs: Number(market.endTs) }, launchSlot: 0, receipt: sellReceipt });
check('submission evidence: alice’s sell passes the independent sell check', ev.side === 'yes');

// Exercise the production lifecycle proof rules using the actual program-test transactions.
try {
  const lifecycle = await verifyLifecycle({
    input: { vaultPda: vault.vaultPda, marketPda, createVault: vault.signature, commitments, launch: launched.signature,
      swaps: Object.values(buyResults).map(r => r.signature), sell: sell.signature, resolution, claim: claims.alice,
      resolutionEvidenceUrl: 'https://predict-pm-amm.dev/', committerPayout },
    stats, fetchVault: address => reader.fetchVault(new PublicKey(address)),
    fetchMarket: address => reader.fetchMarket(new PublicKey(address)),
    lookup: signature => txs.get(signature), receiptFor: signature => registry.receipt(signature)
  });
  check('full submission proof validates the vault-to-claim sequence and committer payout',
    lifecycle.receipts.length === 13 && lifecycle.openingPriceBps === 6000 && lifecycle.lpPayoutMUsdc > 0,
    `${lifecycle.receipts.length} transactions; opening YES ${lifecycle.openingPriceBps / 100}%; LP payout ${lifecycle.lpPayoutMUsdc} mUSDC`);
} catch (error) {
  check('full submission proof validates the vault-to-claim sequence and committer payout', false, error.message);
}

console.log(`\n${results.length - failures}/${results.length} checks passed`);
child.stdin.end();
process.exit(failures ? 1 : 0);
