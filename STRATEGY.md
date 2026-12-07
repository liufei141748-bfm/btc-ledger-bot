# BTC Ledger strategy

The bot uses only the incoming 15-minute BTC-quoted candles. It tracks separate rolling close histories for ETH, SOL and RAY. A gap restarts the affected asset's signal history. The bot starts looking for entries after 25 consecutive candles for an asset.

An entry requires a close above all 12 preceding closes. The 24-bar gain must clear 0.8% or four times the mean absolute bar return over those 24 bars, whichever is higher. The eight-bar gain must clear 0.6% or 2.5 times that same mean, whichever is higher. The eight-bar gain must also cover at least 40% of the sum of absolute close-to-close price changes over those eight bars. This filters out rallies with substantial back-and-forth price movement.

At least one other asset must also be up 0.8% or more over 24 bars as of the previous 15-minute step. Using the previous step makes this confirmation independent of the order in which that step's new candles arrive.

The first eligible signal in replay order buys 20% of total holdings. The bot keeps at most one position or pending order, leaving the rest in BTC at entry. It tracks the next-open fills, fees and portfolio marks in integer pBTC. A pending order expires if the required next candle is missing.

A close that breaches either stop triggers a full exit at the next open. The initial stop is 1.4% below the fill or five times the signal's mean absolute bar return below the fill, whichever gives more room. The trailing distance is the greater of 1.7% and seven times that mean. It trails the highest close since entry, seeded at the fill price. There is no fixed profit target. The bot waits eight bars after an exit to take another entry.

If marked portfolio equity falls at least 0.8% from its high-water mark, the bot requests a full exit and stays in BTC for the rest of the replay. Stops act on closes, so the next-open fill can increase the loss. A window without a qualifying entry can finish with no filled trades.
