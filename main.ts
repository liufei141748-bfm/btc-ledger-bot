/*
 * Trade 15-minute breakouts when a peer asset confirms the trend. Manage one
 * position with volatility-based stops and a portfolio drawdown limit.
 * Read newline-delimited JSON from stdin and write one JSON decision to
 * stdout per input line. Invalid candles receive a hold decision.
 */
const STEP_MS = 15 * 60_000;
const MAX_LINE_LENGTH = 1_048_576;
const SCALE = 1_000_000_000_000n;
const FEE_MULTIPLIER = 9970n;
const BUY_PCT = 20;
const SELL_PCT = 100;
const TREND_BARS = 24;
const BREAKOUT_BARS = 12;
const MOMENTUM_BARS = 8;
const TREND_MIN_RETURN = 0.008;
const MOMENTUM_MIN_RETURN = 0.006;
const MIN_EFFICIENCY = 0.40;
const TREND_VOL_MULTIPLIER = 4;
const MOMENTUM_VOL_MULTIPLIER = 2.5;
const INITIAL_STOP = 0.014;
const TRAILING_STOP = 0.017;
const STOP_VOL_MULTIPLIER = 5;
const TRAIL_VOL_MULTIPLIER = 7;
const REENTRY_BARS = 8;
const MAX_DRAWDOWN_BPS = 80n;

const HOLD = { action: 'hold' } as const;
const BUY = { action: 'buy', pct: BUY_PCT } as const;
const SELL = { action: 'sell', pct: SELL_PCT } as const;

type Asset = 'ETH' | 'SOL' | 'RAY';
type Decision = typeof HOLD | typeof BUY | typeof SELL;

interface Candle {
  asset: Asset;
  t: number;
  open: bigint;
  close: bigint;
}

interface History {
  t: number;
  closes: number[];
}

interface Position {
  asset: Asset;
  quantity: bigint;
  initialStop: number;
  trailDistance: number;
  peakClose: number;
}

type Pending = { asset: Asset; t: number } & (
  { side: 'buy'; spend: bigint; volatility: number } | { side: 'sell' }
);

const histories = new Map<Asset, History>();
let cash = SCALE;
let peakEquity = SCALE;
let position: Position | null = null;
let pending: Pending | null = null;
let lastTimestamp = -1;
let reenterAt = 0;
let riskOff = false;

function readPrice(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value)) return null;
  return BigInt(value);
}

function parseCandleRecord(record: Record<string, unknown>): Candle | null {
  const { asset, t, volume } = record;
  if (asset !== 'ETH' && asset !== 'SOL' && asset !== 'RAY') return null;
  if (typeof t !== 'number' || !Number.isSafeInteger(t) || t < 0 || volume !== '0') return null;

  // Candle prices arrive as decimal strings. Keep them as integer pBTC for exact fills and equity marks.
  const open = readPrice(record.open);
  const high = readPrice(record.high);
  const low = readPrice(record.low);
  const close = readPrice(record.close);
  if (open === null || high === null || low === null || close === null) return null;
  if (open <= 0n || close <= 0n || high < open || high < close || low > open || low > close) return null;
  return { asset, t, open, close };
}

function parseCandle(line: string): Candle | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (Object.keys(parsed).length !== 7) return null;

  return parseCandleRecord(parsed as Record<string, unknown>);
}

function afterFee(amount: bigint): bigint {
  return amount * FEE_MULTIPLIER / 10_000n;
}

function updateRisk(equity: bigint): void {
  if (equity > peakEquity) peakEquity = equity;
  if ((peakEquity - equity) * 10_000n >= peakEquity * MAX_DRAWDOWN_BPS) riskOff = true;
}

function settleOrder(candle: Candle): void {
  if (pending === null) return;
  const fillAt = pending.t + STEP_MS;
  if (candle.t > fillAt) {
    pending = null; // The asset had no candle at the next step.
    return;
  }
  if (candle.t !== fillAt || candle.asset !== pending.asset) return;

  if (pending.side === 'buy') {
    const quantity = afterFee(pending.spend) * SCALE / candle.open;
    if (quantity > 0n) {
      cash -= pending.spend;
      const entry = Number(candle.open);
      position = {
        asset: candle.asset,
        quantity,
        initialStop: entry * (1 - Math.max(INITIAL_STOP, pending.volatility * STOP_VOL_MULTIPLIER)),
        trailDistance: Math.max(TRAILING_STOP, pending.volatility * TRAIL_VOL_MULTIPLIER),
        peakClose: entry,
      };
    }
  } else if (position !== null) {
    cash += afterFee(position.quantity * candle.open / SCALE);
    position = null;
    reenterAt = candle.t + REENTRY_BARS * STEP_MS;
    updateRisk(cash);
  }
  pending = null;
}

function entryVolatility(closes: number[]): number | null {
  if (closes.length <= TREND_BARS) return null;

  const end = closes.length - 1;
  const close = closes[end]!;
  const trendStart = closes[end - TREND_BARS]!;
  const recentStart = closes[end - MOMENTUM_BARS]!;
  if (close <= Math.max(...closes.slice(end - BREAKOUT_BARS, end))) return null;

  let absoluteReturns = 0;
  let recentAbsoluteMove = 0;
  for (let i = end - TREND_BARS + 1; i <= end; i++) {
    const move = Math.abs(closes[i]! - closes[i - 1]!);
    absoluteReturns += move / closes[i - 1]!;
    if (i > end - MOMENTUM_BARS) recentAbsoluteMove += move;
  }
  const volatility = absoluteReturns / TREND_BARS;
  const minTrendReturn = Math.max(TREND_MIN_RETURN, volatility * TREND_VOL_MULTIPLIER);
  const minMomentumReturn = Math.max(MOMENTUM_MIN_RETURN, volatility * MOMENTUM_VOL_MULTIPLIER);
  if (close < trendStart * (1 + minTrendReturn)) return null;
  if (close < recentStart * (1 + minMomentumReturn)) return null;
  if (close - recentStart < recentAbsoluteMove * MIN_EFFICIENCY) return null;
  return volatility;
}

function hasMarketSupport(candle: Candle): boolean {
  for (const [asset, history] of histories) {
    if (asset === candle.asset || history.t < candle.t - STEP_MS) continue;
    // Use the previous step for every peer, regardless of its order in this step.
    const end = history.closes.length - (history.t === candle.t ? 2 : 1);
    const start = end - TREND_BARS;
    if (start >= 0 && history.closes[end]! >= history.closes[start]! * (1 + TREND_MIN_RETURN)) return true;
  }
  return false;
}

function decide(line: string): Decision {
  const candle = parseCandle(line);
  if (candle === null || candle.t < lastTimestamp) return HOLD;

  let history = histories.get(candle.asset);
  if (history !== undefined && candle.t <= history.t) return HOLD;
  if (history === undefined || candle.t - history.t !== STEP_MS) {
    history = { t: candle.t, closes: [] };
    histories.set(candle.asset, history);
  }
  lastTimestamp = candle.t;
  history.t = candle.t;
  const close = Number(candle.close);
  history.closes.push(close);
  if (history.closes.length > TREND_BARS + 2) history.closes.shift();

  // Only one position or order at a time. Until its own next candle arrives,
  // a fill on a later asset of this step cannot affect any new order.
  settleOrder(candle);
  if (position !== null && position.asset === candle.asset) {
    updateRisk(cash + position.quantity * candle.close / SCALE);
    position.peakClose = Math.max(position.peakClose, close);
    const stop = Math.max(position.initialStop, position.peakClose * (1 - position.trailDistance));
    if (pending === null && (riskOff || close <= stop)) {
      pending = { side: 'sell', asset: candle.asset, t: candle.t };
      return SELL;
    }
  }
  if (position !== null || pending !== null || riskOff || candle.t < reenterAt) return HOLD;

  const volatility = entryVolatility(history.closes);
  if (volatility !== null && hasMarketSupport(candle)) {
    pending = { side: 'buy', asset: candle.asset, t: candle.t, spend: cash * BigInt(BUY_PCT) / 100n, volatility };
    return BUY;
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  process.stdin.setEncoding('utf8');
  let line = '';
  let oversized = false;
  for await (const chunk of process.stdin as AsyncIterable<string>) {
    let start = 0;
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      const fits = !oversized && line.length + end - start <= MAX_LINE_LENGTH;
      yield fits ? line + chunk.slice(start, end) : '';
      line = '';
      oversized = false;
      start = end + 1;
    }
    if (!oversized && line.length + chunk.length - start <= MAX_LINE_LENGTH) {
      line += chunk.slice(start);
    } else {
      line = '';
      oversized = true;
    }
  }
  if (oversized || line.length > 0) yield line;
}

for await (const line of stdinLines()) {
  const reply = `${JSON.stringify(decide(line))}\n`;
  if (!process.stdout.write(reply)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
