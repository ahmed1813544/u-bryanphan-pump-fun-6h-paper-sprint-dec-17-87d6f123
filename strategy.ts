// Fresh-momentum scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most new pump.fun coins dump within minutes, so the bot only buys a coin once its
// opening tape proves real demand, and it gets out fast. A coin qualifies while it is still
// young (a few slots to a couple of minutes after its CreateEvent) when:
//   - the creator has not sold anything yet,
//   - several distinct wallets (not the creator) have bought, with net SOL flowing in,
//   - the price has already run up a little from its create price but not exploded,
//   - no single buyer dominates the early tape (a bundled launch waiting to dump),
//   - the curve holds enough real SOL that a 1%-of-reserve buy is worth the tx fee.
// One buy per coin, sized small (stakeSol, capped at 1% of real SOL). The position is sold
// on the first of: a first take-profit that banks tpPart of it and lets the rest ride with
// the trailing stop toward completion, a fixed stop-loss, a trailing stop once the position
// is up, the creator selling, one very large sell, or a max hold time. A curve that
// completes is closed by the replay at its final reserves.
//
// Guardrail pacing: the run must end with at least 20 distinct coins each with a round trip
// of >= 0.01 SOL. When the bot's own fills or coins lag a pace set in block time, it opens
// tiny probe round trips (buy probeSol, sell it all as soon as the buy lands) on liquid curves
// it has not traded yet, until it is back on pace.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Youngest age (slots since CreateEvent) at which a first buy may be decided. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Distinct non-creator buyers that must have bought before entry. */
  minBuyers: number;
  /** Trades (buys + sells) that must have been seen before entry. */
  minTrades: number;
  /** Net SOL bought (buys minus sells) since create, at entry. */
  minNetSol: number;
  /** Price now over the create price, minus 1: lower bound at entry. */
  minRunup: number;
  /** Same, upper bound: skip coins that already exploded. */
  maxRunup: number;
  /** Largest single non-creator buyer's share of the tape's buy SOL, at most. */
  maxBuyerShare: number;
  /** Creator's own buys since create, at most (SOL). */
  maxDevBuySol: number;
  /** Real SOL reserve window at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** SOL to put into one position. */
  stakeSol: number;
  /** Price now at least this share of the highest trade price since create. */
  nearHigh: number;
  /** Recent-flow window (slots) and the net SOL it must show at entry. */
  flowWindow: number;
  minFlowSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Sell the whole position once its value is cost * (1 + takeProfit). */
  takeProfit: number;
  /** Fraction of the position sold at takeProfit (1 = sell all); the rest rides with the
   * trailing stop toward completion. */
  tpPart: number;
  /** Sell the whole position once its value is cost * (1 - stopLoss). */
  stopLoss: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Once armed, sell when value falls below peak * (1 - trail). */
  trail: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held (unless the position is up a lot). */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /**
   * Guardrail pacing: the run must end with at least targetCoins distinct coins and
   * targetFills fills. When the bot's own fills or coins lag those targets scaled by the
   * share of paceSecs elapsed (block time since the first batch), it opens tiny probe round
   * trips (buy probeSol, sell it all as soon as the buy lands) until it is back on pace.
   */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

// The settings main.ts trades with. Chosen by sweeping on the kit's dev window with
// tools/drive.ts, preferring flat regions of the grid over its single best cell, and
// checked on the first-6h slice of the window (the final window is 6 hours long).
export const DEFAULT_PARAMS: Params = {
  minAge: 4,
  maxAge: 30,
  minBuyers: 5,
  minTrades: 3,
  minNetSol: 3,
  minRunup: 0.05,
  maxRunup: 0.8,
  maxBuyerShare: 0.6,
  maxDevBuySol: 2.5,
  minRqSol: 1,
  maxRqSol: 40,
  stakeSol: 0.05,
  nearHigh: 0.9,
  flowWindow: 10,
  minFlowSol: 0.1,
  minBuySol: 0.01,
  buySlipBps: 1000,
  takeProfit: 0.6,
  tpPart: 1,
  stopLoss: 0.08,
  trailArm: 0.15,
  trail: 0.25,
  bigSellSol: 5,
  maxHold: 3600,
  holdIfUp: 0.5,
  cooldown: 300,
  maxEntries: 1,
  maxExposureSol: 2,
  targetCoins: 30,
  targetFills: 120,
  paceSecs: 21600,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
/** Curve fee on a sale: protocol 95 bps + creator 30 bps. */
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string | null;
  /** Price (SOL per token) at create: virtual quote / virtual token reserves. */
  createPrice: number;
  ticks: Tick[];
  /** Highest trade price seen since create. */
  high: number;
  entries: number;
  lastExit: number;
  devBuySol: number;
  devSold: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  filled: boolean;
  /** The first take-profit already sold tpPart of this position. */
  tookProfit: boolean;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: null, createPrice: 0, ticks: [], high: 0, entries: 0, lastExit: -1e12, devBuySol: 0, devSold: false };
      coins.set(mint, c);
    }
    return c;
  };

  /** Entry signal on a coin's tape at slot `now`, with the curve's live reserves. */
  const entrySignal = (c: Coin, now: number, price: number, rqSol: number): boolean => {
    if (c.created === null || c.creator === null) return false;
    const age = now - c.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (c.devSold || c.devBuySol > p.maxDevBuySol) return false;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (c.createPrice <= 0) return false;
    const runup = price / c.createPrice - 1;
    if (runup < p.minRunup || runup > p.maxRunup) return false;
    // Still near its high: a coin that pumped and already gave it back is not momentum.
    if (c.high > 0 && price < c.high * p.nearHigh) return false;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    const byUser = new Map<string, number>();
    for (const t of c.ticks) {
      if (t.buy) {
        buySol += t.sol;
        buys++;
        if (t.user !== c.creator) byUser.set(t.user, (byUser.get(t.user) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
      }
    }
    if (c.ticks.length < p.minTrades || buys < p.minBuyers) return false;
    if (byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    // Still buying right now, not just earlier in the window.
    if (p.flowWindow > 0) {
      let flow = 0;
      for (let i = c.ticks.length - 1; i >= 0; i--) {
        const t = c.ticks[i]!;
        if (t.slot <= now - p.flowWindow) break;
        flow += t.buy ? t.sol : -t.sol;
      }
      if (flow < p.minFlowSol) return false;
    }
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          const vt = Number(e.virtual_token_reserves);
          c.createPrice = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const vt = Number(e.virtual_token_reserves);
          const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
          c.ticks.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          if (price > c.high) c.high = price;
          if (c.creator !== null && e.user === c.creator) {
            if (e.is_buy) c.devBuySol += sol;
            else c.devSold = true;
          }
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      // Tapes only need the young window: drop ticks older than maxAge + slack.
      const keepFrom = now - (p.maxAge + 5);
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.ticks.length && c.ticks[cut]!.slot < keepFrom) cut++;
        if (cut > 0) c.ticks.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: take profit, stop loss, trailing stop, creator sell, big sell, max hold.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) c.lastExit = now;
            else c.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const c = coinOf(mint);
        // First take-profit: bank tpPart of the position, let the rest ride.
        if (!exit && !h.tookProfit && value >= cost * (1 + p.takeProfit)) {
          if (p.tpPart >= 1) {
            exit = true;
          } else {
            const part = (BigInt(pos.token_amount) * BigInt(Math.round(p.tpPart * 1000))) / 1000n;
            if (part > 0n && orders.length < cap && !pendingByMint.has(mint)) {
              orders.push({ side: 'sell', mint, token_amount: part.toString(), max_slippage_bps: 10_000 });
              h.tookProfit = true;
              h.peakValue = value;
              continue;
            }
          }
        }
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && c.devSold) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          // A sell already in flight: wait for it. A buy in flight: sell what we hold now anyway.
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries: one small buy per qualifying young coin.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entrySignal(c, now, price, rqSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, tookProfit: false, lastValue: 0 });
        c.entries++;
        slotsLeft--;
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
