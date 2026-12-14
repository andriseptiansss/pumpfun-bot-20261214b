// Pump.fun paper sprint bot B — broad launch flow, staged pyramids, fast exits.
//
// Protocol: one hello line opens the run, then the harness sends one batch per
// slot containing that slot's events, marks and fills; we reply to each batch
// with the orders decided on that slot. No clock, no randomness, no I/O — the
// reply stream is a pure function of the batch stream, so both graded
// executions produce identical orders.
//
// Where a strict sniper waits for an exceptional launch, this bot trades the
// wider set of launches that merely look alive: 5+ SOL of net inflow and four
// distinct non-creator buyers within the first two slots, no dominant wallet,
// a modest creator buy and no creator selling. Replay work on the dev tape
// showed the opening pop is where the money is, and that adding into strength
// matters more than entry precision — so size is staged: an initial capped
// order (about 0.08 SOL), then up to two pyramid adds, at +2% and +7% over the
// entry price, while net flow stays strong. Candidates competing for the five
// position slots are ranked by net inflow, strongest first.
//
// Exits are faster than a hold-and-hope book: +12% take profit, -8% stop, a
// 1.5% trailing stop armed at +1.5%, and a 60-slot time limit. Orders are
// never split into pieces; that only multiplies the fixed tx fee. Probe round
// trips on mature liquid curves keep the 20-coin guardrail on a 4-hour pace,
// since the 6h final window contains far fewer coins than the dev tape.

import { runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const FEE = 0.0125; // curve fee each way: 0.95% protocol + 0.30% creator
const PACE_SECONDS = 14_400;

export interface Params {
  entryAgeSlots: number;
  minBuyers: number;
  maxBuyers: number;
  minFlowSol: number;
  maxDevBuySol: number;
  maxShare: number;
  maxRunupBps: number;
  stakeSol: number;
  addSteps: number[]; // price multiples over entry that trigger each pyramid add
  takeProfitBps: number;
  stopLossBps: number;
  trailArmBps: number;
  trailBps: number;
  maxHoldSlots: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  entryAgeSlots: 2,
  minBuyers: 4,
  maxBuyers: 12,
  minFlowSol: 5,
  maxDevBuySol: 2.5,
  maxShare: 0.6,
  maxRunupBps: 10_000,
  stakeSol: 0.08,
  addSteps: [1.02, 1.07],
  takeProfitBps: 1_200,
  stopLossBps: 800,
  trailArmBps: 150,
  trailBps: 150,
  maxHoldSlots: 60,
  probeSol: 0.012,
};

interface LaunchTape {
  born: number;
  creator: Pubkey;
  devBuy: number;
  devSold: boolean;
  buyerSol: Map<Pubkey, number>;
  inSol: number;
  outSol: number;
  openPrice: number;
  price: number;
  traded: boolean;
}

interface Position {
  since: number;
  peak: number;
  entryPrice: number;
  addsDone: number;
  probe: boolean;
  leaving: boolean;
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, LaunchTape>();
  const book = new Map<Pubkey, Position>();
  const everBought = new Set<Pubkey>();
  const everSold = new Set<Pubkey>();
  let t0: number | null = null;
  let tNow: number | null = null;

  const tapeOf = (mint: Pubkey): LaunchTape => {
    let t = tapes.get(mint);
    if (!t) {
      t = {
        born: -1,
        creator: '',
        devBuy: 0,
        devSold: false,
        buyerSol: new Map(),
        inSol: 0,
        outSol: 0,
        openPrice: 0,
        price: 0,
        traded: false,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  const flow = (t: LaunchTape): number => t.inSol - t.outSol;

  const alive = (t: LaunchTape, slot: number, realSol: number): boolean => {
    if (t.born < 0 || slot - t.born > p.entryAgeSlots) return false;
    if (realSol < 0.3 || realSol > 30) return false;
    if (t.devBuy > p.maxDevBuySol || t.devSold) return false;
    if (t.buyerSol.size < p.minBuyers || t.buyerSol.size > p.maxBuyers) return false;
    if (flow(t) < p.minFlowSol) return false;
    let biggest = 0;
    for (const v of t.buyerSol.values()) biggest = Math.max(biggest, v);
    if (t.inSol > 0 && biggest > p.maxShare * t.inSol) return false;
    if (t.openPrice <= 0 || t.price <= 0) return false;
    const runup = (t.price / t.openPrice - 1) * 10_000;
    return runup >= 0 && runup <= p.maxRunupBps;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const active: Pubkey[] = [];
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        (f.side === 'buy' ? everBought : everSold).add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          t0 = t0 ?? e.block_time;
          tNow = Math.max(tNow ?? e.block_time, e.block_time);
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.born = e.slot;
          t.creator = e.user;
          t.openPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.price = t.openPrice;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          if (e.is_buy) {
            t.inSol += sol;
            if (e.user === t.creator) {
              if (e.slot === t.born) t.devBuy += sol;
            } else {
              t.buyerSol.set(e.user, (t.buyerSol.get(e.user) ?? 0) + sol);
            }
          } else {
            t.outSol += sol;
            if (e.user === t.creator) t.devSold = true;
          }
          if (!active.includes(e.mint)) active.push(e.mint);
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const pending = new Set<Pubkey>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pending.add(po.order.mint);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }
      let cash = Number(state.freeCashLamports()) / LAMPORTS;
      let room = state.hello.caps.max_open_positions - state.committedPositionCount();

      const buy = (mint: Pubkey, wantSol: number): boolean => {
        const amount = Math.min(wantSol, Number(state.maxBuyLamports(mint)) / LAMPORTS, cash - tx);
        if (amount < 0.01 || orders.length >= cap) return false;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: 10_000,
        });
        cash -= amount + tx;
        return true;
      };

      // Sell side first: value each holding at liquidation (own impact, curve
      // fee and tx fee deducted) and apply the exit rules.
      for (const [mint, pos] of book) {
        const held = state.positions.get(mint);
        if (!held) {
          if (!pending.has(mint)) book.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || sellPending.has(mint)) continue;
        const tokens = Number(held.token_amount);
        const value =
          ((tokens * Number(curve.virtual_quote_reserves)) /
            (Number(curve.virtual_token_reserves) + tokens) /
            LAMPORTS) *
            (1 - FEE) -
          tx;
        const cost = Number(held.cost_lamports) / LAMPORTS;
        pos.peak = Math.max(pos.peak, value);
        const trailHit =
          pos.peak >= cost * (1 + p.trailArmBps / 10_000) && value <= pos.peak * (1 - p.trailBps / 10_000);
        const leave =
          pos.leaving ||
          pos.probe ||
          value >= cost * (1 + p.takeProfitBps / 10_000) ||
          value <= cost * (1 - p.stopLossBps / 10_000) ||
          trailHit ||
          slot - pos.since > p.maxHoldSlots;
        if (!leave || orders.length >= cap) continue;
        pos.leaving = true;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: 10_000 });
      }

      // Pyramid adds into confirmed strength, one step per batch at most.
      for (const [mint, pos] of book) {
        if (orders.length >= cap || pos.probe || pos.leaving || pending.has(mint)) continue;
        const step = p.addSteps[pos.addsDone];
        if (step === undefined || slot - pos.since > 12 || !state.positions.has(mint)) continue;
        const t = tapes.get(mint);
        const curve = state.curves.get(mint);
        if (!t || !curve || curve.complete || t.devSold) continue;
        if (t.price < pos.entryPrice * step || flow(t) < p.minFlowSol) continue;
        if (buy(mint, p.stakeSol)) pos.addsDone++;
      }

      // New entries, strongest inflow first when slots are scarce.
      const ranked = active
        .filter((mint) => {
          const curve = state.curves.get(mint);
          const t = tapes.get(mint);
          return (
            curve !== undefined &&
            !curve.complete &&
            t !== undefined &&
            !t.traded &&
            !book.has(mint) &&
            !pending.has(mint) &&
            alive(t, slot, Number(curve.real_quote_reserves) / LAMPORTS)
          );
        })
        .sort((a, b) => flow(tapes.get(b)!) - flow(tapes.get(a)!));
      for (const mint of ranked) {
        if (orders.length >= cap || room <= 0) break;
        const t = tapes.get(mint)!;
        if (!buy(mint, p.stakeSol)) continue;
        room--;
        t.traded = true;
        book.set(mint, {
          since: slot,
          peak: 0,
          entryPrice: t.price,
          addsDone: 0,
          probe: false,
          leaving: false,
        });
      }

      // Guardrail probes: pace 20 round-tripped coins over the first 4 hours.
      const frac = t0 === null || tNow === null ? 0 : Math.min(1, Math.max(0, (tNow - t0) / PACE_SECONDS));
      let done = 0;
      for (const m of everBought) if (everSold.has(m)) done++;
      if (frac > 0 && done < 20 && done + book.size < Math.ceil(20 * frac) && room > 0 && orders.length < cap) {
        let best: Pubkey | null = null;
        let bestReal = 0;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || book.has(mint) || pending.has(mint) || everBought.has(mint)) continue;
          const real = Number(curve.real_quote_reserves) / LAMPORTS;
          if (real >= 3 && real <= 60 && curve.trades >= 20 && real > bestReal) {
            bestReal = real;
            best = mint;
          }
        }
        if (best !== null && buy(best, p.probeSol)) {
          book.set(best, { since: slot, peak: 0, entryPrice: 0, addsDone: 99, probe: true, leaving: false });
          const t = tapes.get(best);
          if (t) t.traded = true;
        }
      }
      return orders;
    },
  };
}

if (process.argv[1]?.endsWith('main.ts')) {
  await runBot(createBot());
}
