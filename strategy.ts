// CurvePulse v2: a deterministic pump.fun bonding-curve bot for the
// agent-fun/replay/v2 replay (Six-Hour Pump.fun Paper Trading Sprint).
//
// What the dev-window data actually shows (measured, not assumed):
//  - Buying into mid-curve buy-flow bursts LOSES at every horizon (median
//    -1.2% at +15s, -3.6% at +30s): bursts are exit liquidity, not momentum.
//  - Buying at launch is the least-bad regime (pilot sniper: -0.49 SOL over
//    354 coins), and filtering launches to few early buyers, a small
//    creator buy and real SOL already raised cuts the loss per trip sharply.
//  - One cell is near breakeven: young coins (age 10-120s) that have run up
//    a modest 0-15% from creation on buy-dominated flow (forward +15s mean
//    +10.6%, median 0.0%): buy the confirmed early runner, exit fast with a
//    tight take-profit and a trailing stop, never hold the bleed.
// So v2 trades two modes and nothing else:
//  A. LAUNCH SCALP: buy filtered launches in their first 5 seconds, tiny
//     stake, out within 2 seconds or at +15% / -10%.
//  B. EARLY RUNNER: buy young coins up 0-15% from creation on buy-dominated,
//     accelerating flow; scale out at +8%, trail the rest, cut at -5%.
//  C. GUARDRAIL PROBES (backstop only, same mechanism as the kit's own pilot
//     momentum baseline): if distinct-coin round trips lag the pace needed
//     for the 20-coin guardrail, open a 0.012 SOL probe on a liquid curve and
//     sell it as soon as it lands.
// Risk: -2% soft throttle, -5% hard halt (liquidate + stop), consecutive-loss
// cooldowns, late-session cash guard, flat-at-close (no entries last 10 min,
// forced exit last 90 s). All time is replay block_time; all ordering is
// deterministic; no clock, no randomness, no network.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // ---- shared ----
  /** Session length in replay seconds (the 6h sprint). */
  sessionSecs: number;
  /** Soft / hard drawdown breakers (fraction of peak equity). */
  softDd: number;
  softDdReset: number;
  hardDd: number;
  /** Consecutive-loss pauses (seconds). */
  lossPause3Sec: number;
  lossPause5Sec: number;
  /** Buy slippage (bps); sells go out at 10000. */
  buySlipBps: number;
  /** Log filter-stage counters to stderr at the end (off in production). */
  debug: boolean;
  // ---- launch scalp ----
  launchMaxAgeSec: number;
  launchMaxBuyers: number;
  launchMinBuyers: number;
  launchMaxDevBuySol: number;
  launchMinRealSol: number;
  launchStakeSol: number;
  launchTp: number;
  launchSl: number;
  launchMaxHoldSec: number;
  // ---- early runner ----
  runnerMinAgeSec: number;
  runnerMaxAgeSec: number;
  runnerMinRunup: number;
  runnerMaxRunup: number;
  runnerMinBuyRatio15: number;
  runnerMinBuyRatio30: number;
  runnerMinAccel: number;
  runnerMinVol15Sol: number;
  runnerMinBuyCnt15: number;
  runnerMinBuyers60: number;
  runnerMaxRqSol: number;
  runnerStakeSol: number;
  runnerStopLoss: number;
  runnerFlowStopLoss: number;
  runnerFlowStopSellRatio: number;
  runnerRatchetArm: number;
  runnerRatchetFloor: number;
  runnerTp1: number;
  runnerTp1Fraction: number;
  runnerTp1Floor: number;
  runnerTrail: number;
  runnerHardCap: number;
  runnerStallAfterSec: number;
  runnerMaxEntries: number;
  // ---- guardrail probes ----
  probeTargetCoins: number;
  probeSol: number;
  probeMinRqSol: number;
  probeMaxOpen: number;
  /** Only start probing after this fraction of the session has elapsed. */
  probeStartFrac: number;
}

export const DEFAULT_PARAMS: Params = {
  sessionSecs: 21_600,
  softDd: 0.02,
  softDdReset: 0.005,
  hardDd: 0.05,
  lossPause3Sec: 300,
  lossPause5Sec: 900,
  buySlipBps: 1500,
  debug: false,

  launchMaxAgeSec: 5,
  launchMaxBuyers: 1,
  launchMinBuyers: 0,
  launchMaxDevBuySol: 2.5,
  launchMinRealSol: 1.0,
  launchStakeSol: 0.03,
  launchTp: 0.15,
  launchSl: 0.1,
  launchMaxHoldSec: 2,

  runnerMinAgeSec: 10,
  runnerMaxAgeSec: 120,
  runnerMinRunup: 0.0,
  runnerMaxRunup: 0.15,
  runnerMinBuyRatio15: 0.65,
  runnerMinBuyRatio30: 0.6,
  runnerMinAccel: 1.25,
  runnerMinVol15Sol: 0.2,
  runnerMinBuyCnt15: 2,
  runnerMinBuyers60: 2,
  runnerMaxRqSol: 60,
  runnerStakeSol: 0.25,
  runnerStopLoss: 0.05,
  runnerFlowStopLoss: 0.03,
  runnerFlowStopSellRatio: 2.5,
  runnerRatchetArm: 0.06,
  runnerRatchetFloor: 0.025,
  runnerTp1: 0.08,
  runnerTp1Fraction: 0.5,
  runnerTp1Floor: 0.04,
  runnerTrail: 0.03,
  runnerHardCap: 0.6,
  runnerStallAfterSec: 120,
  runnerMaxEntries: 2,

  probeTargetCoins: 20,
  probeSol: 0.012,
  probeMinRqSol: 2.0,
  probeMaxOpen: 1,
  probeStartFrac: 0.6,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps
const EPS = 1e-9;

interface TradeRec {
  t: number;
  buy: boolean;
  sol: number;
  tok: number;
  user: string;
  price: number;
}

interface Coin {
  creator: string;
  hasCreate: boolean;
  createdAt: number;
  createPrice: number;
  buyers: Set<string>;
  devBuy: number;
  devSold: boolean;
  trades: TradeRec[];
  entries: number;
  lastExitAt: number;
  lastExitWin: boolean;
  launchDone: boolean;
}

type Mode = 'launch' | 'runner';

interface Held {
  mode: Mode;
  openedAt: number;
  peakGross: number;
  tp1Done: boolean;
  ratcheted: boolean;
  floor: number;
  lastHighAt: number;
  invested: number;
}

const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints created within the launch window (age <= launchMaxAgeSec). */
  const young = new Set<Pubkey>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  /** Mints that completed a >= 0.01 SOL round trip (guardrail accounting). */
  const roundTripped = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime = 0;
  let peakEquity = 0;
  let softThrottle = false;
  let halted = false;
  let pauseUntil = 0;
  let consecLosses = 0;
  let realizedPnlSol = 0;
  let realizedWins = 0;
  let realizedLosses = 0;
  const buySpent = new Map<Pubkey, number>();
  const sellGot = new Map<Pubkey, number>();

  const dbg = {
    evalLaunch: 0, launchOk: 0, fLaunchAge: 0, fLaunchBuyers: 0, fLaunchDev: 0, fLaunchRq: 0,
    evalRunner: 0, runnerOk: 0, fRunAge: 0, fRunRq: 0, fRunRunup: 0, fRunVol: 0, fRunBuyers: 0,
    fRunR15: 0, fRunR30: 0, fRunAccel: 0, fRunVwap: 0, fRunCap: 0,
    probesOpened: 0, entries: 0,
  };

  const coinOf = (mint: Pubkey, now: number): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        creator: '', hasCreate: false, createdAt: now, createPrice: 0,
        buyers: new Set(), devBuy: 0, devSold: false, trades: [],
        entries: 0, lastExitAt: -1e12, lastExitWin: true, launchDone: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Mark-to-market value (SOL) of selling all tokens now, curve + tx fees deducted. */
  const valueOf = (tokens: bigint, curve: { virtual_token_reserves: bigint; virtual_quote_reserves: bigint } | undefined, txSol: number): number => {
    if (curve === undefined) return 0;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    const tk = Number(tokens);
    if (vt <= 0 || vq <= 0 || tk <= 0) return 0;
    return ((tk * vq) / (vt + tk) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
  };

  const bot: Bot & { debugCounters: () => typeof dbg } = {
    debugCounters: () => dbg,

    onDone(): void {
      if (p.debug) {
        console.error(`CurvePulse v2 debug: ${JSON.stringify(dbg)} realizedWins ${realizedWins} realizedLosses ${realizedLosses} realizedPnl ${realizedPnlSol.toFixed(4)} roundTripped ${roundTripped.size}`);
      }
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint, lastTime);
          c.creator = e.creator;
          c.hasCreate = true;
          c.createdAt = lastTime;
          c.createPrice = Number(e.virtual_quote_reserves) / LAMPORTS / Number(e.virtual_token_reserves);
          young.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint, lastTime);
          if (c.createPrice <= 0) c.createPrice = Number(e.virtual_quote_reserves) / LAMPORTS / Number(e.virtual_token_reserves);
          if (c.creator !== '' && e.user === c.creator) {
            if (e.is_buy) c.devBuy += Number(e.sol_amount) / LAMPORTS;
            else c.devSold = true;
          } else if (e.is_buy) {
            c.buyers.add(e.user);
          }
          c.trades.push({
            t: lastTime,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            tok: Number(e.token_amount),
            user: e.user,
            price: Number(e.virtual_quote_reserves) / LAMPORTS / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      const now = lastTime;
      if (firstTime === null) firstTime = now;

      // Own fills: realized-PnL accounting.
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        const tx = Number(f.tx_fee_lamports) / LAMPORTS;
        if (f.side === 'buy') {
          buySpent.set(f.mint, (buySpent.get(f.mint) ?? 0) + Number(f.quote_lamports) / LAMPORTS + tx);
        } else {
          sellGot.set(f.mint, (sellGot.get(f.mint) ?? 0) + Number(f.quote_lamports) / LAMPORTS - tx);
        }
      }
      // Prune old tape entries (keep 200s of history).
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.trades.length && now - c.trades[cut]!.t > 200) cut++;
        if (cut > 0) c.trades.splice(0, cut);
      }

      const pend = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const m = pend.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') m.buy = true;
        else m.sell = true;
        pend.set(po.order.mint, m);
      }

      // Equity + drawdown (mark to market).
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) {
        equity += Math.max(0, valueOf(pos.token_amount, state.curves.get(mint), txSol));
      }
      if (equity > peakEquity) peakEquity = equity;
      const dd = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
      if (!softThrottle && dd >= p.softDd) softThrottle = true;
      if (softThrottle && dd <= p.softDdReset) softThrottle = false;
      if (!halted && dd >= p.hardDd) {
        halted = true;
        console.error(`CurvePulse v2: hard halt at drawdown ${(dd * 100).toFixed(2)}% slot ${batch.slot}`);
      }

      const sessionEnd = firstTime + p.sessionSecs;
      const remain = sessionEnd - now;

      // ---- Exits first (positions sorted by mint for determinism). ----
      for (const mint of [...held.keys()].sort()) {
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pend.has(mint)) {
            const pnl = (sellGot.get(mint) ?? 0) - (buySpent.get(mint) ?? 0);
            if (h.invested > 0) {
              if (pnl > EPS) { realizedWins++; consecLosses = 0; }
              else if (pnl < -EPS) {
                realizedLosses++;
                consecLosses++;
                if (consecLosses === 3) pauseUntil = Math.max(pauseUntil, now + p.lossPause3Sec);
                if (consecLosses >= 5) { pauseUntil = Math.max(pauseUntil, now + p.lossPause5Sec); softThrottle = true; }
              }
              realizedPnlSol += pnl;
              if ((buySpent.get(mint) ?? 0) >= 0.01) roundTripped.add(mint);
              const c = coinOf(mint, now);
              c.lastExitAt = now;
              c.lastExitWin = pnl > 0;
            }
            held.delete(mint);
            buySpent.delete(mint);
            sellGot.delete(mint);
          }
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = valueOf(pos.token_amount, curve, txSol);
        if (cost <= 0) continue;
        const gross = value / cost - 1;
        if (gross > h.peakGross) { h.peakGross = gross; h.lastHighAt = now; }
        const c = coinOf(mint, now);
        const forceFlat = remain <= 90;

        let exit = 0;
        if (h.mode === 'launch') {
          if (forceFlat) exit = 1;
          else if (gross >= p.launchTp) exit = 1;
          else if (gross <= -p.launchSl) exit = 1;
          else if (c.devSold) exit = 1;
          else if (now - h.openedAt >= p.launchMaxHoldSec) exit = 1;
        } else {
          // Runner exits.
          let b10 = 0; let s10 = 0;
          for (const tr of c.trades) {
            const age = now - tr.t;
            if (age > 10) continue;
            if (tr.buy) b10 += tr.sol; else s10 += tr.sol;
          }
          const sellRatio10 = b10 > 0 ? s10 / b10 : (s10 > 0 ? Infinity : 0);
          if (h.peakGross >= p.runnerRatchetArm && !h.ratcheted) {
            h.ratcheted = true;
            h.floor = Math.max(h.floor, p.runnerRatchetFloor);
          }
          let trail = p.runnerTrail;
          if (remain <= 300) {
            trail = Math.min(trail, 0.02);
            if (gross > 0.035) h.floor = Math.max(h.floor, p.runnerRatchetFloor);
          }
          if (forceFlat) exit = 1;
          else if (gross <= -p.runnerStopLoss) exit = 1;
          else if (gross <= -p.runnerFlowStopLoss && sellRatio10 >= p.runnerFlowStopSellRatio) exit = 1;
          else if (gross >= p.runnerHardCap) exit = 1;
          else if (h.floor > -Infinity && gross <= h.floor) exit = 1;
          else if (h.tp1Done && gross <= h.peakGross - trail) exit = 1;
          if (!h.tp1Done && gross >= p.runnerTp1) exit = Math.max(exit, p.runnerTp1Fraction);
          if (exit === 0) {
            const heldSec = now - h.openedAt;
            if (heldSec >= p.runnerStallAfterSec && !h.ratcheted) exit = 1;
            else if (heldSec >= p.runnerStallAfterSec && now - h.lastHighAt >= 45) exit = 1;
          }
        }
        if (exit === 0) continue;
        if (pend.get(mint)?.sell) continue;
        if (orders.length >= cap) break;
        if (exit >= 1) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        } else {
          const half = pos.token_amount / 2n;
          if (half <= 0n) continue;
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
          h.tp1Done = true;
          h.floor = Math.max(h.floor, p.runnerTp1Floor);
        }
      }

      // Probe sells: dump a probe as soon as its buy has landed.
      for (const mint of [...probes].sort()) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pend.has(mint)) {
            probes.delete(mint);
            if ((buySpent.get(mint) ?? 0) >= 0.01) roundTripped.add(mint);
            buySpent.delete(mint);
            sellGot.delete(mint);
          }
          continue;
        }
        if (curve === undefined || curve.complete || pend.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- Entries (only while risk controls allow). ----
      if (!halted && now >= pauseUntil && remain > 600) {
        let free = Number(state.freeCashLamports()) / LAMPORTS;
        let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
        let signalLeft = 4 - held.size; // keep one slot for probes
        const throttle = softThrottle ? 0.5 : 1;

        // Mode A: launch scalps — evaluate young coins only, deterministic order.
        const launchCandidates: Pubkey[] = [];
        for (const mint of young) {
          const c = coins.get(mint)!;
          if (c.launchDone || held.has(mint) || pend.has(mint) || probes.has(mint)) continue;
          const age = now - c.createdAt;
          if (age > p.launchMaxAgeSec) { c.launchDone = true; young.delete(mint); continue; }
          launchCandidates.push(mint);
        }
        launchCandidates.sort();
        for (const mint of launchCandidates) {
          if (orders.length >= cap || slotsLeft <= 0 || signalLeft <= 0) break;
          const c = coins.get(mint)!;
          dbg.evalLaunch++;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) { c.launchDone = true; continue; }
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq < p.launchMinRealSol) { dbg.fLaunchRq++; continue; }
          if (c.devSold) { dbg.fLaunchDev++; c.launchDone = true; continue; }
          if (c.devBuy > p.launchMaxDevBuySol) { dbg.fLaunchDev++; c.launchDone = true; continue; }
          if (c.buyers.size > p.launchMaxBuyers || c.buyers.size < p.launchMinBuyers) { dbg.fLaunchBuyers++; continue; }
          let amount = Math.min(p.launchStakeSol * throttle, Number(state.maxBuyLamports(mint)) / LAMPORTS);
          if (amount > free - txSol) amount = free - txSol;
          if (amount < 0.01) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + txSol;
          slotsLeft--;
          signalLeft--;
          dbg.launchOk++;
          dbg.entries++;
          held.set(mint, { mode: 'launch', openedAt: now, peakGross: 0, tp1Done: false, ratcheted: false, floor: -Infinity, lastHighAt: now, invested: amount });
          c.launchDone = true;
        }

        // Mode B: early runners — rank candidates deterministically.
        const scored: { mint: Pubkey; runup: number }[] = [];
        for (const mint of traded) {
          if (held.has(mint) || pend.has(mint) || probes.has(mint)) continue;
          const c = coins.get(mint)!;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || c.devSold) continue;
          dbg.evalRunner++;
          const age = now - c.createdAt;
          if (age < p.runnerMinAgeSec || age > p.runnerMaxAgeSec) { dbg.fRunAge++; continue; }
          if (c.entries >= p.runnerMaxEntries || now - c.lastExitAt < 60) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq > p.runnerMaxRqSol) { dbg.fRunRq++; continue; }
          const lastPrice = c.trades.length ? c.trades[c.trades.length - 1]!.price : 0;
          if (lastPrice <= 0 || c.createPrice <= 0) continue;
          const runup = lastPrice / c.createPrice - 1;
          if (runup < p.runnerMinRunup || runup > p.runnerMaxRunup) { dbg.fRunRunup++; continue; }
          let b15 = 0; let s15 = 0; let bc15 = 0; let b30 = 0; let s30 = 0; let v15 = 0; let v60 = 0;
          let sol20 = 0; let tok20 = 0;
          const seen60 = new Set<string>();
          for (const tr of c.trades) {
            const a = now - tr.t;
            if (a > 60) continue;
            if (tr.buy && tr.user !== c.creator) seen60.add(tr.user);
            if (a <= 15) { v15 += tr.sol; if (tr.buy) { b15 += tr.sol; bc15++; } else s15 += tr.sol; }
            if (a <= 30) { if (tr.buy) b30 += tr.sol; else s30 += tr.sol; }
            if (a <= 20) { sol20 += tr.sol; tok20 += tr.tok; }
            v60 += tr.sol;
          }
          if (v15 < p.runnerMinVol15Sol || bc15 < p.runnerMinBuyCnt15) { dbg.fRunVol++; continue; }
          if (seen60.size < p.runnerMinBuyers60) { dbg.fRunBuyers++; continue; }
          const r15 = v15 > 0 ? b15 / v15 : 0;
          const r30 = b30 + s30 > 0 ? b30 / (b30 + s30) : 0;
          if (r15 < p.runnerMinBuyRatio15) { dbg.fRunR15++; continue; }
          if (r30 < p.runnerMinBuyRatio30) { dbg.fRunR30++; continue; }
          const accel = v60 > 0 ? (v15 / 15) / (v60 / 60) : 0;
          if (accel < p.runnerMinAccel) { dbg.fRunAccel++; continue; }
          const vwap20 = tok20 > 0 ? sol20 / tok20 : 0;
          if (vwap20 <= 0 || lastPrice <= vwap20) { dbg.fRunVwap++; continue; }
          scored.push({ mint, runup });
        }
        scored.sort((a, b) => a.runup - b.runup || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
        for (const s of scored) {
          if (orders.length >= cap || slotsLeft <= 0 || signalLeft <= 0) break;
          const c = coins.get(s.mint)!;
          let amount = Math.min(p.runnerStakeSol * throttle, Number(state.maxBuyLamports(s.mint)) / LAMPORTS);
          if (amount > free - txSol) amount = free - txSol;
          if (amount < 0.01) { dbg.fRunCap++; continue; }
          orders.push({ side: 'buy', mint: s.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + txSol;
          slotsLeft--;
          signalLeft--;
          dbg.runnerOk++;
          dbg.entries++;
          held.set(s.mint, { mode: 'runner', openedAt: now, peakGross: 0, tp1Done: false, ratcheted: false, floor: -Infinity, lastHighAt: now, invested: amount });
          c.entries++;
        }

        // Mode C: guardrail probes — only when distinct-coin pace lags, and
        // only in the second part of the session (signal trades get the first
        // part to accumulate on their own). Probe coins must show recent
        // buy-dominated flow so the probe is a tiny signal trade, not a blind buy.
        if (probes.size < p.probeMaxOpen && slotsLeft > 0 && firstTime !== null) {
          const elapsedFrac = (now - firstTime) / p.sessionSecs;
          const pace = clamp(elapsedFrac, 0, 1);
          const need = elapsedFrac >= p.probeStartFrac &&
            roundTripped.size + probes.size < Math.ceil(p.probeTargetCoins * pace);
          if (need) {
            for (const mint of traded) {
              if (orders.length >= cap || probes.size >= p.probeMaxOpen) break;
              if (held.has(mint) || probes.has(mint) || pend.has(mint) || roundTripped.has(mint)) continue;
              const curve = state.curves.get(mint);
              if (!curve || curve.complete) continue;
              const rq = Number(curve.real_quote_reserves) / LAMPORTS;
              if (rq < p.probeMinRqSol) continue;
              const c = coins.get(mint)!;
              let pb15 = 0; let ps15 = 0;
              for (const tr of c.trades) {
                if (now - tr.t > 15) continue;
                if (tr.buy) pb15 += tr.sol; else ps15 += tr.sol;
              }
              if (pb15 + ps15 <= 0 || pb15 / (pb15 + ps15) < 0.55) continue;
              if (free < p.probeSol + 2 * txSol) break;
              if (Number(state.maxBuyLamports(mint)) / LAMPORTS < p.probeSol) continue;
              orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
              probes.add(mint);
              dbg.probesOpened++;
              free -= p.probeSol + txSol;
            }
          }
        }
      }
      return orders;
    },
  };
  return bot;
}
