# Submission copy

Fill every bracketed value from the finalized proof pack (`npm run predict:submission`). Don't round up or estimate.

**Name:** Fuse

**Tagline:** The prediction arena on Solana. Make the call, climb the ranks, prove it onchain.

**One-liner:** Fuse turns PREDICT pm-AMM markets into skill-based competition pools: the community funds a market, players trade YES or NO with limits they set, and live standings rank who called it best. Every counted trade is finalized and verified on Solana.

## Who it's for
Communities, creators and tournament organisers who want their audience to make calls on something they're already watching. Fuse turns one link (or a QR code on stream) into a skill-based prediction event: the community funds the market, players trade, and the standings show who called it best. **Business model (a hypothesis we're testing, not yet proven):** an independent organizer pays for one event package: a branded event page, the market set up and resolved against their published rule, and a participation report afterwards. The first test is one paid event; the number to watch is how many spectators come back for event two. The PREDICT creator fee (half of the 2% swap fee) is upside on volume.

## What it does
- **One link per event.** `/?event=<slug>` opens a mobile page with the live odds, the opening odds, the resolution rule and the official result source, then three steps: free test funds, make your call, finalized receipt. A QR code is generated for streams and slides.
- **The crowd creates the market.** A PREDICT Commitment Vault collects YES and NO commitments; at launch they become the opening liquidity and set the opening price.
- **Players trade with guardrails.** Each player approves a one-hour budget and per-trade cap for one market, sees the exact minimum they'll receive, and can pause at any time. Fuse rechecks the session after the wallet popup and before anything is broadcast.
- **Change your mind before the close.** Exact sell quotes on the pm-AMM curve, the same maths the program runs.
- **Standings.** Each market ranks wallets by result: mUSDC from sells, minus mUSDC spent, plus the value of what they hold. Final standings use the onchain result.
- **Exit and claim.** LPs withdraw before resolution or claim their pool share after it, from the market or the vault. Each step's receipt is saved as it lands; a failed step resumes from chain state.

## Why it's credible
- Only **finalized** swaps carrying a **server-signed Fuse attestation** count. The attestation binds wallet, market, blockhash, side, action, amount and minimum; the verifier then checks the exact token movements onchain.
- The featured vault received [mUSDC] across [N] committing addresses. YES opened at [X%]. The same market recorded [N] finalized buys and [N] sells across [N] trading addresses. See the launch, trades, resolution and payout transactions in the [proof pack].
- Full lifecycle simulated against the real PREDICT program running in the Solana runtime (`tools/lifecycle-sim`): vault → launch → attested buys and sells → LP exit with a resumed failure → resolution → claims → standings that match each wallet's onchain mUSDC change.

## Why Solana
PREDICT's pm-AMM prices binary outcomes with liquidity that adapts as expiry approaches. Fuse's receipts, standings and evidence are all derived from finalized Solana transactions, so anyone can check them.

## Links
- App: [public URL]
- Video (≤3 min): [URL]
- Repo: [URL]
- Proof pack: [URL]/api/predict/lifecycle

Devnet only. mUSDC is a test token with no monetary value.
