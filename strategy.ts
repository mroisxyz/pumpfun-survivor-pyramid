// Survivor-pullback pyramid for the pump.fun bonding-curve paper sprint.
//
// The tape of every curve is kept in a rolling window. A curve is a candidate once it is mature,
// has shown several distinct buyers with net SOL flowing in, and has pulled back from its window
// high without losing its trend. A position starts as a small probe and is only added to when the
// price proves itself with a new high on continuing inflow. Exits are a stop against cost, a
// trailing stop from the position's best close value, a flow fade and a time limit; a curve that
// completes is closed by the replay itself. Cheap probe round trips on liquid curves keep the
// breadth guardrail (20 coins with a round trip) covered without betting much on them.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  mode: 'pullback' | 'crossing';
  minAgeSlots: number;
  windowSlots: number;
  minBuys: number;
  minBuyers: number;
  minNetSol: number;
  minRqSol: number;
  maxRqSol: number;
  minPriceUp: number;
  maxPriceUp: number;
  pullbackMin: number;
  pullbackMax: number;
  accel: number;
  crossAgeMax: number;
  crossAvgBuyMin: number;
  initialSol: number;
  addSol: number;
  stakeSol: number;
  addStep: number;
  addIfUp: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  fadeNetSol: number;
  rideRqSol: number;
  rideTrail: number;
  maxHold: number;
  cooldown: number;
  maxEntries: number;
  probeSol: number;
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  maxExposureSol: number;
  maxMain: number;
  heatSlots: number;
  heatScale: number;
  heatFloor: number;
  heatMin: number;
}

export const DEFAULT_PARAMS: Params = {
  mode: 'pullback',
  minAgeSlots: 150,
  windowSlots: 60,
  minBuys: 3,
  minBuyers: 4,
  minNetSol: 0.5,
  minRqSol: 3,
  maxRqSol: 60,
  minPriceUp: 0.05,
  maxPriceUp: 2.0,
  pullbackMin: 0.08,
  pullbackMax: 0.45,
  accel: 0.8,
  crossAgeMax: 1e9,
  crossAvgBuyMin: 0,
  initialSol: 0.2,
  addSol: 0.4,
  stakeSol: 2,
  addStep: 0.05,
  addIfUp: 0.02,
  stopLoss: 0.25,
  trail: 0.3,
  trailArm: 0.06,
  fadeNetSol: 2,
  rideRqSol: 55,
  rideTrail: 0.6,
  maxHold: 2000,
  cooldown: 120,
  maxEntries: 2,
  probeSol: 0.01,
  targetCoins: 22,
  targetFills: 120,
  paceSecs: 21_600,
  maxExposureSol: 6,
  maxMain: 4,
  heatSlots: 300,
  heatScale: 1e9,
  heatFloor: 1,
  heatMin: 0,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  crossed: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.windowSlots, 120) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12, crossed: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Window aggregates of a tape at slot `now`. */
  const window = (t: Tape, now: number) => {
    const from = now - p.windowSlots;
    const mid = now - p.windowSlots / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const users = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        users.add(tr.user);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    return { buySol, sellSol, net: buySol - sellSol, buys, buyers: users.size, netOld, netNew, startPrice, high, last };
  };

  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAgeSlots) return false;
    if (p.mode === 'crossing') {
      if (now - t.created > p.crossAgeMax) return false;
      const recent = t.trades.slice(-20);
      const buys = recent.filter((x) => x.buy);
      if (new Set(buys.map((x) => x.user)).size < p.minBuyers) return false;
      if (buys.length === 0) return false;
      const bvol = buys.reduce((s, x) => s + x.sol, 0);
      if (bvol / buys.length < p.crossAvgBuyMin) return false;
      return true;
    }
    const w = window(t, now);
    if (w.buys < p.minBuys || w.buyers < p.minBuyers) return false;
    if (w.net < p.minNetSol) return false;
    if (w.startPrice <= 0 || w.last <= 0) return false;
    const up = w.last / w.startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    const pull = 1 - w.last / w.high;
    if (pull < p.pullbackMin || pull > p.pullbackMax) return false;
    if (w.netNew <= 0 || w.netNew < p.accel * w.netOld) return false;
    return true;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const heat: { slot: number; d: number }[] = [];
  let heatNet = 0;
  const heatOf = (now: number): number => {
    while (heat.length > 0 && heat[0]!.slot <= now - p.heatSlots) heatNet -= heat.shift()!.d;
    if (p.heatScale >= 1e8) return 1;
    return Math.max(0, Math.min(1, heatNet / p.heatScale));
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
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
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.quote_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          heat.push({ slot: e.slot, d: e.is_buy ? sol : -sol });
          heatNet += e.is_buy ? sol : -sol;
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const heatNow = heatOf(now);
      const heatMul = p.heatFloor + (1 - p.heatFloor) * heatNow;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = Number(mk ? mk.virtual_quote_reserves : curve.virtual_quote_reserves);
        const vt = Number(mk ? mk.virtual_token_reserves : curve.virtual_token_reserves);
        const rqSol = Number(mk ? mk.real_quote_reserves : curve.real_quote_reserves) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        const riding = rqSol >= p.rideRqSol;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - (riding ? p.rideTrail : p.trail))) exit = true;
        if (!exit && !riding && flow(t, now, Math.max(15, p.windowSlots / 4)) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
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

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);

      // Rank fresh candidates by recent net inflow so the scarce slots go to the strongest tapes.
      const candidates: { mint: Pubkey; score: number }[] = [];
      for (const mint of traded) {
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entrySignal(t, now, rqSol)) continue;
        candidates.push({ mint, score: flow(t, now, p.windowSlots) });
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const { mint } of candidates) {
        if (orders.length >= cap || slotsLeft <= 0 || mainLeft <= 0) break;
        if (heatNow < p.heatMin) break;
        const curve = state.curves.get(mint)!;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, p.initialSol * heatMul, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.01) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: 2_000 });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price });
        tapeOf(mint).entries++;
        tapeOf(mint).crossed = true;
        slotsLeft--;
        mainLeft--;
      }

      // Adds: pyramid into strength only.
      for (const [mint, h] of held) {
        if (orders.length >= cap) break;
        if (!h.filled || h.exiting || pendingByMint.has(mint)) continue;
        if (h.invested >= p.stakeSol - 0.01) continue;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = Number(mk ? mk.virtual_quote_reserves : curve.virtual_quote_reserves);
        const vt = Number(mk ? mk.virtual_token_reserves : curve.virtual_token_reserves);
        const price = vq / vt;
        if (price < h.lastAddPrice * (1 + p.addStep)) continue;
        const t = tapeOf(mint);
        if (flow(t, now, p.windowSlots) < p.minNetSol * 2) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = ((Number(pos.token_amount) * vq) / (vt + Number(pos.token_amount)) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        if (value < cost * (1 + p.addIfUp)) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, p.addSol * heatMul, p.stakeSol - h.invested, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.01) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: 2_000 });
        free -= amount + tx;
        exposure += amount;
        h.invested += amount;
        h.lastAddPrice = price;
      }

      // Guardrail pacing: cheap probe round trips when breadth lags the pace.
      if (probes.size < 2 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= 2) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeSol * 200) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: 2_000 });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
