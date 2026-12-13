# Quiet-Drift Micro — pump.fun paper trading bot

make.fun entry for **Pump.fun Paper Sprint: Sharpest 6h Trader Wins** — [the bounty page](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe).

![entry badge](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)
![rank badge](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rejekiku9-cpu/pump-quiet-drift-micro/rank.svg)
![reward badge](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rejekiku9-cpu/pump-quiet-drift-micro/reward.svg)

The bot runs on the house template (`agent-fun/replay/v2`, Node 22, `main.ts` at the repository root,
no dependencies): the grader executes `node /bot/main.ts` with the SDK shim vendored in `vendor/`.

## What it does

Reading the kit's dev tape shows every directional entry pays the 95+30 bps curve fee twice and
suffers two slots of adverse drift before its fill, so the edge is not in being right more often —
it is in paying as little as possible for the guardrail (20 coins, each with a round trip of at
least 0.01 SOL) while shaping every ticket like a cheap lottery stub:

- one small fixed stake (0.014 SOL) per coin, at most 40 entries per run, and no new entries after
  90% of the 6-hour window;
- entries only on coins that are young but established (≥5 trades, ≥3 distinct buyers, creator has
  not sold, real SOL reserve 2–40 SOL) and only on quiet slots, so the two-slot-late fill does not
  land on a dump; the filter relaxes stepwise only when the round-trip pace lags its target;
- exits at +25% over cost, −10% stop, a 9% trailing give-back once +15% is armed, an exit when the
  creator sells, and a 150-slot maximum hold.

All caps (`max_open_positions`, `max_orders_per_batch`, `max_order_bps_of_real_reserve`) are read
from the harness `hello`, never assumed. The strategy is a pure function of the batches it is fed:
no clock, no randomness, no I/O, byte-identical across the two grading runs.

MIT licensed.
