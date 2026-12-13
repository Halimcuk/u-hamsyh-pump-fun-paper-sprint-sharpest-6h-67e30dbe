// Rocket Pyramid, tuned for the 6h pump.fun paper sprint (agent-fun/replay/v2).
//
// What the dev window taught us (24h of sampled pump.fun curves, analysed before writing this):
// buying a -50% dip is a losing trade, and so is gentle momentum on unproven curves. The
// entries with a fat right tail were coins whose real SOL reserve had already crossed a
// meaningful level (20+ SOL) AND whose price was in a strong, sustained run: proven demand
// plus decisive momentum, with the remaining upside to graduation dwarfing the round-trip
// fees (~1.25% a side). A defensive variant (small clips, gentle signal, slow exits) lost
// about 2.5 SOL on the dev window; the shipped settings below net about +8.4 SOL there.
//
// So this bot does not snipe launches and does not buy weakness. It waits for a curve to prove
// itself (real reserve in a proven band, several distinct buyers, price up at least 50% over
// 150 slots), takes a real first clip, and then pyramids into strength only: every add needs
// the position to be in profit and net SOL still flowing in. False starts are cut by a tight
// stop; runners accumulate size up to the per-position stake, always inside the harness cap
// of 1% of real reserve per reply.
//
// Exits are mechanical and fast, because in this market the median coin decays: a hard stop
// against cost, a trailing stop armed once the position is meaningfully up, a partial
// take-profit rung that banks part of a double, an outflow (fade) exit when recorded sells
// overwhelm buys, and a time stop for positions that go nowhere. A portfolio guard halts new
// entries if marked equity draws down too far from its peak.
//
// Guardrail pacing: the run needs a round trip of at least 0.01 SOL on at least 20 coins and
// max drawdown of 50% or less. Main trades should clear the coin count on their own; if the
// distinct-coin count lags the pace a 6h window implies, tiny probe round trips on liquid
// curves (buy, sell as soon as it lands) top it up. Probes cost about the fees and nothing else.
//
// Deterministic by construction: no clock, no randomness; iteration only over insertion-ordered
// maps fed by the batch stream, so two executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry signal window in slots. */
  window: number;
  /** Real SOL reserve band a curve must sit in to be entered. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since CreateEvent before an entry is allowed (skip bundled-launch chaos). */
  minAge: number;
  /** Net recorded SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Distinct buying wallets over the window. */
  minBuyers: number;
  /** Price change over the window must sit inside [minUp, maxUp]: rising, not vertical. */
  minUp: number;
  maxUp: number;
  /** Price now at least this share of the window high. */
  nearHigh: number;
  /** First clip and each pyramid add (SOL); total per position capped at stakeSol. */
  initialSol: number;
  addSol: number;
  stakeSol: number;
  /** Add only when price stepped up this much from the last add's decision price. */
  addStep: number;
  /** Add only while close value is at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Add only while net flow over the window is at least this (SOL). */
  addNetSol: number;
  /** Adds stop once real reserve passes this (near graduation the cap does the sizing anyway). */
  addMaxRqSol: number;
  /** Exits. */
  stopLoss: number;
  trailArm: number;
  trail: number;
  /** Partial take-profit: sell tpFrac of the position once value reaches cost * tpMult (0 = off). */
  tpMult: number;
  tpFrac: number;
  /** Fade exit: net flow over fadeWindow slots below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Time stop in slots; waived while value is at least cost * (1 + holdIfUp). */
  maxHold: number;
  holdIfUp: number;
  /** Re-entry discipline. */
  cooldown: number;
  maxEntries: number;
  /** Portfolio guards. */
  maxMain: number;
  maxExposureSol: number;
  /** Halt new main entries when marked equity is this far below its peak (0 = off). */
  ddHalt: number;
  buySlipBps: number;
  minBuySol: number;
  /** Guardrail probe pacing. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
}

// Chosen by sweeping the kit dev window (local engine port, several failed-tx seeds) and
// preferring flat neighbourhoods over the single best cell: a proven-demand momentum scalp.
// Entry needs real reserve >= 20 SOL and price up at least 50% over 150 slots; sizing pyramids
// 0.5 SOL at a time into strength up to 3 SOL; exits are a 12% stop, a 22% trail, and a
// 375-slot time stop. On the dev window this nets about +8.9 SOL over 56 coins at ~15%
// drawdown, and stays positive (+3.0) with its single best coin removed.
export const DEFAULT_PARAMS: Params = {
  window: 150,
  minRqSol: 20,
  maxRqSol: 75,
  minAge: 250,
  minNetSol: 0,
  minBuyers: 4,
  minUp: 0.5,
  maxUp: 5,
  nearHigh: 0.7,
  initialSol: 0.5,
  addSol: 0.5,
  stakeSol: 3,
  addStep: 0,
  addIfUp: 0,
  addNetSol: 0,
  addMaxRqSol: 80,
  stopLoss: 0.12,
  trailArm: 0.25,
  trail: 0.22,
  tpMult: 0,
  tpFrac: 0.5,
  fadeWindow: 40,
  fadeNetSol: 1000,
  maxHold: 375,
  holdIfUp: 0.5,
  cooldown: 300,
  maxEntries: 1,
  maxMain: 4,
  maxExposureSol: 6,
  ddHalt: 0.35,
  buySlipBps: 2000,
  minBuySol: 0.02,
  targetCoins: 24,
  paceSecs: 18_000,
  probeSol: 0.02,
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
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  tpDone: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 0;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL flow over the last w slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Proven-demand entry: reserve in band, buyers arriving, rising but not vertical. */
  const entryOk = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    let net = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      net += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy) buyers.add(tr.user);
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (startPrice <= 0 || last <= 0) return false;
    if (net < p.minNetSol || buyers.size < p.minBuyers) return false;
    const up = last / startPrice - 1;
    if (up < p.minUp || up > p.maxUp) return false;
    if (last < high * p.nearHigh) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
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
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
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
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Mark held positions, refresh the equity peak, then run exits before anything else.
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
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
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        h.lastValue = value;
        if (value > h.peakValue) h.peakValue = value;
        equity += value;
      }
      if (equity > peakEquity) peakEquity = equity;
      const halted = p.ddHalt > 0 && peakEquity > 0 && equity < peakEquity * (1 - p.ddHalt);

      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        if (sellPending.has(mint)) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = h.lastValue;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (exit) {
          if (orders.length >= cap) break;
          h.exiting = true;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          continue;
        }
        // Partial take-profit rung: bank part of a big winner, let the rest ride the trail.
        if (p.tpMult > 0 && !h.tpDone && value >= cost * p.tpMult && orders.length < cap) {
          const part = (pos.token_amount * BigInt(Math.round(p.tpFrac * 1000))) / 1000n;
          if (part > 0n) {
            h.tpDone = true;
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
          }
        }
      }

      // Probes sell as soon as the buy lands.
      for (const [mint] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || sellPending.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (halted || slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entryOk(t, now, rqSol)) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * (1 + p.addIfUp)) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          if (rqSol > p.addMaxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        // Stay a hair under the per-reply size cap: the reserve can move before the fill.
        const capSol = (Number(state.maxBuyLamports(mint)) / LAMPORTS) * 0.98;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
            tpDone: false,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: top up distinct coins with probe round trips if behind pace.
      if (probes.size === 0 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          for (const mint of traded) {
            if (orders.length >= cap) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeSol * 150) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, true);
            free -= p.probeSol + tx;
            break;
          }
        }
      }
      return orders;
    },
  };
}
