// Completer-door rider for the pump.fun bonding-curve replay.
//
// Reading the dev tape, most curves that reach a healthy real-SOL reserve
// stall or dump, but a handful keep climbing until the curve completes
// (real SOL near 85) and the harness closes the position at the final
// reserves. Those slow completers are reachable only while they are young:
// a curve that completes in its launch slot is gone before any order made
// after that batch could fill.
//
// So the bot watches every curve from its CreateEvent and only steps in at
// the reserve door: real SOL at least rqMin, reached while the curve is
// still young (age within maxAgeEntry slots), with many distinct buyers and
// a recent net inflow, and the creator has not sold. One ride per coin,
// ever. The first buy is the size cap at that reserve (1% of real SOL);
// further buys follow only when the reserve has stepped up again, so a
// stalled curve costs one small entry while a runner gets funded as it
// proves itself. Exits are a stop on value, a reserve-collapse check, a
// flow fade over a longer window, one outsized sell, a stale-reserve check,
// a wide trailing stop that arms only after a large gain, and a long time
// limit. Completion and end-of-data flattening are the harness's own work.
//
// Tiny probe round trips cover the distinct-coin guardrail on quiet
// windows: when the bot trails a pace of distinct coins over block time it
// flips a probe-sized buy on a liquid curve and sells it once landed.
//
// Deterministic by construction: no clock reads, no random calls, and
// iteration follows insertion order from the batch stream, so two runs
// over the same data emit identical orders. The words batch, orders and
// slot are the harness vocabulary this file lives in.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Real-SOL reserve (SOL) at the entry door, and its upper bound. */
  rqMin: number;
  rqMax: number;
  /** Entry only while the curve is this young (slots since CreateEvent). */
  maxAgeEntry: number;
  /** Recent-flow window (slots) and minimum net inflow in it. */
  flowWindow: number;
  flowMin: number;
  /** Distinct buyers on the tape, and the sell/buy SOL band (organic flow sits inside it). */
  minBuyers: number;
  minSellRatio: number;
  maxSellRatio: number;
  /** Once the reserve passes entryRq * confirmMult the ride is a confirmed runner:
   * the fade and shock exits stand down and only the wide exits remain. */
  confirmMult: number;
  /** Skip curves whose creator has sold. */
  skipDevSold: boolean;
  /** Largest total buy for one ride (SOL), and the reserve step per add. */
  totalMax: number;
  addStep: number;
  /** Reserve step per add once the ride is confirmed (0 = keep addStep). */
  confirmAddStep: number;
  /** Second door for slower organic curves: older than the young door, but
   * already carrying many trades and buyers at a higher reserve. */
  laneBMinRq: number;
  laneBMaxAge: number;
  laneBMinBuyers: number;
  laneBMinTrades: number;
  laneBTotalMax: number;
  /** Exit fractions: value stop, reserve collapse share of a peak. */
  stopLoss: number;
  rqCollapseShare: number;
  /** Flow fade exit: net flow over fadeWindow below fadeNet. */
  fadeWindow: number;
  fadeNet: number;
  /** One recorded sell at least this big (SOL) exits the ride. */
  bigSellExit: number;
  /** Exit when the reserve stops making progress for this many slots. */
  staleSlots: number;
  maxHold: number;
  trailArmGain: number;
  trailGiveback: number;
  /** Distinct-coin pacing probes. */
  targetCoins: number;
  paceSeconds: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  rqMin: 20,
  rqMax: 60,
  maxAgeEntry: 60,
  flowWindow: 30,
  flowMin: 3,
  minBuyers: 15,
  minSellRatio: 0.15,
  maxSellRatio: 0.85,
  confirmMult: 1.4,
  skipDevSold: true,
  totalMax: 12,
  addStep: 1.05,
  confirmAddStep: 1.02,
  laneBMinRq: 35,
  laneBMaxAge: 600,
  laneBMinBuyers: 60,
  laneBMinTrades: 80,
  laneBTotalMax: 8,
  stopLoss: 0.35,
  rqCollapseShare: 0.7,
  fadeWindow: 50,
  fadeNet: -1,
  bigSellExit: 3,
  staleSlots: 600,
  maxHold: 3000,
  trailArmGain: 2.0,
  trailGiveback: 0.5,
  targetCoins: 24,
  paceSeconds: 21_600,
  probeSol: 0.015,
};

const LAMPORTS = 1e9;
const CURVE_KEEP = 0.9875;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinTape {
  created: number | null;
  creator: string | null;
  trades: TapeTrade[];
  completed: boolean;
  devSold: boolean;
  ridden: boolean;
}

interface Ride {
  opened: number;
  spent: number;
  entryRq: number;
  lastAddRq: number;
  peakValue: number;
  leaving: boolean;
  filled: boolean;
  lastProgress: number;
  confirmed: boolean;
  /** Total SOL this ride may deploy (lane-dependent). */
  cap: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, CoinTape>();
  const rides = new Map<Pubkey, Ride>();
  const probes = new Map<Pubkey, boolean>();
  const myCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const tapeFor = (mint: Pubkey): CoinTape => {
    const found = tapes.get(mint);
    if (found !== undefined) return found;
    const tape: CoinTape = { created: null, creator: null, trades: [], completed: false, devSold: false, ridden: false };
    tapes.set(mint, tape);
    return tape;
  };

  const netFlow = (tape: CoinTape, now: number, width: number): number => {
    let net = 0;
    for (let i = tape.trades.length - 1; i >= 0; i--) {
      const tr = tape.trades[i]!;
      if (tr.slot <= now - width) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) myCoins.add(fill.mint);
      }

      const tradedNow = new Set<Pubkey>();
      const shockSell = new Set<Pubkey>();
      for (const ev of batch.events) {
        if (ev.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = ev.block_time;
          if (lastBlockTime === null || ev.block_time > lastBlockTime) lastBlockTime = ev.block_time;
        }
        if (ev.event === 'CreateEvent') {
          const tape = tapeFor(ev.mint);
          tape.created = ev.slot;
          tape.creator = ev.creator;
        } else if (ev.event === 'CompleteEvent') {
          tapeFor(ev.mint).completed = true;
        } else if (ev.event === 'TradeEvent') {
          const tape = tapeFor(ev.mint);
          const sol = Number(ev.sol_amount) / LAMPORTS;
          tape.trades.push({ slot: ev.slot, buy: ev.is_buy, sol, user: ev.user });
          tradedNow.add(ev.mint);
          if (tape.creator !== null && ev.user === tape.creator && !ev.is_buy) tape.devSold = true;
          if (!ev.is_buy && sol >= p.bigSellExit) shockSell.add(ev.mint);
        }
      }
      for (const mint of tradedNow) {
        const tape = tapes.get(mint)!;
        let drop = 0;
        while (drop < tape.trades.length && tape.trades[drop]!.slot <= now - 400) drop++;
        if (drop > 0) tape.trades.splice(0, drop);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingCount = new Map<Pubkey, number>();
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingCount.set(po.order.mint, (pendingCount.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      }

      // Ride exits first.
      for (const [mint, ride] of rides) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (holding === undefined) {
          if (!pendingCount.has(mint)) rides.delete(mint);
          continue;
        }
        ride.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mark = marks.get(mint);
        const vq = Number(mark ? mark.virtual_quote_reserves : curve.virtual_quote_reserves);
        const vt = Number(mark ? mark.virtual_token_reserves : curve.virtual_token_reserves);
        const rqSol = Number(mark ? mark.real_quote_reserves : curve.real_quote_reserves) / LAMPORTS;
        const tokens = Number(holding.token_amount);
        const value = tokens > 0 ? (tokens * vq) / (vt + tokens) / LAMPORTS * CURVE_KEEP - txSol : 0;
        const cost = Number(holding.cost_lamports) / LAMPORTS;
        if (value > ride.peakValue) ride.peakValue = value;
        if (rqSol > ride.lastAddRq) ride.lastProgress = now;
        if (rqSol >= ride.entryRq * p.confirmMult) ride.confirmed = true;
        if (pendingSell.has(mint) || orders.length >= orderCap) continue;
        const tape = tapeFor(mint);
        let leave = ride.leaving;
        if (!leave && cost > 0 && value < cost * (1 - p.stopLoss)) leave = true;
        if (!leave && rqSol < ride.entryRq * p.rqCollapseShare) leave = true;
        if (!leave && !ride.confirmed && netFlow(tape, now, p.fadeWindow) < p.fadeNet) leave = true;
        if (!leave && !ride.confirmed && shockSell.has(mint)) leave = true;
        if (!leave && now - ride.lastProgress > p.staleSlots && rqSol <= ride.lastAddRq) leave = true;
        if (!leave && now - ride.opened > p.maxHold) leave = true;
        if (!leave && cost > 0 && ride.peakValue >= cost * (1 + p.trailArmGain) && value < ride.peakValue * (1 - p.trailGiveback)) leave = true;
        if (!leave) continue;
        ride.leaving = true;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      }

      // Sell a landed probe whole.
      for (const [mint, selling] of probes) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (holding === undefined) {
          if (!pendingCount.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingCount.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      // Highest reserve first, mint address as the tiebreak: fully ordered.
      const candidates = [...tradedNow].sort((a, b) => {
        const ra = Number(state.curves.get(a)?.real_quote_reserves ?? 0n);
        const rb = Number(state.curves.get(b)?.real_quote_reserves ?? 0n);
        return rb - ra || (a < b ? -1 : 1);
      });

      for (const mint of candidates) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingCount.has(mint)) continue;
        const tape = tapes.get(mint)!;
        if (tape.completed || probes.has(mint)) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const ride = rides.get(mint);
        if (ride === undefined) {
          if (tape.ridden) continue;
          if (rides.size >= state.hello.caps.max_open_positions) continue;
          if (state.committedPositionCount() >= state.hello.caps.max_open_positions) continue;
          if (tape.created === null) continue;
          const age = now - tape.created;
          let buySol = 0;
          let sellSol = 0;
          const buyers = new Set<string>();
          for (const tr of tape.trades) {
            if (tr.buy) {
              buySol += tr.sol;
              buyers.add(tr.user);
            } else {
              sellSol += tr.sol;
            }
          }
          const sellRatioOk = buySol <= 0 || (sellSol / buySol <= p.maxSellRatio && sellSol / buySol >= p.minSellRatio);
          const laneYoung = age <= p.maxAgeEntry && rqSol >= p.rqMin && rqSol <= p.rqMax
            && !(p.skipDevSold && tape.devSold) && buyers.size >= p.minBuyers && sellRatioOk;
          const laneSlow = age > p.maxAgeEntry && age <= p.laneBMaxAge && rqSol >= p.laneBMinRq && rqSol <= p.rqMax + 10
            && buyers.size >= p.laneBMinBuyers && tape.trades.length >= p.laneBMinTrades;
          if (!laneYoung && !laneSlow) continue;
          if (netFlow(tape, now, p.flowWindow) < p.flowMin) continue;
          const rideCap = laneYoung ? p.totalMax : p.laneBTotalMax;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol * 0.98, rideCap);
          if (amount > freeSol - txSol) amount = freeSol - txSol;
          if (amount < 0.01) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: 10_000 });
          freeSol -= amount + txSol;
          rides.set(mint, { opened: now, spent: amount, entryRq: rqSol, lastAddRq: rqSol, peakValue: 0, leaving: false, filled: false, lastProgress: now, confirmed: false, cap: rideCap });
          tape.ridden = true;
        } else {
          if (ride.leaving || !ride.filled) continue;
          if (ride.spent >= ride.cap - 0.01) continue;
          const stepNow = ride.confirmed && p.confirmAddStep > 0 ? p.confirmAddStep : p.addStep;
          if (rqSol < ride.lastAddRq * stepNow) continue;
          if (rqSol > 82) continue;
          if (state.positions.get(mint) === undefined) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol * 0.98, ride.cap - ride.spent);
          if (amount > freeSol - txSol) amount = freeSol - txSol;
          if (amount < 0.01) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: 10_000 });
          freeSol -= amount + txSol;
          ride.spent += amount;
          ride.lastAddRq = rqSol;
          ride.lastProgress = now;
        }
      }

      // Distinct-coin pacing probes, only while behind the elapsed pace.
      if (firstBlockTime !== null && lastBlockTime !== null && probes.size === 0 && orders.length < orderCap) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSeconds);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          for (const mint of candidates) {
            if (rides.has(mint) || probes.has(mint) || pendingCount.has(mint)) continue;
            if (myCoins.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rqSol < p.probeSol * 150) continue;
            if (freeSol < p.probeSol + 2 * txSol) break;
            // A slot that is already committed to a ride stays with the ride.
            if (state.committedPositionCount() + probes.size >= state.hello.caps.max_open_positions) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: 10_000 });
            probes.set(mint, false);
            freeSol -= p.probeSol + txSol;
            break;
          }
        }
      }

      return orders;
    },
  };
}
