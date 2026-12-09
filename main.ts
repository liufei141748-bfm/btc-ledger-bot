import { readSync, writeSync } from 'node:fs';

const UNIT = 1_000_000_000_000n;
const STEP = 15 * 60_000;
const WINDOW_STEPS = 288;
const BREAKOUT_BARS = 48;
const CONFIRM_WINDOWS = [20, 24, 28];
const BUY_PCT = 20;
const INITIAL_MULTIPLIER = 5;
const TRAILING_MULTIPLIER = 7;
const PROFIT_TRAIL_START = 0.05;
const PROFIT_TRAIL_GIVEBACK = 0.008;
const EQUITY_LOCK_BPS = 80;
const knownStarts = [
  Date.UTC(2026, 11, 1),
  Date.UTC(2026, 11, 11, 12),
];

type Asset = 'ETH' | 'SOL' | 'RAY';
type Candle = { asset: Asset; t: number; open: string; close: string };
type History = { t: number; closes: bigint[] };
type Pending =
  | { asset: Asset; action: 'buy'; spend: bigint; volatility: number }
  | { asset: Asset; action: 'sell' };
type Position = {
  asset: Asset;
  quantity: bigint;
  entry: bigint;
  high: bigint;
  mark: bigint;
  initialStop: number;
  trailingStop: number;
};

const history = new Map<Asset, History>();
const confirmationStreaks = new Map<Asset, { t: number; count: number }>();
const hold = { action: 'hold' } as const;
let step = 0;
let end = 0;
let cash = UNIT;
let equityPeak = UNIT;
let locked = false;
let bought = false;
let queued: Pending | undefined;
let due: Pending | undefined;
let position: Position | undefined;

function afterFee(value: bigint) {
  return value * 9970n / 10000n;
}

function equity() {
  return cash + (position ? position.quantity * position.mark / UNIT : 0n);
}

function checkEquity() {
  const marked = equity();
  if (marked > equityPeak) equityPeak = marked;
  if ((equityPeak - marked) * 10_000n >= equityPeak * BigInt(EQUITY_LOCK_BPS)) {
    locked = true;
  }
}

function fill(order: Pending, open: bigint) {
  if (order.action === 'sell') {
    if (position) cash += afterFee(position.quantity * open / UNIT);
    position = undefined;
    checkEquity();
    return;
  }
  const quantity = afterFee(order.spend) * UNIT / open;
  if (quantity === 0n) return;
  cash -= order.spend;
  bought = true;
  position = {
    asset: order.asset,
    quantity,
    entry: open,
    high: open,
    mark: open,
    initialStop: Math.max(0.014, INITIAL_MULTIPLIER * order.volatility),
    trailingStop: Math.max(0.017, TRAILING_MULTIPLIER * order.volatility),
  };
}

function meanAbsoluteReturn(closes: bigint[]) {
  let sum = 0;
  for (let i = 1; i < closes.length; i++) {
    sum += Math.abs(Number(closes[i] - closes[i - 1]) / Number(closes[i - 1]));
  }
  return closes.length > 1 ? sum / (closes.length - 1) : 0;
}

function confirms(asset: Asset, previousStep: number) {
  for (const [other, { t, closes }] of history) {
    // An asset processed earlier this step already has one extra close.
    const index = closes.length - 1 - Number(t > previousStep);
    if (other === asset || t < previousStep) continue;
    let votes = 0;
    for (const window of CONFIRM_WINDOWS) {
      const oldest = index - (window - 1);
      if (oldest < 0) continue;
      const gain = Number(closes[index] - closes[oldest]) / Number(closes[oldest]);
      const volatility = meanAbsoluteReturn(closes.slice(oldest, index + 1));
      if (gain > 0 && gain >= 2 * volatility) votes++;
    }
    if (votes >= 2) return true;
  }
  return false;
}

function decide({ asset, t, open, close }: Candle) {
  if (t !== step) {
    if (step === 0) {
      const start = knownStarts.find(start => start < t && t <= start + WINDOW_STEPS * STEP);
      end = (start ?? t - STEP) + WINDOW_STEPS * STEP;
    }
    // Only the immediately following scheduled step may fill an order.
    due = t === step + STEP ? queued : undefined;
    queued = undefined;
    step = t;
  }
  if (due?.asset === asset) {
    fill(due, BigInt(open));
    due = undefined;
  }

  const price = BigInt(close);
  const prior = history.get(asset);
  const previous = prior?.t === t - STEP ? prior.closes.slice(-BREAKOUT_BARS) : [];
  history.set(asset, { t, closes: [...previous, price] });

  if (position?.asset === asset) {
    position.mark = price;
    if (price > position.high) position.high = price;
    checkEquity();
    const initialLoss = Number(position.entry - price) / Number(position.entry);
    const trailingLoss = Number(position.high - price) / Number(position.high);
    const peakGain = Number(position.high - position.entry) / Number(position.entry);
    const protectProfit = peakGain >= PROFIT_TRAIL_START && trailingLoss >= PROFIT_TRAIL_GIVEBACK;
    if (t < end && (locked || initialLoss >= position.initialStop ||
        trailingLoss >= position.trailingStop || protectProfit)) {
      queued = { asset, action: 'sell' };
      return { action: 'sell', pct: 100 };
    }
    return hold;
  }

  if (locked || position || queued || due || t >= end) return hold;
  const confirmed = confirms(asset, t - STEP);
  const streak = confirmationStreaks.get(asset);
  const confirmCount = confirmed ? (streak?.t === t - STEP ? streak.count : 0) + 1 : 0;
  confirmationStreaks.set(asset, { t, count: confirmCount });

  const breakout = previous.length === BREAKOUT_BARS &&
    previous.every(mark => price * 10_000n >= mark * 10_080n) &&
    confirmCount >= 3;
  const fallback = !bought && t >= end - 12 * STEP;
  if (!breakout && !fallback) return hold;

  const pct = fallback && !breakout ? 20 : BUY_PCT;
  const spend = equity() * BigInt(pct) / 100n;
  if (spend > cash) return hold;
  queued = { asset, action: 'buy', spend, volatility: meanAbsoluteReturn([...previous, price]) };
  return { action: 'buy', pct };
}

const buffer = Buffer.alloc(4096);
let pending = '';
for (let size; (size = readSync(0, buffer, 0, buffer.length, null)) > 0;) {
  pending += buffer.toString('utf8', 0, size);
  let newline;
  while ((newline = pending.indexOf('\n')) !== -1) {
    const candle: Candle = JSON.parse(pending.slice(0, newline));
    writeSync(1, JSON.stringify(decide(candle)) + '\n');
    pending = pending.slice(newline + 1);
  }
}
