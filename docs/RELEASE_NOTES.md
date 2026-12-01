# Fuse v2.4.1: review fixes

Fixes from the standalone-Fuse review. No on-chain protocol strings changed.

## Event page opens trading in the same tab
- **The bug:** a vault-only event page stayed on "Loading" after the vault launched; only a reload showed "Live". The page waited up to 30 s to notice the launch, made one attempt to load the new market, and gave up for good if that read failed or the app was busy.
- **The fix:** the page re-reads the vault every 5 s around the launch, then reads the launched market straight from chain and retries with backoff (2, 4, 8, 15 s) until it gets it. The page never switches markets under a trade that's in progress. Between launch and live it shows "Opening trading…" instead of "Loading".
- **It also no longer sits on "Loading" for its first 30 s.** The event panel now redraws as soon as the vaults arrive.
- **Rehearsed in a browser** with a stand-in chain client that launches the vault mid-session and fails the first two reads of the new market. v2.4.1 went from backing open → launching → opening → live in the same tab, about 8 s after the launch. v2.4.0 stayed on "Loading" for the whole 75 s run.
- The phase logic and retry now live in `apps/predict/src/event-phase.js`, with unit tests.

## Submission checker
- `npm run predict:submission` required the text `KULT` in the homepage, so a correctly deployed Fuse build failed it. It now checks a stable `<meta name="fuse-app" content="predict-arena">` marker plus the "Market lifecycle" section; the build SHA check is unchanged. A test reads the real homepage source and checks it carries the marker and no longer says KULT.

## Standalone identity
- Render service, npm packages, the health endpoint's `service` field, the server log line, the verifier header and the user-facing proof error now say Fuse.
- Kept on purpose, because existing proofs and user data depend on them: the memo and attestation prefixes, proof schema names, the Anchor program and IDL name (`kult_fuse`), and browser storage keys (renaming them would lose players' saved wallets and receipts).
- **Before the evidence run:** give Fuse its own public repo, Render service and domain. Changing the Render service name doesn't change an existing `onrender.com` URL, so set `PUBLIC_URL` to whatever the final address is.

## Submission copy
- The business model is now labelled as a hypothesis under test. The first commercial test is one paid event package for an independent organizer; the number to watch is how many spectators return for event two.

## Verified here
- 234 tests pass, 7 of them new.
- App check and build pass; the built homepage carries the marker and passes the checker's homepage test.
- Lifecycle simulation 36/36.

---

# Fuse v2.4.0: hosted events

Built on the developer's v2.3.0 (all of it kept).

## Hosted event page
- `/?event=<slug>` opens a mobile-first page for one featured market. It shows the question; who's hosting; the live YES odds; the opening odds and community backing from the vault; a countdown; the exact resolution rule and official result link; a QR code with copy or share link; and the top five of the standings.
- **Three steps, each marked done as it happens:** get free test funds → make your call → finalized receipt (with a Solscan link). They drive the existing vault, trade and claim flows, so every safeguard still applies.
- **The page follows the market through each phase:** backing open → launching → live → closed → resolved. After resolution, "Claim winnings" is one tap. A next-event link carries players into the following round.
- **Configured in `events.json`,** validated on load: https-only links, real addresses, exact rule required, no duplicate slugs. Changes go live within 5 seconds. A broken file serves no events rather than a broken page. The home page shows a "Live event" chip when one is open.

## Brand
- The product is now **Fuse**, independent of KULT. On-chain protocol strings are unchanged (the `KULT-FUSE SIMULATED FILL` memo, the `kult-fuse:predict` attestation prefix, the proof schema name), so every existing receipt and the recorded perps run still verify.

## Polish from the v2.3.0 review
- **Hero:** the main button is "Trade a live market" again, with "Back a community vault" next to it.
- **Vault buttons:** "Back YES" / "Back NO" instead of "Commit YES-side LP".
- **Unranked players:** your own rank panel now says why you're unranked, instead of showing a dash.
- **Test guards:** the symlink guard test is restored. A flaky registry test was fixed: it assumed which of two concurrent reports of one swap wins. The product was always correct (exactly one records, the other sees it already recorded); the assertion now checks that, whatever the order.

## Verified here
- 227 tests pass, 5 of them new.
- App check and build pass.
- Lifecycle simulation 36/36.
- Desktop and mobile screenshots of the event page.

---

# KULT Fuse v2.3.0 — PREDICT Devnet release candidate

- The vault view follows a community market from funding to opening price, trading and settlement, with test wallet funding at the point of commitment and links to both kinds of payout.
- The production evidence rules are used by the native simulation and the submission CLI. The optional committer proof checks the allocation, residuals and winning-token claim.
- Wallets with sales outside their recorded Fuse positions are unranked. Verified swap totals remain available.
- Each configured Arena RPC must identify as Solana Devnet before receiving application RPC calls. Deployments can set separate server and browser fallbacks. Ingress header trust is opt-in.
- The package includes the pinned PREDICT Rust source and locked simulator dependencies. The public PREDICT Devnet lifecycle and participant activity are pending deployment.

---

# KULT Fuse v2.2.2: Jupiter-ready perps lab

## Jupiter signal, deployment-safe
- **Render region.** `render.yaml` pins `region: frankfurt`. Jupiter's Prediction API blocks US and South Korean IPs, and Render defaults to a US region, so on a US region the perps lab would sit in setup mode with no signal. Render can't move an existing service, so recreate it if it's already in a US region (see the handoff).
- **Source label.** The perps page names the real source: "Jupiter Prediction Markets · Polymarket market, settles on Solana". It no longer implies a native Solana market.

## The verified run outlives the market
- **The run is recorded.** The last perps run that passes the verifier against Solana devnet is written to the data disk (`verified-run.json`), once per run.
- **Setup mode shows it.** If the runtime drops to setup mode, the page shows that recorded run: market, onchain proof links, receipts, the replay and the recorded verifier result. Setup mode happens when the Jupiter market closes (the dev's market closes Dec 7, during judging), on a restart, or on a missing key. Everything is labelled "Recorded run", and `/api/verify` says when the run was verified.
- **Nothing recorded, nothing shown.** With no recorded run, setup mode shows no proof rather than inventing any.

## Perps page, one product with the arena
- **Look.** Same dark palette, lime accent and KULT/FUSE header as the arena, with navigation back to Arena and Standings.
- **Copy.** "The odds move. The perp follows, within limits." The hero card explains what's checkable onchain and states the limits: simulated devnet fills, and the worker's key.
- **Source card.** The empty "Kalshi reference" card is replaced by where the price comes from: provider, settlement and close date.
- **No developer instructions for visitors.** They no longer see env-var names or setup steps; the setup checklist appears only for a signed-in operator.

## Verified here
- 220 tests pass, including 3 new ones for the recorded run.
- App check and build pass.
- Lifecycle simulation 32/32.
- Desktop and mobile screenshots of the perps page in the recorded-run state.

---

# KULT Fuse v2.2.1: arena + perps, merged

Earlier release notes are in `docs/archive/`.

v2.2.1 is v2.2.0 plus the developer's devnet build (which was based on v2.1.4), merged three-way so neither side's work is lost.

## From the developer's devnet run
- **Verifier fix (critical).** On devnet, `getParsedTransaction` returns program ids as PublicKey objects. The verifier compared them as strings, so every real swap would have been rejected. Fixed, with a test.
- **RPC fallback** for the server and the browser (`PREDICT_DEVNET_RPC_FALLBACK`, `VITE_DEVNET_RPC_FALLBACK`). On an error, timeout, 429 or 5xx it replays the request on the next URL, and mainnet URLs are refused.
- **UI fixes.** A `?market=` link opens resolved markets, and positions refresh after an LP deposit or a claim.
- **Perps lab, act two.** A Jupiter Prediction Markets probability drives a SOL-PERP mandate through the Fuse program. Verified devnet run: 10 transactions, verifier 11/11. Fills are simulated on devnet because Velocity's devnet oracle is frozen. They are priced at Velocity's mainnet oracle, written as memos labelled `KULT-FUSE SIMULATED FILL`, and refused off devnet. Kalshi and Pyth Lazer adapters are included.

## Merge fixes
- **Simulation transaction shape.** The simulation now hands the verifier transactions exactly as `getParsedTransaction` returns them, with PublicKey objects. With the old bug put back, the simulation fails the same way devnet did, so this class of bug can't slip through again. Result: 32/32.
- **`render.yaml` set `EVENT_SOURCE` twice** (`dflow` and `jupiter`). It now sets `jupiter` only, matching the verified run. `PERP_ADAPTER=sim` is set for devnet; Velocity on devnet rejects every order.
- **Stale v1.6.0 perps handoff files at the repo root** contradicted the README (for example, "The Drift wallet can bypass Fuse"). They're moved to `docs/archive/`.
- **README.** The perps section is now framed as act two, and it states the loosened quote gates (15% spread, $5 depth) plainly.

## Verified here
- 217 tests pass.
- App check and build pass.
- Lifecycle simulation 32/32 against the real PREDICT program.

## Not verified here
- Devnet. Your developer's run covers the perps lab. Run the PREDICT checklist in `docs/PREDICT_V2_WINNING_HANDOFF.md` on devnet with this exact build.

---

# v2.2.0: the arena release

## Standings: who called it best
- Each market now has live standings, ranking wallets by result: mUSDC from sells, minus mUSDC spent on buys, plus what their tokens are worth. Open markets use the live YES price; resolved markets value each winning token at 1 mUSDC. Ties go to the earlier trader.
- Built only from finalized, Fuse-attested receipts (`/api/predict/standings?market=`). Liquidity deposits and claims don't count, and nor do trades Fuse didn't attest.
- Your row is highlighted, with your rank in a panel. Standings refresh when your trade finalizes and every 30 seconds.
- In the simulation against the real program, every wallet's standings result matched its actual on-chain mUSDC change to the micro-unit.

## Closed markets stay reachable
- Featured markets stay listed after they close or resolve, labelled "Closed, awaiting result" or "Resolved, YES won". Players can see final standings and claim from the market itself, as well as from the vault view. A `?market=` link also opens a closed market.

## Tested against the real PREDICT program
- `tools/lifecycle-sim` (`npm run sim`) runs PREDICT natively inside the Solana runtime and drives the whole flow through Fuse's own client and server code. 32/32 checks pass; see `docs/LIFECYCLE_SIMULATION.md`.
- What it found and fixed:
  - **Quotes overstated fills by about 1 ppm.** Float maths vs the program's fixed point. Buy and sell quotes are now shaded 5 ppm so the amount shown never exceeds the fill. They stay within 10 ppm of it.
  - **A second Claim LP payout click asked for a signature that would fail** (`NoResidualsToClaim`). The planner now computes pending residuals from the accounts, exactly as the program does, and skips the claim when nothing is owed.
- Confirmed on the real program:
  - the attestation, replay and over-spend refusals;
  - `SlippageExceeded` when a fill falls below the signed minimum;
  - LP exit resume after a failed redemption;
  - vault-creator resolution, and the committer payout sequence.

## Security
- **Headers.** CSP now also sets `object-src 'none'`, `base-uri 'none'`, `form-action 'self'` and `frame-ancestors 'none'`. Added HSTS, Permissions-Policy, COOP (`same-origin-allow-popups`, so wallet popups still work) and CORP.
- **Per-client rate limits** under the global ones (240 writes and 600 reads per minute by default). `TRUST_PROXY=cloudflare` for Render, where Cloudflare's `True-Client-IP` can't be spoofed and Render's proxy only appends to `X-Forwarded-For`. `TRUST_PROXY=1` for your own proxy. Unset means the socket address; a private socket address turns per-client limits off rather than putting everyone in one bucket.
- **Standings endpoint.** Validated before any RPC work, and cached for 3 seconds.
- **Error messages.** Unexpected errors on the legacy operator API no longer echo internal error text.
- **Dependencies.** Applied the non-breaking dependency fixes. The remaining `npm audit` items are transitive Solana dependencies (bigint-buffer, toml, jayson, uuid via web3.js, spl-token and Anchor). None is reachable with untrusted input in Fuse.

## Experience and copy
- **Hero:** "Make the call. Climb the ranks. Prove it onchain." Primary action: trade a live market. Secondary: see who's leading. The standings section sits right under the activity strip.
- **Copy:** the activity-feed and liquidity sections rewritten in plain language.
- **Mobile:** the standings collapse to rank, trader, result and return.
- **Docs:** old release notes moved to `docs/archive/` and perps-lab docs to `docs/perps-lab/`. New `docs/SUBMISSION_COPY.md` and a 3-minute demo script in `docs/PREDICT_V2_JUDGE_PITCH.md`.

## Verified here
- 180 tests pass.
- App check and build pass.
- The lifecycle simulation passes 32/32.
- Desktop and mobile screenshots of the new sections.

## Not verified here
- Devnet itself. This sandbox can't reach it, so run the handoff checklist on devnet before recording, with each wallet you'll show.
