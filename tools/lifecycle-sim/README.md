# Lifecycle simulation

Runs the whole Fuse flow against the **real PREDICT pm-AMM program** executing inside the Solana runtime, without devnet.

- **Chain:** `solana-program-test` (the Agave bank) with the bundled SPL Token, Associated Token and Memo programs. The PREDICT program is compiled natively from its source and registered at its real program ID. Test mUSDC is created at its real devnet mint address.
- **Client and server:** Fuse's own code, the same modules the browser and server run:
  - the `@pm-amm/sdk` client's `send.*` calls (its provider is routed to the harness);
  - `buildTaggedSwapIxs`;
  - the server's attestation, verifier and receipt registry;
  - the shared buy and sell quotes;
  - the LP-exit loop and planner;
  - standings and the sell evidence check.

## Run

From the release root with Node 24, Rust stable, and a native C toolchain:

```bash
npm ci
npm run predict:install
npm run sim
```

The ZIP includes the MIT-licensed PREDICT program at pinned commit `d5b407b6dbb83272e7dcd5b767270d5fd64786f1`, and Cargo uses the committed lockfile. The first build downloads dependencies and compiles the Solana runtime; subsequent runs reuse that build.

## What it checks (36 checks)

1. **Vault.** Created; YES and NO commitments; launched by a non-creator; the market authority is the vault creator; the opening price reflects the commitments. The program rejects early launches and launches below the target, and returns the full commitment to the underfunded-vault participant.
2. **Buys.** Three attested buys (YES and NO) finalize and are recorded. Each quote is at most 10 ppm below the program's fill and never above it.
3. **Sells.** Two attested sells after 12 hours of accrual, with the same quote accuracy.
4. **Abuse.**
   - Over-spending an attestation is not counted.
   - Replaying another trade's attestation is not counted.
   - A fill below the signed minimum is rejected by the program (`SlippageExceeded`), and no funds move.
5. **LP exit.**
   - The withdrawal lands, then the redemption fails (injected). The withdrawal receipt is already saved, and the next run resumes with the redemption only.
   - The flow stops if the active wallet changes.
6. **Expiry and resolution.** Trading is refused after expiry. The vault creator resolves the market, and winners are paid 1 mUSDC per winning token.
7. **Committer LP payout.** `claimCommitter → claimLpResiduals → claimWinnings`. A second click opens no wallet popup.
8. **Standings.**
   - Each wallet's result equals its actual on-chain mUSDC change.
   - Uncounted trades are excluded.
   - The scoreboard counts 3 buys and 2 sells.
   - The sell passes the submission evidence check.
9. **Submission proof.** The live checker’s shared verification rules validate 13 program-test transactions, including the winning trader and committer payouts.

## What it doesn't cover

- **RPC shape and wallets.** Devnet RPC behaviour and real wallet extensions (Phantom, Solflare, Backpack). Transactions are reshaped into the RPC `jsonParsed` form by `drive.mjs`; token balances come from the runtime. Inner instructions are not reported, which matches the verifier's rules because PREDICT swaps make no self-CPI.
- **Metaplex.** The Metaplex metadata CPI that names the YES/NO mints is replaced by a no-op.
- **Native build.** The program is built natively, not as SBF. `vendor/solana-invoke` routes Anchor 1.0's CPIs to the runtime's native CPI hooks (on-chain behaviour is unchanged). Compute limits are not measured.

Repeat Devnet preflight and the hosted wallet smoke test after deploying. Run the simulator again whenever PREDICT ships a program upgrade.
