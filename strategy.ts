// Pump.fun 6H Paper Sprint (Dec 14) — selective momentum trend rider.
//
// Lesson carried into this bot: on pump.fun replay the winners ride a trend,
// while scalpers bleed out on the ~1.25% round-trip fee plus tx fees. So this
// strategy trades rarely and deliberately:
//
//   * ENTER small only on a coin already moving hard with real buy pressure
//     (price up strongly over ~1-6 minutes, buys dominate volume, many
//     distinct buyers, price pressing its window high, enough real SOL
//     reserve that the 1%-of-reserve order cap still allows a real stake).
//   * ADD once, only after the position is already up ~15% and still
//     rising — winners get bigger, losers never get averaged down.
//   * EXIT fast when wrong (stop-loss), trail winners, take profit in
//     stages, and time-stop anything that goes sideways. A coin that
//     stops trending has no business holding a slot.
//   * GUARDRAIL insurance: the minimum bar needs a >=0.01 SOL round trip
//     on >=20 coins. Main trades count toward it; if the pace lags, tiny
//     0.015 SOL probes on liquid, actively-traded coins fill the gap and
//     are sold again within a few minutes. Probe cost is capped and small
//     next to the 10 SOL bankroll, and probes never block a main entry.
//   * RISK: at most 3 main positions (+1 probe slot), stakes sized so a
//     full stop-out of everything stays far inside the 50% drawdown bar,
//     and new entries shrink/stop if equity drawdown deepens.
//
// Deterministic: no clock, no randomness, no environment reads. Every
// decision is a pure function of the batches the harness delivered, and
// candidates are sorted by score then mint so ties break identically on
// both grading executions.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

export interface RiderParams {
  /** Stake for a normal main entry, in SOL. */
  baseStakeSol: number;
  /** Stake for a top-scoring main entry, in SOL. */
  strongStakeSol: number;
  /** One add-on stake for a confirmed winner, in SOL. */
  addStakeSol: number;
  /** Tiny guardrail probe stake, in SOL (must stay >= 0.01). */
  probeStakeSol: number;
  /** Hard stop: exit when mark value falls this fraction below cost. */
  stopLoss: number;
  /** Add-on trigger: position up at least this fraction. */
  addTrigger: number;
  /** First staged take-profit trigger (fraction up). */
  takeProfit1: number;
  /** Second staged take-profit trigger (fraction up). */
  takeProfit2: number;
  /** Slots (~0.4s each) before a flat position is time-stopped. */
  flatTimeStopSlots: number;
  /** Slots before any non-runner position is closed regardless. */
  maxHoldSlots: number;
  /** Slots a probe is held before it is sold back. */
  probeHoldSlots: number;
  /** Distinct-coin round trips to aim for (bar is 20; aim above it). */
  roundTripTarget: number;
}

export const DEFAULT_PARAMS: RiderParams = {
  baseStakeSol: 0.1,
  strongStakeSol: 0.15,
  addStakeSol: 0.09,
  probeStakeSol: 0.015,
  stopLoss: 0.06,
  addTrigger: 0.15,
  takeProfit1: 0.18,
  takeProfit2: 0.55,
  flatTimeStopSlots: 1800,
  maxHoldSlots: 4500,
  probeHoldSlots: 170,
  roundTripTarget: 23,
};

/** Returns a list of parameter problems; empty means the params are sane. */
export function validateParams(p: RiderParams): string[] {
  const problems: string[] = [];
  const positive: Array<[string, number]> = [
    ["baseStakeSol", p.baseStakeSol],
    ["strongStakeSol", p.strongStakeSol],
    ["addStakeSol", p.addStakeSol],
    ["probeStakeSol", p.probeStakeSol],
  ];
  for (const [name, value] of positive) {
    if (!Number.isFinite(value) || value <= 0 || value > 2) {
      problems.push(`${name} must be in (0, 2] SOL, got ${value}`);
    }
  }
  if (p.probeStakeSol < 0.01) {
    problems.push(`probeStakeSol ${p.probeStakeSol} is below the 0.01 SOL round-trip bar`);
  }
  if (p.strongStakeSol < p.baseStakeSol) {
    problems.push("strongStakeSol must be at least baseStakeSol");
  }
  if (!(p.stopLoss > 0.03 && p.stopLoss < 0.4)) {
    problems.push(`stopLoss must be in (0.03, 0.4), got ${p.stopLoss}`);
  }
  if (!(p.addTrigger > 0 && p.addTrigger < p.takeProfit1)) {
    problems.push("addTrigger must be positive and below takeProfit1");
  }
  if (!(p.takeProfit1 > 0 && p.takeProfit1 < p.takeProfit2)) {
    problems.push("takeProfit1 must be positive and below takeProfit2");
  }
  if (!(p.flatTimeStopSlots >= 600 && p.flatTimeStopSlots < p.maxHoldSlots)) {
    problems.push("flatTimeStopSlots must be >= 600 and below maxHoldSlots");
  }
  if (!(p.probeHoldSlots >= 40 && p.probeHoldSlots <= 1200)) {
    problems.push(`probeHoldSlots must be in [40, 1200], got ${p.probeHoldSlots}`);
  }
  if (!(p.roundTripTarget >= 20 && p.roundTripTarget <= 60)) {
    problems.push(`roundTripTarget must be in [20, 60], got ${p.roundTripTarget}`);
  }
  return problems;
}

// ------------------------------------------------------------------ tracking

interface TradeTick {
  slot: number;
  price: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface CoinTrack {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  price: number;
  realReserveSol: number;
  ticks: TradeTick[];
}

interface PositionTrack {
  mint: string;
  entrySlot: number;
  peakPrice: number;
  peakPnl: number;
  adds: number;
  tpStage: number;
  isProbe: boolean;
}

interface WindowStats {
  spanSlots: number;
  ret: number;
  buySol: number;
  sellSol: number;
  buyShare: number;
  trades: number;
  buyers: number;
  high: number;
}

const SOL = Number(LAMPORTS_PER_SOL);
const MIN_ROUND_TRIP_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL
const HISTORY_SLOTS = 1400;
const COOLDOWN_SLOTS = 1500;

function solToLamports(sol: number): bigint {
  return BigInt(Math.round(sol * SOL));
}

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  // Price in SOL per token unit; only ratios of prices are ever used.
  return Number(virtualQuote) / Number(virtualToken);
}

export function createStrategy(params: RiderParams = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, CoinTrack>();
  const positions = new Map<string, PositionTrack>();
  const cooldownUntil = new Map<string, number>();
  const stopOuts = new Map<string, number>();
  const buyFilled = new Map<string, bigint>();
  const sellFilled = new Set<string>();
  const roundTripped = new Set<string>();
  let firstSlot: number | null = null;
  let peakEquitySol = 0;
  let lastPruneSlot = -Infinity;
  let mainEntriesOpened = 0;

  function trackCoin(mint: string, slot: number): CoinTrack {
    let coin = coins.get(mint);
    if (coin === undefined) {
      coin = {
        mint,
        createdSlot: null,
        firstSeenSlot: slot,
        lastTradeSlot: slot,
        price: 0,
        realReserveSol: 0,
        ticks: [],
      };
      coins.set(mint, coin);
    }
    return coin;
  }

  function ingest(batch: Batch): Set<string> {
    const touched = new Set<string>();
    for (const fill of batch.fills) {
      if (fill.status !== "filled") continue;
      if (fill.side === "buy") {
        const spent = BigInt(fill.quote_lamports);
        buyFilled.set(fill.mint, (buyFilled.get(fill.mint) ?? 0n) + spent);
        const held = positions.get(fill.mint);
        if (held === undefined) {
          positions.set(fill.mint, {
            mint: fill.mint,
            entrySlot: batch.slot,
            peakPrice: coins.get(fill.mint)?.price ?? 0,
            peakPnl: 0,
            adds: 0,
            tpStage: 0,
            isProbe: spent < solToLamports(0.08),
          });
        }
      } else {
        sellFilled.add(fill.mint);
      }
      if (
        (buyFilled.get(fill.mint) ?? 0n) >= MIN_ROUND_TRIP_LAMPORTS &&
        sellFilled.has(fill.mint)
      ) {
        roundTripped.add(fill.mint);
      }
    }
    for (const event of batch.events) {
      if (event.event === "CreateEvent") {
        const coin = trackCoin(event.mint, event.slot);
        coin.createdSlot = event.slot;
        coin.price = curvePrice(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
      } else if (event.event === "TradeEvent") {
        const coin = trackCoin(event.mint, event.slot);
        coin.lastTradeSlot = event.slot;
        coin.price = curvePrice(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        coin.realReserveSol = Number(BigInt(event.real_quote_reserves)) / SOL;
        if (coin.price > 0) {
          coin.ticks.push({
            slot: event.slot,
            price: coin.price,
            sol: Number(BigInt(event.quote_amount)) / SOL,
            isBuy: event.is_buy,
            user: event.user,
          });
        }
        touched.add(event.mint);
      }
    }
    return touched;
  }

  function windowStats(coin: CoinTrack, nowSlot: number, lookback: number): WindowStats | null {
    const ticks = coin.ticks;
    let start = ticks.length;
    for (let i = ticks.length - 1; i >= 0; i--) {
      if (ticks[i].slot < nowSlot - lookback) break;
      start = i;
    }
    if (start >= ticks.length) return null;
    const first = ticks[start];
    const span = nowSlot - first.slot;
    if (span < lookback * 0.55 || first.price <= 0) return null;
    let buySol = 0;
    let sellSol = 0;
    let high = 0;
    const buyers = new Set<string>();
    for (let i = start; i < ticks.length; i++) {
      const tick = ticks[i];
      if (tick.price > high) high = tick.price;
      if (tick.isBuy) {
        buySol += tick.sol;
        buyers.add(tick.user);
      } else {
        sellSol += tick.sol;
      }
    }
    const total = buySol + sellSol;
    return {
      spanSlots: span,
      ret: coin.price / first.price - 1,
      buySol,
      sellSol,
      buyShare: total > 0 ? buySol / total : 0,
      trades: ticks.length - start,
      buyers: buyers.size,
      high,
    };
  }

  function markValueSol(state: BotState, mint: string): number | null {
    const holding = state.positions.get(mint);
    const coin = coins.get(mint);
    if (holding === undefined || coin === undefined || coin.price <= 0) return null;
    // token_amount * (virtual quote / virtual token), converted to SOL.
    return (Number(holding.token_amount) * coin.price) / SOL;
  }

  function prune(nowSlot: number): void {
    if (nowSlot - lastPruneSlot < 400) return;
    lastPruneSlot = nowSlot;
    for (const [mint, coin] of coins) {
      let drop = 0;
      while (drop < coin.ticks.length && coin.ticks[drop].slot < nowSlot - HISTORY_SLOTS) {
        drop += 1;
      }
      if (drop > 0) coin.ticks.splice(0, drop);
      if (
        coins.size > 3500 &&
        !positions.has(mint) &&
        nowSlot - coin.lastTradeSlot > 5000
      ) {
        coins.delete(mint);
      }
    }
    for (const [mint, until] of cooldownUntil) {
      if (until < nowSlot) cooldownUntil.delete(mint);
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot === null) firstSlot = batch.slot;
      const now = batch.slot;
      const elapsed = now - firstSlot;
      const touched = ingest(batch);

      // Sync position tracks with reality; forget coins no longer held and
      // with no order in flight.
      const pendingMints = new Set<string>();
      const pendingSells = new Set<string>();
      for (const pending of state.pending.values()) {
        pendingMints.add(pending.order.mint);
        if (pending.order.side === "sell") pendingSells.add(pending.order.mint);
      }
      for (const mint of [...positions.keys()]) {
        if (!state.positions.has(mint) && !pendingMints.has(mint)) {
          positions.delete(mint);
        }
      }
      for (const mint of state.positions.keys()) {
        if (!positions.has(mint)) {
          positions.set(mint, {
            mint,
            entrySlot: now,
            peakPrice: coins.get(mint)?.price ?? 0,
            peakPnl: 0,
            adds: 0,
            tpStage: 0,
            isProbe: false,
          });
        }
      }

      // Equity / drawdown throttle.
      let equitySol = Number(state.cash) / SOL;
      for (const mint of state.positions.keys()) {
        equitySol += markValueSol(state, mint) ?? 0;
      }
      if (equitySol > peakEquitySol) peakEquitySol = equitySol;
      const drawdown = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;
      // Loss throttle: a trend rider that is bleeding is reading the tape
      // wrong today. Shrink quickly, then stop opening main trades at all
      // (probes still keep the guardrail alive) rather than digging out.
      const sizeFactor = drawdown > 0.1 ? 0 : drawdown > 0.05 ? 0.5 : 1;

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const maxOpen = state.hello.caps.max_open_positions;
      let freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();

      const pushSell = (mint: string, fraction: number, slippageBps: number): boolean => {
        const holding = state.positions.get(mint);
        if (holding === undefined || pendingSells.has(mint)) return false;
        if (orders.length >= orderCap) return false;
        let amount = (holding.token_amount * BigInt(Math.round(fraction * 1000))) / 1000n;
        if (fraction >= 1) amount = holding.token_amount;
        if (amount <= 0n) return false;
        orders.push({
          side: "sell",
          mint,
          token_amount: amount,
          max_slippage_bps: slippageBps,
        });
        pendingSells.add(mint);
        return true;
      };

      // ---- exits first: protect capital, free attention for trends ----
      for (const [mint, track] of [...positions.entries()].sort((a, b) =>
        a[0] < b[0] ? -1 : 1,
      )) {
        const holding = state.positions.get(mint);
        const coin = coins.get(mint);
        if (holding === undefined || coin === undefined || coin.price <= 0) continue;
        if (pendingSells.has(mint)) continue;
        const costSol = Number(holding.cost_lamports) / SOL;
        const valueSol = markValueSol(state, mint);
        if (costSol <= 0 || valueSol === null) continue;
        const pnl = valueSol / costSol - 1;
        if (coin.price > track.peakPrice) track.peakPrice = coin.price;
        if (pnl > track.peakPnl) track.peakPnl = pnl;
        const heldSlots = now - track.entrySlot;
        const offPeak = track.peakPrice > 0 ? 1 - coin.price / track.peakPrice : 0;
        const curve = state.curves.get(mint);
        if (curve?.complete) continue; // harness closes completed curves itself

        if (track.isProbe) {
          const lateProbe = elapsed > 36000;
          const holdLimit = lateProbe ? 100 : params.probeHoldSlots;
          if (heldSlots >= holdLimit || pnl >= 0.1 || pnl <= -0.09) {
            if (pushSell(mint, 1, 2000)) {
              cooldownUntil.set(mint, now + COOLDOWN_SLOTS);
            }
          }
          continue;
        }

        let exitAll = false;
        let reason = "";
        if (pnl <= -params.stopLoss) {
          exitAll = true;
          reason = "stop";
        } else if (track.peakPnl >= 0.16 && offPeak >= 0.09) {
          exitAll = true;
          reason = "trail";
        } else if (track.peakPnl >= 0.08 && offPeak >= 0.11) {
          exitAll = true;
          reason = "fade";
        } else if (heldSlots >= params.flatTimeStopSlots && pnl < 0.05) {
          exitAll = true;
          reason = "flat";
        } else if (heldSlots >= params.maxHoldSlots && pnl < 0.35) {
          exitAll = true;
          reason = "time";
        } else if (heldSlots >= 700) {
          // Sell-pressure flip while barely profitable: the trend is over.
          const recent = windowStats(coin, now, 240);
          if (
            recent !== null &&
            recent.buyShare < 0.38 &&
            recent.ret < -0.06 &&
            pnl < 0.2
          ) {
            exitAll = true;
            reason = "flip";
          }
        }

        if (exitAll) {
          if (pushSell(mint, 1, 2500)) {
            cooldownUntil.set(mint, now + COOLDOWN_SLOTS);
            if (reason === "stop") {
              stopOuts.set(mint, (stopOuts.get(mint) ?? 0) + 1);
            }
          }
          continue;
        }

        // Staged take-profit: bank some, let the rest ride the trail.
        if (track.tpStage === 0 && pnl >= params.takeProfit1) {
          if (pushSell(mint, 0.6, 1800)) track.tpStage = 1;
          continue;
        }
        if (track.tpStage === 1 && pnl >= params.takeProfit2) {
          if (pushSell(mint, 0.5, 1800)) track.tpStage = 2;
          continue;
        }

        // One add-on, only into proven strength — never into weakness.
        if (
          track.adds === 0 &&
          pnl >= params.addTrigger &&
          heldSlots >= 120 &&
          sizeFactor > 0 &&
          orders.length < orderCap
        ) {
          const recent = windowStats(coin, now, 120);
          const cap = state.maxBuyLamports(mint);
          const wanted = solToLamports(params.addStakeSol * sizeFactor);
          const amount = wanted < (cap * 92n) / 100n ? wanted : (cap * 92n) / 100n;
          if (
            recent !== null &&
            recent.ret >= 0.04 &&
            recent.buyShare >= 0.58 &&
            amount >= solToLamports(0.08) &&
            freeCash > amount + txFee + solToLamports(0.5)
          ) {
            orders.push({
              side: "buy",
              mint,
              quote_lamports: amount,
              max_slippage_bps: 1500,
            });
            freeCash -= amount + txFee;
            track.adds += 1;
          }
        }
      }

      // ---- entries: only fresh, strong, buy-dominated trends ----
      const committed = state.committedPositionCount();
      const mainSlotsFree = Math.min(maxOpen - 1, 3) - [...positions.values()].filter(
        (t) => !t.isProbe && (state.positions.has(t.mint) || pendingMints.has(t.mint)),
      ).length;
      const probeOpen = [...positions.values()].some(
        (t) => t.isProbe && (state.positions.has(t.mint) || pendingMints.has(t.mint)),
      );

      interface Candidate {
        mint: string;
        score: number;
        stakeSol: number;
      }
      const candidates: Candidate[] = [];
      if (sizeFactor > 0 && mainSlotsFree > 0 && committed < maxOpen && mainEntriesOpened < 12) {
        for (const mint of touched) {
          if (state.positions.has(mint) || pendingMints.has(mint)) continue;
          if ((cooldownUntil.get(mint) ?? 0) > now) continue;
          if ((stopOuts.get(mint) ?? 0) >= 1) continue;
          // One main ride per coin, ever. Re-entering a coin we already
          // round-tripped is churn: it pays the fee again for a trend we
          // already judged once, and adds nothing to the guardrail count.
          if (roundTripped.has(mint)) continue;
          const coin = coins.get(mint);
          const curve = state.curves.get(mint);
          if (coin === undefined || curve === undefined || curve.complete) continue;
          if (coin.price <= 0) continue;
          // Liquidity band: enough real SOL for a real stake under the
          // 1% cap, not so mature the easy multiple is already gone.
          if (coin.realReserveSol < 18 || coin.realReserveSol > 55) continue;
          const cap = state.maxBuyLamports(mint);
          if (cap < solToLamports(0.08)) continue;

          const fast = windowStats(coin, now, 240);
          if (fast === null) continue;
          const slow = windowStats(coin, now, 900);
          const nearHigh = fast.high > 0 && coin.price >= fast.high * 0.97;
          if (!nearHigh) continue;
          if (fast.ret > 1.4) continue; // blow-off top; fees + reversal risk

          const ignition =
            slow !== null &&
            slow.ret >= 0.35 &&
            fast.ret >= 0.5 &&
            fast.buyShare >= 0.82 &&
            fast.buySol >= 5 &&
            fast.trades >= 24 &&
            fast.buyers >= 18;
          const sustained =
            slow !== null &&
            slow.ret >= 0.85 &&
            fast.ret >= 0.2 &&
            fast.buyShare >= 0.74 &&
            fast.buySol >= 4 &&
            fast.trades >= 22 &&
            fast.buyers >= 15;
          if (!ignition && !sustained) continue;

          const short = windowStats(coin, now, 60);
          // Still rising, but not vertical: a coin up >30% in the last
          // minute is a top to watch, not a trend to chase into latency.
          if (short === null || short.ret < 0.01 || short.ret > 0.3) continue;

          const score =
            Math.min(fast.ret, 1.2) * 2 +
            fast.buyShare +
            Math.min(fast.buySol, 12) / 12 +
            Math.min(fast.buyers, 30) / 60 +
            (sustained ? 0.35 : 0) +
            (roundTripped.has(mint) ? -0.15 : 0);
          candidates.push({
            mint,
            score,
            stakeSol: score >= 1.9 ? params.strongStakeSol : params.baseStakeSol,
          });
        }
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let entriesLeft = Math.max(0, mainSlotsFree);
      for (const candidate of candidates) {
        if (entriesLeft <= 0 || orders.length >= orderCap) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === "buy").length >= maxOpen) break;
        const cap = state.maxBuyLamports(candidate.mint);
        const wanted = solToLamports(candidate.stakeSol * sizeFactor);
        const capped = (cap * 92n) / 100n;
        const amount = wanted < capped ? wanted : capped;
        if (amount < solToLamports(0.08)) continue;
        if (freeCash <= amount + txFee + solToLamports(0.5)) continue;
        orders.push({
          side: "buy",
          mint: candidate.mint,
          quote_lamports: amount,
          max_slippage_bps: 800,
        });
        freeCash -= amount + txFee;
        entriesLeft -= 1;
        mainEntriesOpened += 1;
        positions.set(candidate.mint, {
          mint: candidate.mint,
          entrySlot: now,
          peakPrice: coins.get(candidate.mint)?.price ?? 0,
          peakPnl: 0,
          adds: 0,
          tpStage: 0,
          isProbe: false,
        });
      }

      // ---- guardrail probes: keep round-trip pace ahead of the bar ----
      const inFlightCoins = new Set<string>([
        ...roundTripped,
        ...[...positions.keys()].filter(
          (mint) => state.positions.has(mint) || pendingMints.has(mint),
        ),
      ]);
      const paceTarget = Math.min(
        params.roundTripTarget,
        2 + Math.floor(elapsed / 3400),
      );
      const urgent = elapsed > 36000 && roundTripped.size < 22;
      const wantProbe =
        !probeOpen &&
        elapsed > 300 &&
        elapsed < 48000 &&
        (inFlightCoins.size < paceTarget || urgent) &&
        committed + orders.filter((o) => o.side === "buy").length < maxOpen &&
        (urgent ? committed <= 4 : committed <= 3) &&
        orders.length < orderCap;

      if (wantProbe) {
        interface ProbeCandidate {
          mint: string;
          score: number;
        }
        const probes: ProbeCandidate[] = [];
        for (const mint of touched) {
          if (state.positions.has(mint) || pendingMints.has(mint)) continue;
          if (roundTripped.has(mint) || inFlightCoins.has(mint)) continue;
          if ((cooldownUntil.get(mint) ?? 0) > now) continue;
          const coin = coins.get(mint);
          const curve = state.curves.get(mint);
          if (coin === undefined || curve === undefined || curve.complete) continue;
          if (coin.realReserveSol < 8 || coin.realReserveSol > 80) continue;
          if (state.maxBuyLamports(mint) < solToLamports(0.05)) continue;
          const recent = windowStats(coin, now, 240);
          if (recent === null) continue;
          if (recent.trades < 8 || recent.buySol + recent.sellSol < 1) continue;
          if (recent.ret < -0.12 || recent.ret > 1.5) continue; // not crashing, not blow-off
          if (recent.buyShare < 0.45) continue;
          probes.push({
            mint,
            score:
              recent.buyShare +
              Math.min(recent.buySol, 8) / 16 +
              Math.min(coin.realReserveSol, 60) / 120,
          });
        }
        probes.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        const best = probes[0];
        if (best !== undefined) {
          const amount = solToLamports(params.probeStakeSol);
          if (freeCash > amount + txFee + solToLamports(0.25)) {
            orders.push({
              side: "buy",
              mint: best.mint,
              quote_lamports: amount,
              max_slippage_bps: 1200,
            });
            freeCash -= amount + txFee;
            positions.set(best.mint, {
              mint: best.mint,
              entrySlot: now,
              peakPrice: coins.get(best.mint)?.price ?? 0,
              peakPnl: 0,
              adds: 0,
              tpStage: 0,
              isProbe: true,
            });
          }
        }
      }

      prune(now);
      return orders.slice(0, orderCap);
    },
  };
}
