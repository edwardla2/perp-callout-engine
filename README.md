# Quant

Paper-trades two perp strategies and posts them to Discord. It reads public Hyperliquid prices. It has no exchange keys and cannot place an order.

## Strategies

**Pump shorts.** A coin at least doubles within a week, then closes 25% below its high for the first time. Short it, with the stop 2% above the highest price of the last 12 hours and the target near where the pump started. Skipped if shorts paid over 1% in funding in the last day. Closed after 7 days at most.

**News plays.** A J7 post or a new GitHub repo from a big AI lab names a coin, then price moves at least 1% on at least 2x normal volume. Go the way price is moving. Closed after 12 hours at most. BTC, ETH and SOL are ignored on J7 because they are mentioned constantly.

Both risk a pretend $10 of $200 per trade. The thresholds are first guesses, not tuned values.

## Results

Each call is scored after fees, slippage and funding, and compared with a coin flip. Unclear cases count against the trade. Scores post daily at 17:00 UTC (noon in New York in winter). Nothing is trusted before 100 finished trades.

Everything is saved in `pump.json` in the data folder: `calls` (every call and its result), `near` (coins that were mentioned and moved, but not enough to call) and `backtest`.

## Run it

    bun install
    bun test
    bun start

Settings go in `.env` (copy `.env.example`), or in Railway's Variables. Never commit them.

- `DISCORD_WEBHOOK_URL`: needed to post
- `J7_REFRESH_TOKEN`: optional, turns on the J7 feed. Use a separate login. The bot replaces this token as it runs and keeps the newest one in its data folder.
- `GITHUB_TOKEN`: optional, no permissions needed. Checks GitHub every 2 minutes instead of every 15.

## Rules for changing it

1. Change one thing at a time, and write down why.
2. Test it on trades that were not used to come up with it.
3. Note the date. Results from before and after a rule change don't mix.

## Log

- 2026-12-22: first version live on Railway. Rules frozen for the first week.
