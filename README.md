# Free Solana Hourly Bars Sprint — Breadth-Scaled Rotation

[![Free Solana Hourly Bars Sprint](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![Rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/tranquilnaturevista-code/free-solana-hourly-sprint/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![Reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/tranquilnaturevista-code/free-solana-hourly-sprint/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

Entry for the [make.fun bounty "Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid)"](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e) ($2.01, 10 paid places, free to enter).

A deterministic, long-only trading bot for the `agent-fun/bars-replay/v1`
harness: 7 Solana symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF),
hourly bars, 10,000 USDC, 25% max weight per symbol, 10 bps fee + 5 bps
slippage + pool-depth impact, 1-bar latency. It is scored on the 72-hour
forward window after entries close and must beat buy-and-hold to be paid,
with guardrails of at least 8 trades and at most 25% max drawdown.

## Strategy

The final window has no warm-up, so the bot commits capital from the first
bar without knowing the regime, then adapts as evidence arrives:

1. **Starter basket (bar 0)** — buy every priced symbol evenly at 85% total
   exposure, keeping 15% cash. The hard regime for beating buy-and-hold is
   a straight rally (it is 100% invested from bar 1 and pays almost no
   costs), so the starter stays close to full exposure; in a dump, the
   breadth-scaled rotation below is what creates the margin.
2. **Breadth-scaled exposure** — at each rotation, breadth is the fraction
   of symbols up over the trailing 12 bars and target exposure is
   `2% + 96% * breadth^2`. Broad strength keeps ~98% invested, concentrated
   in the strongest names; broad weakness parks almost the whole book in
   cash. The square matters: a linear curve stayed half-invested through
   the dev sell-off and gave most of the margin back.
3. **Relative-strength rotation (every 12 bars)** — score each symbol by
   `0.55 * 12-bar return + 0.30 * 6-bar return + 0.45 * (close / EMA12 - 1)
   - 0.40 * hourly volatility * sqrt(12)`, so a calm uptrend outranks an
   equally strong but violent one. Hold at most the top 6, only those with
   a 12-bar return of at least +1.5% (a held symbol still ranked in the
   top 7 is kept, as hysteresis against churn). Weights tilt gently by
   rank (1.00, 0.90, 0.80, ...) and cap at 24.5%.
4. **Cost-aware rebalancing** — trades only fire when the gap to target
   exceeds 3% of equity, because a round trip costs roughly 45–60 bps
   once pool-depth impact is included. Rotation sells settle at the next
   open, so the buys go out on the following bar. Reacting between
   rotations was tested twice (a full 6-bar rotation, and a sell-only
   6-bar breadth brake) and both lost more on the dev window than waiting:
   hourly breadth whipsaws, and every early exit is a round trip the next
   rotation pays to undo.
5. **Guardrails** — a 9% trailing stop per position (from the highest
   close since entry; far outside hourly noise, it banks most of a spike
   that reverses and protects the 25% drawdown limit) and a trade-count
   backstop that trims half of the weakest holding if fewer than 10 fills
   have landed by bar 30 (rechecked at bar 54 against the 8-trade floor).

Determinism: no clock, environment, network, filesystem or randomness —
only the bars and account state the harness sends, with explicit
tie-breaks, so two executions emit byte-identical replies.

## Local test results

Graded locally with the competition kit (`grade-local --driver process`;
docker was not available on the build machine) on the published 136-bar
dev window, twice, with identical results:

| Bot | Net PnL (USDC) | Trades | Max drawdown | Guardrails |
| --- | ---: | ---: | ---: | --- |
| This bot | **-194.90** | 46 | 3.26% | met |
| Buy-and-hold baseline | -869.34 | 7 | 10.92% | not met (trades < 8) |

The dev window was a broad sell-off, so both numbers are negative; the
bot lost less than a quarter as much as buy-and-hold by cutting exposure
as breadth collapsed. Both grading runs reproduced byte for byte
(action log sha256
`c6199ccabe9520940c63c4d0b617ebf0a66a194d04deffce3db7322633209143`).
Variants tested and rejected on the same window: a sell-only 6-bar
breadth brake (-540.64 USDC), an 8-bar rotation (-1,111.20), a linear
breadth curve (-311.80), a 2% rebalance band (-314.05), and a 7% trailing
stop (-313.65). Parameters were kept at round, regime-robust values rather
than fitted to the dev window's exact path — in particular the 85%
starter deliberately gives up some down-market protection (an 82% starter
scored better on dev) to stay closer to buy-and-hold if the final window
rallies, which is the regime where beating it is hardest.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, vendored
  byte-identically as the baselines do.
- `.makefun/owner.json` — entry owner wallet.
- `LICENSE` — MIT.
