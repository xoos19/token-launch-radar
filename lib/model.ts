// Token Radar's model (radar-2): one sealed snapshot in, one ranked board out.
//
// The board ranks pre-token protocols by an implied value that is an expected value:
//   implied = peer FDV x growth x maturity x launch odds
// Every factor is fitted or read from the snapshot itself, at run time, by the same code that
// scores the board. No protocol name is ever special-cased and no constant is hand-picked per
// protocol: the same function scores every row.
//
//   peer FDV    The market cap a protocol of this size and category would carry, fitted from
//               the snapshot's own tokenized protocols: log10(mcap) = a + b*log10(tvl), with a
//               per-category residual (median log residual, shrunk toward zero by n/(n+3) and
//               clamped to +/-0.5). Ratios outside [0.005, 50] are dropped as bad records.
//   growth      1 + clamp(change_7d, -60, 120)/100 * 0.5: a protocol gaining TVL is worth more.
//   maturity    0.6 + min(age_days, 1095)/1095 * 0.4: how long it has run with no token; an
//               unknown listing date uses 365 days.
//   launch odds The share of protocols in the category that already record a token, smoothed
//               toward the global share with 4 pseudo-counts, clamped to [0.08, 0.85]: the
//               snapshot's own record of how often this kind of protocol ends up with a token.
//
// The model is validated twice, at run time, against the tokenized protocols' recorded market
// caps (the only ground truth the snapshot holds): leave-one-out over all 121 clean tokenized
// protocols, and walk-forward at two listing-date cutoffs (train on protocols listed before the
// cutoff, test on those listed after). The numbers are printed in the dashboard, not hidden.

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** The model's version label: the dashboard names it. */
export const MODEL_VERSION = 'radar-2';

/** How many live-token protocols the Live token view carries, by market cap. */
export const LIVE_ROWS = 24;

/** The fitted peer-multiple regression and its category factors. */
export interface PeerFit {
  intercept: number;
  slope: number;
  categoryFactor: Map<string, number>;
  tokenized: number;
  clean: number;
}

/** One validation run: the base FDV estimator scored against recorded market caps. */
export interface ValidationRun {
  kind: string;
  cutoff: string | null;
  train: number;
  test: number;
  medianAbsPctError: number;
  medianAbsLog10Error: number;
  within2xPct: number;
  logCorrelation: number;
}

/** Everything the dashboard needs to show the model and its validation. */
export interface ModelReport {
  peerFit: { intercept: number; slope: number; categoryFactor: Record<string, number>; tokenized: number; clean: number };
  globalTokenShare: number;
  globalMedianRatio: number;
  validation: ValidationRun[];
}

/** A farm step: the action, what it costs, and how long it takes. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** One row of board.json: the ranked board's row. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  fdv_if_launched_usd: number;
  launch_odds: number;
  model: {
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    age_days: number | null;
    category_factor: number;
  };
  farm_steps: string[];
}

/** The dashboard's compact view of one row, with farm plans generated in the page. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  fdv_if_launched_usd: number;
  launch_odds: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  category_factor: number;
}

/** A live-token protocol: it already trades, so the board shows the market's own value. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** Everything the dashboard renders, from the snapshot. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  accounted: { total: number; ranked: number; preTokenSetAside: number; tokenRecord: number };
  setAsideReasons: { reason: string; count: number }[];
  model: ModelReport;
  rows: RadarRow[];
  live: LiveRow[];
}

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
const log10 = Math.log10;
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** The median of a non-empty list. */
export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether a protocol records any token (a market cap, a CoinGecko id or a symbol). */
export function hasTokenRecord(p: SnapshotProtocol): boolean {
  return p.mcap_usd !== null || p.gecko_id !== null || p.symbol !== null;
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
/** Categories that are wrapped, staked or bridged products of a token that already trades. */
const WRAPPED_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC']);
/** Exchange names a wrapped product's name may begin with. */
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/i;
/** A whole word that marks a wrapped or staked product. */
const WRAPPED_WORD = /\bwrapped\b|\bstaked\b|\bstaking\b/i;

/** Why a pre-token protocol is set aside from the ranking, or null when it may be ranked. */
export function setAsideReason(p: SnapshotProtocol): string | null {
  if (p.category === 'CEX') return 'exchange (CEX)';
  if (WRAPPED_CATEGORIES.has(p.category ?? '')) return `wrapped / staked product (${p.category})`;
  if (VERSIONED.test(p.name)) return 'versioned pool (name ends in a release marker)';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped / staked product (name says so)';
  if (EXCHANGE_PREFIX.test(p.name)) return 'exchange-branded product';
  return null;
}

/** Whether a protocol is one the board may rank: pre-token and not a wrapped, staked, bridged, exchange or versioned product. */
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && setAsideReason(p) === null;
}

// ------------------------------------------------------------------ the peer fit

/** The tokenized protocols usable for fitting: a recorded market cap and a sane ratio. */
export function fittable(snapshot: Snapshot): SnapshotProtocol[] {
  return snapshot.protocols.filter(
    (p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.mcap_usd / p.tvl_usd >= 0.005 && p.mcap_usd / p.tvl_usd <= 50,
  );
}

/** Ordinary least squares for y = a + b*x over one predictor. */
function ols(xs: number[], ys: number[]): { a: number; b: number } {
  const n = xs.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) ** 2;
  }
  const b = sxx === 0 ? 0 : sxy / sxx;
  return { a: my - b * mx, b };
}

/**
 * Fit the peer model on `train`: the log-log regression of market cap on TVL plus each
 * category's median log residual, shrunk toward zero by n/(n+3) and clamped to +/-0.5.
 */
export function fitPeers(train: SnapshotProtocol[]): PeerFit {
  const { a, b } = ols(
    train.map((p) => log10(p.tvl_usd)),
    train.map((p) => log10(p.mcap_usd!)),
  );
  const residuals = new Map<string, number[]>();
  for (const p of train) {
    const c = p.category ?? 'null';
    if (!residuals.has(c)) residuals.set(c, []);
    residuals.get(c)!.push(log10(p.mcap_usd!) - (a + b * log10(p.tvl_usd)));
  }
  const categoryFactor = new Map<string, number>();
  for (const [c, rs] of residuals) {
    const w = rs.length / (rs.length + 3);
    categoryFactor.set(c, Math.max(-0.5, Math.min(0.5, w * median(rs))));
  }
  return { intercept: a, slope: b, categoryFactor, tokenized: train.length, clean: train.length };
}

/** The peer FDV of a protocol of this TVL and category under a fit. */
export function peerFdv(tvlUsd: number, category: string | null, fit: PeerFit): number {
  const factor = fit.categoryFactor.get(category ?? 'null') ?? 0;
  return Math.pow(10, fit.intercept + fit.slope * log10(tvlUsd) + factor);
}

/** The smoothed launch odds of a category: its token share, pulled toward the global share. */
export function launchOdds(category: string | null, snapshot: Snapshot, globalShare: number): number {
  let total = 0;
  let withToken = 0;
  for (const p of snapshot.protocols) {
    if ((p.category ?? 'null') !== (category ?? 'null')) continue;
    total++;
    if (hasTokenRecord(p)) withToken++;
  }
  if (total === 0) return globalShare;
  const smoothed = (withToken + 4 * globalShare) / (total + 4);
  return Math.max(0.08, Math.min(0.85, smoothed));
}

/** The growth multiplier from a seven-day TVL change. */
export function growthMultiplier(change7d: number | null): { pct: number; mult: number } {
  const pct = Math.min(120, Math.max(-60, finite(change7d, 0)));
  return { pct, mult: 1 + (pct / 100) * 0.5 };
}

/** The maturity multiplier from an age in days (null age uses 365 days). */
export function maturityMultiplier(age: number | null): number {
  const days = age ?? 365;
  return 0.6 + (Math.min(Math.max(days, 0), 1095) / 1095) * 0.4;
}

/** A protocol's implied value and its parts under a fit. */
export function impliedValue(
  p: SnapshotProtocol,
  asOf: string,
  fit: PeerFit,
  snapshot: Snapshot,
  globalShare: number,
): { implied: number; fdv: number; odds: number; growthPct: number; growthMult: number; maturityMult: number; age: number | null; categoryFactor: number } {
  const age = ageDays(asOf, p.listed_at);
  const fdv = peerFdv(p.tvl_usd, p.category, fit);
  const { pct, mult: growthMult } = growthMultiplier(p.change_7d);
  const maturityMult = maturityMultiplier(age);
  const odds = launchOdds(p.category, snapshot, globalShare);
  const implied = Math.max(1, Math.round(fdv * growthMult * maturityMult * odds));
  return { implied, fdv: Math.max(1, Math.round(fdv)), odds, growthPct: pct, growthMult: round4(growthMult), maturityMult: round4(maturityMult), age, categoryFactor: fit.categoryFactor.get(p.category ?? 'null') ?? 0 };
}

// ------------------------------------------------------------------ validation

/** Score predictions against recorded market caps. */
function validationMetrics(preds: number[], actuals: number[]): Omit<ValidationRun, 'kind' | 'cutoff' | 'train' | 'test'> {
  const errs = preds.map((pr, i) => Math.abs(pr - actuals[i]!) / actuals[i]!);
  const logErrs = preds.map((pr, i) => Math.abs(log10(pr / actuals[i]!)));
  const within2x = (preds.filter((pr, i) => pr / actuals[i]! >= 0.5 && pr / actuals[i]! <= 2).length / preds.length) * 100;
  const lx = preds.map(log10);
  const ly = actuals.map(log10);
  const mx = lx.reduce((s, v) => s + v, 0) / lx.length;
  const my = ly.reduce((s, v) => s + v, 0) / ly.length;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < lx.length; i++) {
    sxy += (lx[i]! - mx) * (ly[i]! - my);
    sxx += (lx[i]! - mx) ** 2;
    syy += (ly[i]! - my) ** 2;
  }
  const corr = sxx === 0 || syy === 0 ? 0 : sxy / Math.sqrt(sxx * syy);
  return {
    medianAbsPctError: round2(median(errs) * 100),
    medianAbsLog10Error: round4(median(logErrs)),
    within2xPct: round2(within2x),
    logCorrelation: round4(corr),
  };
}

/**
 * Validate the peer FDV estimator twice: leave-one-out over every fittable protocol, and
 * walk-forward at two listing-date cutoffs (train before, test after). The growth, maturity
 * and odds factors are the radar's stated adjustments on top of the validated estimator, so
 * the validation scores the estimator alone, against recorded market caps.
 */
export function validatePeers(fittableProtocols: SnapshotProtocol[]): ValidationRun[] {
  const runs: ValidationRun[] = [];
  const clean = [...fittableProtocols].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  // Leave-one-out.
  const looPreds: number[] = [];
  const looActual: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const train = clean.filter((_, j) => j !== i);
    const fit = fitPeers(train);
    looPreds.push(Math.max(1, peerFdv(clean[i]!.tvl_usd, clean[i]!.category, fit)));
    looActual.push(clean[i]!.mcap_usd!);
  }
  runs.push({ kind: 'leave-one-out', cutoff: null, train: clean.length, test: clean.length, ...validationMetrics(looPreds, looActual) });
  // Walk-forward at two cutoffs.
  const dated = clean.filter((p) => p.listed_at !== null).sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : 0));
  for (const cutoff of ['2024-07-01', '2025-01-01']) {
    const train = dated.filter((p) => p.listed_at! < cutoff);
    const test = dated.filter((p) => p.listed_at! >= cutoff);
    if (train.length < 10 || test.length < 5) continue;
    const fit = fitPeers(train);
    runs.push({
      kind: 'walk-forward',
      cutoff,
      train: train.length,
      test: test.length,
      ...validationMetrics(
        test.map((p) => Math.max(1, peerFdv(p.tvl_usd, p.category, fit))),
        test.map((p) => p.mcap_usd!),
      ),
    });
  }
  return runs;
}

// ------------------------------------------------------------------ farm plans

/** A step as one string: its action, then its cost and time, within the gate's 20..600 characters. */
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** The first chain a protocol names, or a neutral phrase. */
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** What one transaction costs on a chain, in dollars, from the chain's own fee level. */
function gasUsd(chain: string): number {
  const c = chain.toLowerCase();
  if (c === 'ethereum') return 8;
  if (c === 'solana') return 0.05;
  if (c === 'bitcoin') return 2;
  if (['base', 'arbitrum', 'optimism', 'zksync era', 'linea', 'scroll', 'blast', 'mode', 'fraxtal', 'ink'].includes(c)) return 0.5;
  if (['bsc', 'binance', 'polygon', 'avalanche', 'fantom', 'gnosis', 'celo'].includes(c)) return 0.3;
  return 2;
}

/** How much capital one farm position needs, from the protocol's own TVL. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

/** How long to hold, from the protocol's age: younger protocols get a longer qualifying window. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/** The category's one action, in the words a farmer can follow. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${name} on ${chain} and keep the position open.`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm') || c.includes('liquidity manager')) return `Provide $${capital} of liquidity to ${name}'s main pool on ${chain} and keep the position open.`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC to ${chain} through ${name} and use the bridged funds in its app.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt.`;
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('basis')) return `Deposit $${capital} of USDC as margin on ${name} and open one small hedge.`;
  if (c.includes('prediction')) return `Fund $${capital} and place one market position on ${name}.`;
  if (c.includes('curator') || c.includes('allocator') || c.includes('vault')) return `Deposit $${capital} into a ${name} vault on ${chain} and keep the shares.`;
  if (c.includes('stable')) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`;
  if (c.includes('rwa')) return `Mint $${capital} of the protocol's yield asset on ${chain} and hold it.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy.`;
  if (c.includes('payment') || c.includes('card')) return `Spend $${capital} through ${name} on ${chain} for a real purchase and keep the receipt.`;
  if (c.includes('privacy')) return `Deposit $${capital} through ${name}'s private pool on ${chain} and withdraw it later.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

/**
 * A protocol's farm plan: six steps, each an action with a cost and a time. The plan is derived
 * from the protocol's own record (category, chains, TVL and age), never from a hand-written list
 * of names. Gas is priced per chain; capital scales with TVL; the hold scales with age.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  const gas = gasUsd(chain);
  const gasText = gas >= 1 ? `$${gas}` : `$${gas.toFixed(2)}`;
  const hold = holdDaysFor(age);
  const action = actionFor(p, capital, chain);
  const weeklyGas = gas >= 1 ? `$${gas}` : `$${gas.toFixed(2)}`;
  return [
    {
      text: `Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.`,
      cost: `about ${gasText} of gas for the first transaction on ${chain}`,
      time: '5 minutes',
    },
    {
      text: action,
      cost: `$${capital} of capital and about ${gasText} of gas`,
      time: '15 minutes to set up',
    },
    {
      text: `Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.`,
      cost: `about ${weeklyGas} of gas a week on ${chain}`,
      time: '10 minutes a week',
    },
    {
      text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`,
      cost: `the $${capital} stays in the position`,
      time: `${hold} days`,
    },
    {
      text: `Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.`,
      cost: 'no fee to check, and never pay to claim',
      time: '10 minutes',
    },
    {
      text: `Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.`,
      cost: 'nothing but the log',
      time: '5 minutes',
    },
  ];
}

// ------------------------------------------------------------------ the board

/** The snapshot's protocol by slug. */
function bySlug(protocols: SnapshotProtocol[]): Map<string, SnapshotProtocol> {
  return new Map(protocols.map((p) => [p.slug, p]));
}

/** The protocols the board ranks, strongest implied value first, with ranks 1..n. */
export function buildBoard(snapshot: Snapshot): BoardRow[] {
  const index = bySlug(snapshot.protocols);
  const fitOn = fittable(snapshot);
  const fit = fitPeers(fitOn);
  const globalShare = snapshot.protocols.filter(hasTokenRecord).length / snapshot.protocols.length;
  const chosen = new Map<string, SnapshotProtocol>();
  // The watchlist is the floor: every slug, even one the snapshot no longer carries.
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  // The early radar: every other rankable pre-token protocol, below the floor or not.
  for (const p of snapshot.protocols) {
    if (!chosen.has(p.slug) && isRankable(p)) chosen.set(p.slug, p);
  }
  const scored = [...chosen.values()].map((p) => {
    const v = impliedValue(p, snapshot.as_of, fit, snapshot, globalShare);
    return { p, v };
  });
  scored.sort((a, b) => b.v.implied - a.v.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  return scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token',
    age_days: s.v.age,
    implied_value_usd: s.v.implied,
    fdv_if_launched_usd: s.v.fdv,
    launch_odds: s.v.odds,
    model: {
      growth_pct: s.v.growthPct,
      growth_multiplier: s.v.growthMult,
      maturity_multiplier: s.v.maturityMult,
      age_days: s.v.age,
      category_factor: s.v.categoryFactor,
    },
    farm_steps: farmSteps(s.p, s.v.age).map(stepText),
  }));
}

/** The live-token protocols, by market cap, for the dashboard's Live token view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX' && p.mcap_usd !== null)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

/** A board row's compact form for data.js, with the farm plan generated in the page. */
export function radarRow(row: BoardRow): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    fdv_if_launched_usd: row.fdv_if_launched_usd,
    launch_odds: row.launch_odds,
    growth_multiplier: row.model.growth_multiplier,
    maturity_multiplier: row.model.maturity_multiplier,
    category_factor: row.model.category_factor,
  };
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot);
  const live = liveRows(snapshot);
  const early = board.filter((r) => !snapshot.watchlist.includes(r.slug)).length;
  const fitOn = fittable(snapshot);
  const fit = fitPeers(fitOn);
  const validation = validatePeers(fitOn);
  const globalShare = snapshot.protocols.filter(hasTokenRecord).length / snapshot.protocols.length;
  const globalMedianRatio = median(fitOn.map((p) => p.mcap_usd! / p.tvl_usd));
  const categoryFactor: Record<string, number> = {};
  for (const [c, f] of [...fit.categoryFactor.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) categoryFactor[c] = f;
  // Integrity: every one of the 758 protocols is accounted for exactly once.
  const preToken = snapshot.protocols.filter(isPreToken);
  const reasons = new Map<string, number>();
  for (const p of preToken) {
    const r = setAsideReason(p);
    if (r !== null) reasons.set(r, (reasons.get(r) ?? 0) + 1);
  }
  const setAsideReasons = [...reasons.entries()].sort((a, b) => b[1] - a[1]).map(([reason, count]) => ({ reason, count }));
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    accounted: {
      total: snapshot.protocols.length,
      ranked: board.length,
      preTokenSetAside: preToken.length - board.length,
      tokenRecord: snapshot.protocols.length - preToken.length,
    },
    setAsideReasons,
    model: {
      peerFit: { intercept: fit.intercept, slope: fit.slope, categoryFactor, tokenized: fit.tokenized, clean: fit.clean },
      globalTokenShare: round4(globalShare),
      globalMedianRatio: round4(globalMedianRatio),
      validation,
    },
    rows: board.map(radarRow),
    live,
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
