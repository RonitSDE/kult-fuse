/**
 * SIMULATED devnet perp venue: a stand-in for Velocity while Velocity's devnet SOL-PERP oracle is
 * frozen and no other Solana perp venue maintains a working devnet.
 *
 * What is real:
 *  - Price: Velocity's MAINNET SOL-PERP Pyth Lazer oracle (the exact price Velocity mainnet fills at),
 *    read over public RPC and rejected when older than maxPriceAgeSec.
 *  - Evidence: every fill writes a devnet Memo transaction, signed by the venue wallet, that states
 *    "SIMULATED" and the fill (client order id, side, size, price, oracle publish time). Receipts
 *    point at that signature, and verifyFillTransaction re-reads it from chain.
 * What is simulated: there is no counterparty or margin engine. Fills happen at the oracle price
 * plus a half spread, bounded by the slippage limit, and the position lives in DATA_DIR.
 *
 * Devnet only: init() refuses any cluster whose genesis hash is not devnet's.
 * Switch to the real venue with PERP_ADAPTER=velocity.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { assertCollateralizedIncrease } from '../../core/venue-risk.mjs';

const require = createRequire(import.meta.url);
export const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
export const SIM_MEMO_PREFIX = 'KULT-FUSE SIMULATED FILL v1 ';
const MAINNET_RPC = 'https://api.mainnet-beta.solana.com';

/** Velocity mainnet SOL-PERP oracle → { price, publishMs }. */
export function velocityMainnetPrice({ rpcUrl = MAINNET_RPC, marketIndex = 0 } = {}) {
  const sdk = require('@velocity-exchange/sdk');
  const web3 = require('@solana/web3.js');
  const { PythLazerClient } = require('@velocity-exchange/sdk/lib/node/oracles/pythLazerClient.js');
  const cfg = sdk.MainnetPerpMarkets.find((m) => m.marketIndex === marketIndex);
  if (!cfg) throw new Error(`no Velocity mainnet perp market ${marketIndex}`);
  const client = new PythLazerClient(new web3.Connection(rpcUrl, 'confirmed'));
  return async () => {
    const d = await client.getOraclePriceData(cfg.oracle);
    return { price: sdk.convertToNumber(d.price, sdk.PRICE_PRECISION), publishMs: Math.floor(Number(d.sequenceId) / 1000) };
  };
}

export class SimPerpAdapter {
  constructor(opts = {}) {
    this.opts = {
      symbol: 'SOL-PERP',
      maxSlippageBps: 50,
      halfSpreadBps: 5,
      minOrderUsd: 1,
      collateralUsd: 25,
      maxPriceAgeSec: 30,
      priceCacheMs: 2000,
      stepBase: 0.0001,
      ...opts
    };
    this.venue = 'SIMULATED';
    this.cluster = 'devnet';
    this.ready = false;
    this.now = opts.now || Date.now;
    this.priceSource = opts.priceSource || null;
    this.sendMemo = opts.sendMemo || null;
    this.fetchMemo = opts.fetchMemo || null;
    this._px = null;
  }

  async init() {
    if (!this.opts.dataDir) throw new Error('SimPerpAdapter needs dataDir');
    if (!this.sendMemo || !this.fetchMemo) {
      const web3 = require('@solana/web3.js');
      const secret = JSON.parse(this.opts.privateKeyJson || 'null');
      if (!Array.isArray(secret) || secret.length < 32) throw new Error('SIM venue needs a wallet key (SIM_VENUE_PRIVATE_KEY_JSON or VELOCITY_PRIVATE_KEY_JSON)');
      const kp = web3.Keypair.fromSecretKey(Uint8Array.from(secret));
      const connection = new web3.Connection(this.opts.rpcUrl, 'confirmed');
      if ((await connection.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('PERP_ADAPTER=sim is devnet only; use PERP_ADAPTER=velocity elsewhere');
      this.kp = kp;
      this.connection = connection;
      this.sendMemo = async (text) => {
        const ix = new web3.TransactionInstruction({ programId: new web3.PublicKey(MEMO_PROGRAM), keys: [{ pubkey: kp.publicKey, isSigner: true, isWritable: false }], data: Buffer.from(text, 'utf8') });
        return web3.sendAndConfirmTransaction(connection, new web3.Transaction().add(ix), [kp], { commitment: 'confirmed' });
      };
      this.fetchMemo = async (sig) => {
        const tx = await connection.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
        if (!tx || tx.meta?.err) return null;
        const keys = tx.transaction.message.staticAccountKeys.map((k) => k.toBase58());
        const memoIx = tx.transaction.message.compiledInstructions.find((i) => keys[i.programIdIndex] === MEMO_PROGRAM);
        return memoIx ? { signer: keys[0], text: Buffer.from(memoIx.data).toString('utf8'), slot: tx.slot } : null;
      };
    }
    if (!this.priceSource) this.priceSource = velocityMainnetPrice({ rpcUrl: this.opts.priceRpcUrl || MAINNET_RPC });
    this.walletPk = this.kp ? this.kp.publicKey.toBase58() : (this.opts.walletPk || 'SIM_WALLET');
    this.userPk = { toBase58: () => this.walletPk };
    this.statePath = path.join(this.opts.dataDir, 'sim-venue.json');
    this.state = await fs.readFile(this.statePath, 'utf8').then(JSON.parse).catch(() => ({ baseAmount: 0, avgEntry: 0, realizedPnlUsd: 0, fills: 0 }));
    this.ready = true;
    return this;
  }

  async ensureReady() { if (!this.ready) await this.init(); }

  async markPrice() {
    const t = this.now();
    if (this._px && t - this._px.at < this.opts.priceCacheMs) return this._px;
    const { price, publishMs } = await this.priceSource();
    if (!(price > 0)) throw new Error('simulated venue: invalid oracle price');
    if (t - publishMs > this.opts.maxPriceAgeSec * 1000) throw new Error(`simulated venue: oracle price is ${Math.round((t - publishMs) / 1000)}s old (max ${this.opts.maxPriceAgeSec}s)`);
    this._px = { price, publishMs, at: t };
    return this._px;
  }

  _roundBase(b) { return Math.floor(b / this.opts.stepBase + 1e-9) * this.opts.stepBase; }

  async getPosition() {
    await this.ensureReady();
    const { price } = await this.markPrice();
    const b = this.state.baseAmount;
    return { venue: this.venue, simulated: true, cluster: this.cluster, symbol: this.opts.symbol, side: 'long', markPrice: price,
      positionRef: this.walletPk, exposureUsd: b * price, unrealizedPnlUsd: b === 0 ? 0 : b * (price - this.state.avgEntry), baseAmount: b };
  }

  async collateralUsd() { return Number(this.opts.collateralUsd) + Number(this.state?.realizedPnlUsd || 0); }

  async assertRiskIncrease({ desiredExposureUsd, policy }) {
    await this.ensureReady();
    return assertCollateralizedIncrease({ desiredExposureUsd, collateralUsd: await this.collateralUsd(), maxLeverageBps: policy.maxLeverageBps });
  }

  async executeTarget(targetUsd, { clientOrderId = null, reduceOnly = false } = {}) {
    await this.ensureReady();
    const target = Number(targetUsd);
    if (!Number.isFinite(target) || target < 0) throw new Error('simulated venue supports non-negative SOL targets only');
    const before = await this.getPosition();
    const { price, publishMs } = this._px;
    const desired = reduceOnly ? Math.min(target, before.exposureUsd) : target;
    const delta = desired - before.exposureUsd;
    const noop = { ok: true, txSignature: null, venueRef: this.walletPk, before, after: before, deltaUsd: 0, cluster: this.cluster };
    let side; let base;
    if (desired === 0) {
      if (before.baseAmount === 0) return noop;
      side = 'short'; base = before.baseAmount;
    } else {
      if (Math.abs(delta) < Number(this.opts.minOrderUsd)) return noop;
      side = delta > 0 ? 'long' : 'short';
      base = this._roundBase(Math.abs(delta) / price);
      if (side === 'short') base = Math.min(base, before.baseAmount);
      if (!(base > 0)) return noop;
    }
    if (this.opts.halfSpreadBps > this.opts.maxSlippageBps) throw new Error('simulated venue: spread exceeds the slippage limit');
    const fillPrice = price * (1 + (side === 'long' ? 1 : -1) * this.opts.halfSpreadBps / 10_000);
    const memo = { simulated: true, venue: 'KULT_SIM_DEVNET', clientOrderId, market: this.opts.symbol, side, base: Number(base.toFixed(9)),
      fillPrice: Number(fillPrice.toFixed(6)), oraclePrice: price, oraclePublishMs: publishMs, oracle: 'velocity-mainnet-pyth-lazer',
      baseBefore: before.baseAmount, baseAfter: Number((before.baseAmount + (side === 'long' ? base : -base)).toFixed(9)) };
    const txSignature = await this.sendMemo(SIM_MEMO_PREFIX + JSON.stringify(memo));

    const s = this.state;
    if (side === 'long') {
      const nb = s.baseAmount + base;
      s.avgEntry = (s.avgEntry * s.baseAmount + fillPrice * base) / nb;
      s.baseAmount = nb;
    } else {
      s.realizedPnlUsd += base * (fillPrice - s.avgEntry);
      s.baseAmount = Math.max(0, Number((s.baseAmount - base).toFixed(9)));
      if (s.baseAmount === 0) s.avgEntry = 0;
    }
    s.fills += 1;
    s.lastFill = { txSignature, ...memo };
    await fs.mkdir(this.opts.dataDir, { recursive: true });
    await fs.writeFile(this.statePath, JSON.stringify(s, null, 2));
    const after = await this.getPosition();
    return { ok: true, simulated: true, txSignature, venueRef: this.walletPk, before, after, deltaUsd: after.exposureUsd - before.exposureUsd, cluster: this.cluster };
  }

  async close() { return this.executeTarget(0, { reduceOnly: true }); }

  /** Re-reads the devnet memo and checks it is a SIMULATED fill, signed by this venue, matching the receipt. */
  async verifyFillTransaction(signature, receipt) {
    await this.ensureReady();
    const m = await this.fetchMemo(signature);
    if (!m) return { ok: false, why: 'simulated fill memo transaction missing or failed' };
    if (m.signer !== this.walletPk) return { ok: false, why: 'memo not signed by the simulated venue wallet' };
    if (!m.text.startsWith(SIM_MEMO_PREFIX)) return { ok: false, why: 'transaction is not a simulated fill memo' };
    let fill; try { fill = JSON.parse(m.text.slice(SIM_MEMO_PREFIX.length)); } catch { return { ok: false, why: 'unreadable simulated fill memo' }; }
    if (fill.simulated !== true) return { ok: false, why: 'memo does not declare simulated: true' };
    const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6;
    if (receipt?.baseAmountBefore != null && !near(fill.baseBefore, receipt.baseAmountBefore)) return { ok: false, why: 'memo base-before differs from receipt' };
    if (receipt?.baseAmountAfter != null && !near(fill.baseAfter, receipt.baseAmountAfter)) return { ok: false, why: 'memo base-after differs from receipt' };
    return { ok: true, simulated: true, fills: 1, deltaBase: fill.baseAfter - fill.baseBefore, slot: m.slot };
  }
}
