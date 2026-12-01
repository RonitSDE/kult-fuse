import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { FileStore } from '../adapters/store/file-store.mjs';
import { DFlowEventSource } from '../adapters/event/dflow-event.mjs';
import { PolymarketEventSource } from '../adapters/event/polymarket-event.mjs';
import { KalshiEventSource } from '../adapters/event/kalshi-event.mjs';
import { JupiterEventSource } from '../adapters/event/jupiter-event.mjs';
import { makePerpAdapter } from '../adapters/perp/factory.mjs';
import { policyHash, validatePolicy } from '../core/policy.mjs';
import { initialFuse } from '../core/state.mjs';
import { FuseEngine } from '../worker/fuse-engine.mjs';
import { verifyExecution } from '../core/verifier.mjs';
import { makeProbabilityMark, explainSignal } from '../core/probability.mjs';
import { AnchorFuseClient } from '../adapters/store/anchor-fuse-client.mjs';
import { fuseFillEvidence } from '../adapters/store/fuse-evidence.mjs';
import { makeDecision, retainDecisions } from '../core/decision.mjs';
import { rawTargetForProbability } from '../core/policy.mjs';
import { setupChecklist } from './setup.mjs';
import { evaluateAgentProposal } from '../core/agent-proposal.mjs';
import { KalshiPublicObserver } from '../adapters/event/kalshi-observer.mjs';
import { buildDecisionJournal } from '../core/decision-journal.mjs';

const TERMINAL = ['KILLED', 'SETTLED'];

// A Solana signature is 64 bytes, which is 86 to 88 base58 characters. Anything else
// (a venue order id, a placeholder) must never be published as an explorer link.
export const isSignature = (value) => typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{86,88}$/.test(value);

// Only the current mandate's chain transactions and actual venue receipts qualify.
export function proofTransactions({ chain = null, fuse = null, receipts = [] } = {}) {
  const txs = fuse?.chainTxs || [];
  const lastIx = (pred) => [...txs].reverse().find((t) => pred(t) && isSignature(t.signature))?.signature || null;
  const lastReceipt = (pred) => [...receipts].reverse().find((r) => pred(r) && isSignature(r.txSignature))?.txSignature || null;
  return {
    create: isSignature(chain?.createTx) ? chain.createTx : lastIx((t) => t.ix === 'init_fuse'),
    arm: lastIx((t) => t.ix === 'arm_fuse'),
    target: lastIx((t) => t.ix === 'set_target'),
    kill: lastIx((t) => String(t.ix || '').startsWith('trigger_')),
    venueOpen: lastReceipt((r) => r.reason === 'INITIAL_OPEN'),
    venueResize: lastReceipt((r) => r.reason === 'PROBABILITY_STEP_UP' || r.reason === 'PROBABILITY_STEP_DOWN'),
    venueClose: lastReceipt((r) => r.reason === 'KILL_PROBABILITY' || r.reason === 'EMERGENCY_KILL' || r.reason === 'LOSS_STOP' || r.reason === 'EXPIRY_CLOSE')
  };
}

export class Runtime {
  constructor(env = process.env) {
    this.env = env;
    this.store = new FileStore(env.DATA_DIR || './.data');
    this.quote = null;
    this.quoteError = null;
    this.kalshiObserver = new KalshiPublicObserver({
      enabled: String(env.KALSHI_OBSERVER_ENABLED ?? '1') === '1',
      environment: env.KALSHI_OBSERVER_ENV === 'demo' ? 'demo' : 'production'
    });
    this.mutationQueue = Promise.resolve();
  }

  // A manual kill, worker tick and new mandate must never mutate the same
  // nonce or venue position concurrently. Recover the queue after rejection.
  runExclusive(operation) {
    const next = (this.mutationQueue || Promise.resolve()).then(operation);
    this.mutationQueue = next.catch(() => {});
    return next;
  }

  async init() {
    const venueEnv = this.env.VELOCITY_ENV || this.env.SOLANA_CLUSTER || 'devnet';
    if (this.venueKind() === 'velocity' && venueEnv !== (this.env.SOLANA_CLUSTER || 'devnet')) {
      throw new Error('live Fuse and Velocity must be on the same Solana cluster; the scripted proof runner is separate');
    }
    await this.store.init();
    this.receipts = await this.store.read('receipts', []);
    await this.loadSignal();
    this.perp = await makePerpAdapter(this.env);
    this.chain = await this.store.read('chain', null);
    this.chainHooks = await this.makeChainHooks();

    let fuse = await this.store.read('fuse');
    // Each local fuse is bound to one onchain account and one market; start a new mandate if either changed.
    if (!fuse || fuse.chainFuse !== this.chain?.fusePda || fuse.policy.eventMarket !== this.market.id) {
      const position = await this.perp.getPosition();
      const venueUsd = Number(position.exposureUsd || 0);
      const localUsd = Number(fuse?.filledExposureUsd || 0);
      const localOpen = fuse && !TERMINAL.includes(fuse.status) && Math.abs(localUsd) >= 0.01;
      if (localOpen || Math.abs(venueUsd) >= 0.01) {
        const who = fuse ? `fuse ${fuse.id} on ${fuse.policy.eventMarket}` : 'no local fuse (DATA_DIR is empty)';
        throw new Error(`${who} still has venue exposure ${venueUsd} USD; restore the data disk or close the venue position before starting a new mandate`);
      }
      fuse = this.newFuse();
      await this.provisionChainFuse(fuse);
      this.receipts = [];
      await this.store.write('receipts', this.receipts);
    }
    this.bindEngine(fuse);
    this.decisions = (await this.store.read('decisions', [])).filter((item) => item.fuseId === fuse.id).slice(-60);
    await this.persist(fuse);
    this.mode = 'live';
    return this;
  }

  venueKind() { return (this.env.PERP_ADAPTER || 'velocity').toLowerCase(); }

  // The signal and the committed policy need no keys, so they load even when the live worker cannot.
  async loadSignal() {
    if (!this.basePolicy) this.basePolicy = JSON.parse(await fs.readFile(this.env.POLICY_FILE || './policy.example.json', 'utf8'));
    if (!this.eventSource) this.eventSource = this.makeEventSource();
    if (!this.market) this.market = await this.eventSource.init();
  }

  // Start live, or fall back to setup mode: the page keeps showing the live signal, the committed
  // curve and what is missing, and every state-changing route refuses until the runtime is live.
  async start() {
    try {
      await this.init();
    } catch (error) {
      this.mode = 'setup';
      this.setupError = error.message;
      this.setupSince = this.setupSince || Date.now();
      try { await this.loadSignal(); } catch (e) { this.signalError = e.message; }
      this.archive = await this.archivedRun();
    }
    return this;
  }

  get live() { return this.mode === 'live'; }

  activePolicy() { return this.engine?.fuse?.policy || this.basePolicy || null; }

  setupState() {
    const policy = this.activePolicy();
    const quote = this.quoteView();
    const permittedNow = quote && policy ? (quote.probability * 10000 < policy.killBelowBps ? 0 : rawTargetForProbability(policy, Math.round(quote.probability * 10000))) : null;
    return {
      mode: 'setup',
      integrity: this.integrity(),
      market: this.market || null,
      quote,
      policy,
      policyHash: policy ? policyHash(policy) : null,
      preview: { permittedUsd: permittedNow, note: 'What the committed curve would permit at this quote. Nothing is executed in setup mode.' },
      setup: { error: this.setupError || null, signalError: this.signalError || null, since: this.setupSince, checklist: setupChecklist(this.env) },
      archive: this.archive ? { savedAt: this.archive.savedAt, market: this.archive.market,
        checks: (this.archive.verification?.checks || []).length, passed: (this.archive.verification?.checks || []).filter((c) => c.ok).length } : null,
      receipts: this.archive?.verifiedRun?.receipts || []
    };
  }

  makeEventSource() {
    const kind = (this.env.EVENT_SOURCE || 'jupiter').toLowerCase();
    if (kind === 'polymarket') {
      if (!this.env.POLYMARKET_MARKET) throw new Error('POLYMARKET_MARKET must be selected explicitly for the live mandate');
      const src = new PolymarketEventSource({ market: this.env.POLYMARKET_MARKET, outcome: this.env.POLYMARKET_OUTCOME || 'Yes', gammaUrl: this.env.POLYMARKET_GAMMA_URL, clobUrl: this.env.POLYMARKET_CLOB_URL });
      const init = src.init.bind(src);
      src.init = async () => { const i = await init(); return { kind, id: i.slug, question: i.question, outcome: i.outcome, url: i.url, endDateMs: i.endDateMs }; };
      return src;
    }
    if (kind === 'jupiter') {
      const src = new JupiterEventSource({ marketId: this.env.JUPITER_MARKET_ID, eventId: this.env.JUPITER_EVENT_ID, apiKey: this.env.JUPITER_API_KEY, maxIdleSec: this.env.JUPITER_MAX_BOOK_IDLE_SEC });
      const init = src.init.bind(src);
      src.init = async () => { const i = await init(); return { kind, id: i.marketId, ticker: i.marketId, question: i.question, outcome: 'YES', url: i.url, endDateMs: i.endDateMs, rules: i.rules, provider: i.provider || null }; };
      return src;
    }
    if (kind === 'kalshi') {
      const src = new KalshiEventSource({ ticker: this.env.KALSHI_MARKET_TICKER, environment: this.env.KALSHI_ENV, maxIdleSec: this.env.KALSHI_MAX_BOOK_IDLE_SEC });
      const init = src.init.bind(src);
      src.init = async () => { const i = await init(); return { kind, id: i.ticker, ticker: i.ticker, question: i.question, outcome: 'YES', url: i.url, endDateMs: i.endDateMs, rules: i.rules }; };
      return src;
    }
    if (kind === 'dflow') {
      const src = new DFlowEventSource({ baseUrl: this.env.DFLOW_BASE_URL, apiKey: this.env.DFLOW_API_KEY, marketMint: this.env.DFLOW_MARKET_MINT, sizeDecimals: this.env.DFLOW_SIZE_DECIMALS, maxIdleSec: this.env.DFLOW_MAX_BOOK_IDLE_SEC });
      const init = src.init.bind(src);
      src.init = async () => { const i = await init(); return { kind, id: this.env.DFLOW_MARKET_MINT, ticker: i.ticker, question: i.question, outcome: 'YES', url: null, endDateMs: i.endDateMs, rules: i.rules }; };
      return src;
    }
    throw new Error(`unsupported EVENT_SOURCE=${kind}`);
  }

  newFuse() {
    const policy = structuredClone(this.basePolicy);
    policy.eventMarket = this.market.id;
    policy.outcomeId = String(this.market.outcome).toUpperCase();
    policy.venue = this.venueKind().toUpperCase();
    policy.marketId = this.env.PERP_SYMBOL || 'SOL-PERP';
    // A mandate never outlives the market it is priced on.
    if (this.market.endDateMs) {
      const marketEnd = Math.floor(this.market.endDateMs / 1000);
      if (marketEnd <= Math.floor(Date.now() / 1000) + 60) throw new Error(`market ${this.market.id} end date has passed; choose an active market`);
      policy.expiryTs = Math.min(policy.expiryTs, marketEnd);
    }
    validatePolicy(policy);
    const { owner, oracle, exec } = this.chainClients;
    return initialFuse({
      id: `fuse_${crypto.randomBytes(5).toString('hex')}`,
      owner: owner.wallet.publicKey.toBase58(),
      agent: owner.wallet.publicKey.toBase58(),
      executionAuthority: exec.wallet.publicKey.toBase58(),
      oracleAuthority: oracle.wallet.publicKey.toBase58(),
      policy,
      policyHash: policyHash(policy)
    });
  }

  activeFusePda() { return this.chain?.fusePda || null; }

  async makeChainHooks() {
    const mk = async (key, name) => {
      if (!key) throw new Error(`${name} is required`);
      const c = new AnchorFuseClient({ ...this.env, FUSE_PDA: this.activeFusePda() || '', FUSE_AUTHORITY_PRIVATE_KEY_JSON: key });
      await c.init(); return c;
    };
    const owner = await mk(this.env.FUSE_OWNER_PRIVATE_KEY_JSON, 'FUSE_OWNER_PRIVATE_KEY_JSON');
    const oracle = await mk(this.env.FUSE_ORACLE_PRIVATE_KEY_JSON, 'FUSE_ORACLE_PRIVATE_KEY_JSON');
    const exec = await mk(this.env.FUSE_EXECUTION_PRIVATE_KEY_JSON, 'FUSE_EXECUTION_PRIVATE_KEY_JSON');
    this.chainClients = { owner, oracle, exec };
    return {
      arm: () => owner.arm(), settle: () => owner.settle(),
      acceptObservation: (x) => oracle.acceptObservation(x),
      setTarget: (x) => exec.setTarget(x), killProbability: () => exec.killProbability(), killAuthorized: (r) => exec.killAuthorized(r),
      recordFill: (x) => exec.recordFill(x)
    };
  }

  bindEngine(fuse) {
    this.engine = new FuseEngine({
      fuse,
      eventSource: this.eventSource,
      perpAdapter: this.perp,
      persist: async (f) => this.persist(f),
      appendReceipt: async (r) => { this.receipts.push(r); await this.store.write('receipts', this.receipts); },
      chainHooks: this.chainHooks
    });
  }

  async persist(fuse) { await this.store.write('fuse', fuse); }

  // Creates a fresh onchain Fuse account committed to this fuse's policy and points all authorities at it.
  async provisionChainFuse(fuse) {
    const { owner, oracle, exec } = this.chainClients;
    const { fuse: pda, signature } = await owner.initFuse({
      fuseId: BigInt(Date.now()),
      policy: fuse.policy,
      agent: fuse.agent,
      executionAuthority: exec.wallet.publicKey.toBase58(),
      oracleAuthority: oracle.wallet.publicKey.toBase58()
    });
    const pk = new owner.web3.PublicKey(pda);
    for (const c of [owner, oracle, exec]) c.fusePda = pk;
    fuse.chainFuse = pda;
    fuse.chainTxs = [{ ix: 'init_fuse', signature, at: Date.now() }];
    this.chain = { fusePda: pda, createTx: signature, createdAt: Date.now() };
    await this.store.write('chain', this.chain);
  }

  // Starts the next mandate once the current one is finished (killed or settled, no open exposure).
  async createMandate() {
    const current = this.engine.fuse;
    if (current.status === 'PROPOSED') return this.getState();
    if (!TERMINAL.includes(current.status)) throw new Error(`current fuse is ${current.status}; kill or settle it first`);
    const position = await this.perp.getPosition();
    if (Math.abs(Number(position.exposureUsd || 0)) >= 0.01) throw new Error('venue position is still open; wait for the close to reconcile');
    const cooldownMs = Number(this.env.FUSE_RESET_COOLDOWN_SEC ?? 10) * 1000;
    if (Date.now() - (this.chain?.createdAt || 0) < cooldownMs) throw new Error(`cooldown: wait ${Math.ceil((cooldownMs - (Date.now() - this.chain.createdAt)) / 1000)}s`);
    // Provision first so a failed onchain create leaves the current fuse untouched.
    const fuse = this.newFuse();
    await this.provisionChainFuse(fuse);
    this.receipts = [];
    await this.store.write('receipts', this.receipts);
    if (this.decisionWrite) await this.decisionWrite;
    this.decisions = [];
    await this.store.write('decisions', this.decisions);
    this.bindEngine(fuse);
    await this.persist(fuse);
    return this.getState();
  }

  // A replay is offered as verified only when the verifier passed it against the chain.
  async verifiedRunPayload() {
    const live = this.receipts || [];
    const txs = proofTransactions({ chain: this.chain, fuse: this.engine?.fuse, receipts: live });
    if (live.some((r) => r.txSignature)) {
      const v = await this.verify();
      this.lastVerification = v;
      if (v.status === 'VERIFIED') return { source: 'live', residualUsd: Number(this.engine.fuse.filledExposureUsd || 0), transactions: txs, receipts: live };
    }
    return null;
  }

  startQuoteWatch() {
    if (!this.eventSource) return;
    const pull = async () => {
      try {
        const raw = await this.eventSource.read();
        this.quote = {
          question: this.market?.question || null,
          outcome: this.market?.outcome || null,
          url: this.market?.url || null,
          raw,
          source: raw.source,
          at: new Date().toISOString()
        };
        this.quoteError = null;
      } catch (error) {
        this.quoteError = error.message;
      }
    };
    pull();
    setInterval(pull, 8000).unref();
  }

  // Age is computed at read time, so a quote that stopped updating visibly goes stale.
  quoteView() {
    if (!this.quote) return null;
    const { raw, ...rest } = this.quote;
    const policy = this.activePolicy();
    if (!policy) return null;
    const mark = makeProbabilityMark(raw, policy);
    return {
      ...rest, bid: mark.bid, ask: mark.ask, probability: mark.probability, spreadBps: mark.spreadBps,
      ageSec: mark.ageSec, depthUsd: mark.depthUsd, quality: mark.quality, qualityReason: mark.qualityReason,
      explain: explainSignal(mark, policy, this.engine?.fuse?.desiredExposureUsd ?? 0)
    };
  }

  // Independent public observation for judge transparency. It NEVER feeds the risk engine.
  async marketContext() {
    const market = this.market || null;
    // With EVENT_SOURCE=kalshi the signal already is Kalshi, so there is nothing to cross-check.
    const context = await this.kalshiObserver.read(market?.kind === 'dflow' ? market.ticker : null, this.quoteView());
    const authority = market?.kind === 'jupiter' ? 'JUPITER_SOLANA' : market?.kind === 'kalshi' ? 'KALSHI_DIRECT' : market?.kind === 'polymarket' ? 'POLYMARKET' : 'DFLOW_ONLY';
    const venue = this.venueKind() === 'sim' ? 'SIMULATED_DEVNET_SOL_PERP' : `${this.venueKind().toUpperCase()}_SOL_PERP`;
    return { signalAuthority: authority, venue,
      signal: { kind: market?.kind || null, market: market?.ticker || market?.id || null, provider: market?.provider || null, endDateMs: market?.endDateMs || null, quote: this.quoteView()?.probability ?? null,
        quoteAgeSec: this.quoteView()?.ageSec ?? null, usable: Boolean(this.quoteView()?.quality) },
      kalshi:context, disclaimer:'Reference only. No Kalshi account access, order entry or extra trading authorization.' };
  }

  publicJournal() {
    return buildDecisionJournal({ fuseId:this.engine?.fuse?.id,
      decisions:this.decisions || [], receipts:this.receipts || [] });
  }

  async getState() {
    if (!this.live) return this.setupState();
    const position = await this.perp.getPosition();
    return { integrity: this.integrity(), market: this.market, quote: this.quoteView(), fuse: this.engine.snapshot(), position, receipts: this.receipts, decisions: this.decisions || [] };
  }

  integrity() {
    return {
      onchain: this.live,
      mode: this.mode || 'setup',
      network: this.env.SOLANA_CLUSTER || 'devnet',
      perpAdapter: this.venueKind(),
      eventSource: this.market?.kind || null,
      programId: this.env.FUSE_PROGRAM_ID || null,
      fusePda: this.activeFusePda(),
      buildTag: this.env.BUILD_TAG || 'dev',
      buildSha: this.env.BUILD_SHA || 'DEV_UNSET',
      publicUrl: this.env.PUBLIC_URL || null,
      venueAuthority: this.venueAuthority()
    };
  }

  // This build has no program-signed venue delegation; never infer it from a config flag.
  venueAuthority() {
    return {
      bound: false,
      venue: this.venueKind().toUpperCase(),
      limitation: 'The venue key can trade outside Fuse. The program verifies worker-submitted targets; only a confirmed venue close flattens a position. Owner-controlled revocation or program-signed venue delegation is not implemented in this build.'
    };
  }

  chainReader() {
    const exec = this.chainClients.exec;
    const fuseCluster = this.env.SOLANA_CLUSTER || 'devnet';
    // A venue on another cluster (e.g. Velocity mainnet) is checked through that cluster's RPC.
    const venueConn = this.perp?.connection;
    return {
      txStatus: async (sig, cluster) => {
        const conn = cluster && cluster !== fuseCluster && venueConn ? venueConn : exec.provider.connection;
        const { value } = await conn.getSignatureStatuses([sig], { searchTransactionHistory: true });
        const st = value?.[0];
        return { confirmed: Boolean(st && ['confirmed', 'finalized'].includes(st.confirmationStatus)), err: st?.err ?? null };
      },
      venueEvidence: async (sig, receipt) => {
        if (!this.perp?.verifyFillTransaction) return { ok: false, why: 'this venue has no independent fill decoder' };
        if (receipt.venueRef !== this.perp.userPk?.toBase58()) return { ok: false, why: 'receipt references a different venue account' };
        if (receipt.marketId !== this.perp.opts?.symbol) return { ok: false, why: 'receipt references a different perp market' };
        return this.perp.verifyFillTransaction(sig, receipt);
      },
      fillEvidence: (sig, receipt) => fuseFillEvidence({ connection: exec.provider.connection,
        program: exec.program, fusePda: this.activeFusePda(), signature: sig, receipt }),
      fuseState: async () => {
        const account = await exec.fetch();
        return { policyHash: Buffer.from(account.curveHash).toString('hex') };
      },
      receiptHead: async () => Buffer.from((await exec.fetch()).lastReceiptHash).toString('hex')
    };
  }

  // The last run that passed the verifier against the chain is kept on the data disk, so its
  // evidence outlives the signal market closing, a restart into setup mode or a new mandate.
  async archiveVerifiedRun(body, verification) {
    const key = JSON.stringify([body.fuseAccount?.value, ...Object.values(body.transactions || {}).map((t) => t?.value)]);
    if (this.archivedKey === key) return;
    const archive = {
      savedAt: new Date().toISOString(),
      market: this.market ? { kind: this.market.kind || null, id: this.market.id || null, ticker: this.market.ticker || null, question: this.market.question || null, provider: this.market.provider || null, endDateMs: this.market.endDateMs || null } : null,
      policyHash: this.engine?.fuse?.policyHash || null,
      program: body.program, fuseAccount: body.fuseAccount, transactions: body.transactions, verifiedRun: body.verifiedRun,
      verification: verification ? { status: verification.status, summary: verification.summary, checks: verification.checks, fills: verification.fills } : null
    };
    await this.store.write('verified-run', archive);
    this.archivedKey = key;
    this.archive = archive;
  }

  async archivedRun() {
    try { await this.store.init(); return await this.store.read('verified-run', null); } catch { return null; }
  }

  async proof() {
    if (!this.live) {
      const a = this.archive || await this.archivedRun();
      if (a) return { integrity: this.integrity(), archived: { savedAt: a.savedAt, market: a.market, policyHash: a.policyHash },
        program: a.program, fuseAccount: a.fuseAccount, transactions: a.transactions || {},
        verifiedRun: a.verifiedRun ? { ...a.verifiedRun, source: 'archive' } : null };
      return { integrity: this.integrity(), program: { value: this.env.FUSE_PROGRAM_ID || null, url: null }, fuseAccount: { value: null, url: null }, transactions: {}, verifiedRun: null };
    }
    const cluster = this.env.SOLANA_CLUSTER || 'devnet';
    const suffix = cluster === 'mainnet-beta' ? '' : `?cluster=${encodeURIComponent(cluster)}`;
    const base = this.env.SOLSCAN_BASE_URL || 'https://solscan.io';
    const link = (kind, value, venueCluster) => value ? `${base}/${kind}/${value}${venueCluster === 'mainnet-beta' ? '' : venueCluster ? `?cluster=${encodeURIComponent(venueCluster)}` : suffix}` : null;
    const txs = proofTransactions({ chain: this.chain, fuse: this.engine?.fuse, receipts: this.receipts });
    const tx = (value, venue = false) => {
      const clusterOverride = venue ? this.receipts.find((r) => r.txSignature === value)?.venueCluster : null;
      return { value: value || null, url: link('tx', value, clusterOverride) };
    };
    const body = {
      integrity: this.integrity(),
      program: { value: this.env.FUSE_PROGRAM_ID || null, url: link('account', this.env.FUSE_PROGRAM_ID) },
      fuseAccount: { value: this.activeFusePda(), url: link('account', this.activeFusePda()) },
      transactions: {
        create: tx(txs.create),
        arm: tx(txs.arm),
        kill: tx(txs.kill),
        venueOpen: tx(txs.venueOpen, true),
        venueResize: tx(txs.venueResize, true),
        venueClose: tx(txs.venueClose, true),
        target: tx(txs.target)
      },
      verifiedRun: await this.verifiedRunPayload()
    };
    if (body.verifiedRun) await this.archiveVerifiedRun(body, this.lastVerification).catch(() => {});
    return body;
  }

  async recordDecision(action, operation) {
    let result, error;
    try { result = await operation(); }
    catch (e) { error = e; }
    let position = result?.position || null;
    if (!position) {
      try { position = await this.perp.getPosition(); } catch { /* unavailable is not zero exposure */ }
    }
    const decision = makeDecision({ action, fuse: this.engine.snapshot(), result, error, position });
    this.decisions = retainDecisions(this.decisions || [], decision);
    // Auto worker and operator actions can finish together. Serialize writes
    // because FileStore's atomic temp path is shared by the process.
    this.decisionWrite = (this.decisionWrite || Promise.resolve()).catch(() => {})
      .then(() => this.store.write('decisions', this.decisions));
    await this.decisionWrite;
    if (error) throw error;
    return result;
  }
  // Public, read-only: "what would the mandate say if an agent asked for $X right now?"
  // Same curve, cap, expiry and signal-quality rules as the operator precheck; never trades.
  publicAgentCheck(targetUsd) {
    const now = Date.now();
    if (this.live) {
      const fuse = this.engine.fuse;
      return { ...evaluateAgentProposal({ fuse, quote: this.quoteView(), proposal: { targetUsd, fuseId: fuse.id, policyHash: fuse.policyHash, proposedAtMs: now }, nowMs: now }), preview: false };
    }
    const policy = this.activePolicy();
    if (!policy) throw new Error('no committed policy loaded');
    const fuse = { id: 'setup-preview', status: 'ARMED', policy, policyHash: policyHash(policy) };
    const out = evaluateAgentProposal({ fuse, quote: this.quoteView(), proposal: { targetUsd, fuseId: fuse.id, policyHash: fuse.policyHash, proposedAtMs: now }, nowMs: now });
    return { ...out, preview: true, explanation: `Setup mode: checked against the committed curve and cap only. ${out.explanation}` };
  }

  previewAgentProposal(proposal) {
    if (!this.live) throw new Error('live mandate not available');
    return evaluateAgentProposal({ fuse: this.engine.fuse, quote: this.quoteView(), proposal });
  }
  async tick() { return this.runExclusive(() => this.recordDecision('tick', () => this.engine.tick())); }
  async arm() { return this.runExclusive(() => this.recordDecision('arm', () => this.engine.arm())); }
  async kill() { return this.runExclusive(() => this.recordDecision('kill', () => this.engine.kill())); }
  async settle() { return this.runExclusive(() => this.engine.settle()); }
  async newMandate() { return this.runExclusive(() => this.createMandate()); }
  async verify() {
    if (!this.live) {
      // Not live: report the recorded verification of the last run, clearly labelled as such.
      const a = this.archive || await this.archivedRun();
      if (!a?.verification) return { ok: false, status: 'NOT_LIVE', summary: 'No live mandate and no recorded verified run yet', checks: [], fills: [] };
      return { ...a.verification, ok: a.verification.status === 'VERIFIED', archived: true, verifiedAt: a.savedAt,
        summary: `Recorded run, verified against Solana devnet on ${a.savedAt.slice(0, 10)}: ${a.verification.summary}` };
    }
    return verifyExecution({ fuse: this.engine.snapshot(), receipts: this.receipts, chain: this.chainReader() });
  }
}
