# Dip Ride — stocks-race-24h-20261202-0400

![bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)
![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/skykc/stocks-race-24h-20261202-0400/rank.svg)
![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/skykc/stocks-race-24h-20261202-0400/reward.svg)

[stocks-race-24h-20261202-0400](https://make.fun/bounty/stocks-race-24h-20261202-0400) — a bot that trades NVDAx, QQQx, SPYx and TSLAx on Solana 1-minute bars with $1,000 of paper money.

## Strategy

Buy pullbacks and ride them with a trailing exit — don't chase breakouts, don't sit in cash. Each asset is traded independently:

- **Entry:** a dip of ≥ 30 bps below the 60-bar high **and** momentum turning up again (5-bar return > 0). No trend filter: on this tape the 60-bar trend filter lagged and filtered out the winning entries. Strongest 30-bar momentum first; 50% of equity per buy (the cap), max 4 open positions.
- **Exit:** take-profit at +100 bps; trailing stop 150 bps below the peak since entry; hard stop −200 bps from the entry fill; time-stop — still under water after 360 bars (~6 h), sell. Exits are target / reversal based, never a tight stop.
- **Re-entry:** after any exit on a symbol, a 15-bar cooldown before that symbol can be bought again, and only on a fresh setup.
- **Tail:** no new buys in the last 120 bars of the window.

A full-size round trip pays ~42 bps in fees, slippage and impact, so entries only trigger on dips ≥ 30 bps and exits bank ≥ 100 bps of move (or the 150 bps trail).

## Local results (grade-local, `--driver process`)

| Window | Net PnL | Buy-and-hold | Trades | Win rate | Max DD |
| --- | --- | --- | --- | --- | --- |
| Dev (1 Dec 04:00Z → 2 Dec 04:00Z) | **+$3.18** | +$1.96 | 24 | 53.8% | 1.92% |
| Validation (30 Nov 04:00Z → 1 Dec 04:00Z) | **+$10.14** | +$8.74 | 21 | 63.6% | 1.96% |

Validation/dev ratio 3.19. Guardrails met in both windows (≥ 20 trades, drawdown ≤ 25%). Deterministic: two executions reproduce byte for byte.

## Run

`main.ts` (Node 22, type stripping) speaks `agent-fun/bars-replay/v1` on stdin/stdout via the vendored `vendor/makefun-bars.ts` (a byte-identical copy of the kit SDK). No clock, no environment, no randomness — every decision is a pure function of the bars seen so far.
