// Steady Conviction Ladder — Six-Hour Pump.fun Paper Trading Sprint
//
// Calm-trend bot for the agent-fun/replay/v2 protocol. The hello handshake
// gives capital, caps, latency and fees; every batch event then carries
// that slot's chain trades plus the account after the last fills, and the
// orders decided on a batch fill two slots later. The bot only ever
// decides from what a batch shows: no clock, no randomness, no environment,
// so the two harness runs log identical action lists.
//
// What the dev window taught (measured on the kit's own 24 h dataset):
// a buy decided in one slot fills two slots later, right in the middle of
// the burst — chasing a fresh pump, the fill lands a median +16% above the
// decision price, so momentum entries buy the top (their first-hit edge is
// about -1% a trade). The entries that DO work are calm continuations: a
// coin with real reserves already past 10 SOL, its price up at least 10%
// over the last 100 slots and at least 20% from creation, whose tape has
// gone quiet for 5 slots and whose latest trade is a buy. On those, the
// fill lands where the bot decided it, and the first-hit edge is about
// +5% a trade at a +40% take-profit / -10% stop. So this bot waits for
// the quiet continuation, buys once per coin at a moderate size (small
// enough that its own flow barely moves the curve), and sells at +40% or
// out at -10%, with a hard time limit that frees the slot whatever the
// price. Few, patient entries — about 30 in a six-hour window, which
// still clears the 20-coin minimum bar — instead of hundreds of tiny
// negative-edge scalps.

import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts'

// ---------------------------------------------------------------- tuning
const SOL = LAMPORTS_PER_SOL
const ENTRY_MIN_REAL_SOL = 10n * SOL // real reserves: only liquid-enough coins, so the bot's flow barely moves the curve
const ENTRY_MIN_AGE_SLOTS = 50 // the coin must have lived at least this long (the early burst is untradeable)
const ENTRY_MIN_UP_FROM_FIRST = 1.2 // price must be up this much from creation
const ENTRY_TREND_GAIN = 0.1 // ...and up this much over the last 100 slots
const ENTRY_TREND_SLOTS = 100 // window for the trend check
const ENTRY_QUIET_SLOTS = 5 // ...and the tape must have been quiet this many slots before the latest trade
const BUY_TARGET = 50_000_000n // 0.05 SOL per entry (a moderate size: tx fees amortize, own flow stays a small share of a 10+ SOL curve)
const MIN_BUY = 10_000_000n // 0.01 SOL: the minimum-bar round trip
const TAKE_PROFIT = 1.4 // sell all at +40% from the average entry
const STOP_LOSS = 0.9 // sell all at -10% from the average entry
const MAX_HOLD_SLOTS = 2000 // positions are sold at the time limit whatever the price, so the slot frees for a fresh coin
const STALE_SLOTS = 800 // ...or when the coin stops trading altogether
const SLIPPAGE_BPS = 3000 // fills move fast; a wide band avoids rejected fills

// ---------------------------------------------------------------- per-coin tape
interface Tape {
  slot: number
  price: number
}

interface Coin {
  mint: string
  createdSlot: number
  firstPrice: number
  history: Tape[] // price samples, kept for the trend window
  lastTradeSlot: number
  prevTradeSlot: number
  lastWasBuy: boolean
  entered: boolean // we already opened (and closed) a position here once
}

interface Pos {
  entryPrice: number // average SOL per token paid, fees included
  entrySlot: number
}

const coins = new Map<string, Coin>()
const myPos = new Map<string, Pos>()

// Diagnostics only: written to stderr in onDone, never to stdout, so the
// reply stream the harness reads stays clean.
const exitReason = new Map<string, string>()
const buyDecisionPrice = new Map<string, number>()
const stats = {
  entries: 0,
  buysFilled: 0,
  sellsFilled: 0,
  fillRatioSum: 0,
  fillRatioN: 0,
  byReason: new Map<string, { n: number, pnl: number }>(),
}

function noteFill(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue
    const tokens = Number(f.token_amount)
    const quote = Number(f.quote_lamports)
    if (f.side === 'buy') {
      stats.buysFilled += 1
      const dec = buyDecisionPrice.get(f.mint)
      if (dec !== undefined && dec > 0 && tokens > 0) {
        stats.fillRatioSum += quote / tokens / dec
        stats.fillRatioN += 1
      }
      buyDecisionPrice.delete(f.mint)
    } else {
      stats.sellsFilled += 1
      const pos = myPos.get(f.mint)
      const reason = exitReason.get(f.mint) ?? 'unknown'
      exitReason.delete(f.mint)
      if (pos !== undefined && tokens > 0) {
        const pnl = quote - pos.entryPrice * tokens
        const r = stats.byReason.get(reason) ?? { n: 0, pnl: 0 }
        r.n += 1
        r.pnl += pnl
        stats.byReason.set(reason, r)
      }
    }
  }
}

function priceOf(state: BotState, mint: string): number | null {
  const c = state.curves.get(mint)
  if (c === undefined) return null
  if (c.virtual_token_reserves === 0n) return null
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves)
}

function noteTrade(coin: Coin, slot: number, price: number, buy: boolean): void {
  coin.prevTradeSlot = coin.lastTradeSlot
  coin.lastTradeSlot = slot
  coin.lastWasBuy = buy
  coin.history.push({ slot, price })
  // Keep only samples inside the trend window (plus a little slack).
  while (coin.history.length > 1 && slot - coin.history[0].slot > ENTRY_TREND_SLOTS + 50) coin.history.shift()
}

// Price this coin had about ENTRY_TREND_SLOTS ago, or null when the tape
// does not reach that far back yet.
function priceAWhileAgo(coin: Coin, slot: number): number | null {
  const target = slot - ENTRY_TREND_SLOTS
  let found: number | null = null
  for (const t of coin.history) {
    if (t.slot <= target) found = t.price
    else break
  }
  return found
}

function syncPositions(state: BotState): void {
  // Drop bookkeeping for positions the harness already closed (complete /
  // flatten / writeoff fills arrive in the batch and the account reflects them).
  for (const mint of [...myPos.keys()]) {
    if (!state.positions.has(mint)) myPos.delete(mint)
  }
  for (const [mint, holding] of state.positions) {
    const p = myPos.get(mint)
    const cost = Number(holding.cost_lamports)
    const tokens = Number(holding.token_amount)
    const entry = tokens > 0 ? cost / tokens : 0
    if (p === undefined) {
      myPos.set(mint, { entryPrice: entry, entrySlot: state.slot })
    } else if (entry > 0 && entry !== p.entryPrice) {
      // A fill moved the average entry; keep the slot.
      p.entryPrice = entry
    }
  }
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = []
  noteFill(batch)
  const pendingSell = new Set<string>()
  const pendingBuy = new Set<string>()
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint)
    else pendingBuy.add(p.order.mint)
  }

  // 1. Fold this batch's chain events into the per-coin tape.
  const touched = new Set<string>()
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) {
        const first = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves)
        coins.set(e.mint, {
          mint: e.mint,
          createdSlot: e.slot,
          firstPrice: first,
          history: [{ slot: e.slot, price: first }],
          lastTradeSlot: e.slot,
          prevTradeSlot: e.slot,
          lastWasBuy: false,
          entered: false,
        })
      }
    } else if (e.event === 'TradeEvent') {
      let coin = coins.get(e.mint)
      if (coin === undefined) {
        const price = Number(e.virtual_sol_reserves) / Number(e.virtual_token_reserves)
        coin = {
          mint: e.mint,
          createdSlot: e.slot,
          firstPrice: price,
          history: [],
          lastTradeSlot: e.slot,
          prevTradeSlot: e.slot,
          lastWasBuy: false,
          entered: false,
        }
        coins.set(e.mint, coin)
      }
      const price = Number(e.virtual_sol_reserves) / Number(e.virtual_token_reserves)
      noteTrade(coin, e.slot, price, e.is_buy)
      touched.add(e.mint)
    } else if (e.event === 'CompleteEvent') {
      coins.get(e.mint)
    }
  }

  syncPositions(state)

  // 2. Exits first: take profit, stop loss, time limit, stale / dead coins.
  for (const [mint, holding] of state.positions) {
    if (pendingSell.has(mint)) continue
    const price = priceOf(state, mint)
    if (price === null) continue
    const pos = myPos.get(mint)
    if (pos === undefined) continue
    const age = state.slot - pos.entrySlot
    const stale = state.slot - (coins.get(mint)?.lastTradeSlot ?? state.slot) > STALE_SLOTS
    const takeProfit = price >= pos.entryPrice * TAKE_PROFIT
    const stopLoss = price <= pos.entryPrice * STOP_LOSS
    const timedOut = age > MAX_HOLD_SLOTS // unconditional: a slot held past the limit is dead money, whatever the price
    const reason = takeProfit ? 'take-profit' : stopLoss ? 'stop-loss' : timedOut ? 'timeout' : stale ? 'stale' : null
    if (reason !== null) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SLIPPAGE_BPS })
      pendingSell.add(mint)
      exitReason.set(mint, reason)
    }
  }

  // 3. Fresh entries: only coins that traded in this batch, only while a
  // position slot is free, and only on a calm continuation — liquid, up
  // over the last 100 slots, quiet tape, latest trade a buy. One starter
  // per coin; no adds, so the bot's own flow stays a small share of the curve.
  if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions) {
    for (const mint of touched) {
      if (orders.filter((o) => o.side === 'buy').length + state.committedPositionCount() >= state.hello.caps.max_open_positions) break
      if (pendingBuy.has(mint) || pendingSell.has(mint)) continue
      if (state.positions.has(mint)) continue
      const coin = coins.get(mint)
      if (coin === undefined || coin.entered) continue
      const curve = state.curves.get(mint)
      if (curve === undefined || curve.complete) continue
      if (curve.real_quote_reserves < ENTRY_MIN_REAL_SOL) continue
      if (state.slot - coin.createdSlot < ENTRY_MIN_AGE_SLOTS) continue
      const price = priceOf(state, mint)
      if (price === null) continue
      if (price < coin.firstPrice * ENTRY_MIN_UP_FROM_FIRST) continue
      if (!coin.lastWasBuy) continue
      // Quiet tape: the gap since the previous trade must clear the bar,
      // so the fill two slots from now lands where the bot decided it.
      if (coin.lastTradeSlot - coin.prevTradeSlot < ENTRY_QUIET_SLOTS) continue
      const old = priceAWhileAgo(coin, state.slot)
      if (old === null || old <= 0) continue
      if (price / old - 1 < ENTRY_TREND_GAIN) continue
      const cap = state.maxBuyLamports(mint)
      const free = state.freeCashLamports()
      const size = cap < BUY_TARGET ? cap : BUY_TARGET
      const affordable = free / 3n
      const amount = size < affordable ? size : affordable
      if (amount < MIN_BUY) continue
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS })
      pendingBuy.add(mint)
      coin.entered = true
      stats.entries += 1
      buyDecisionPrice.set(mint, price)
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch)
}

await runBot({
  onBatch(state, batch) {
    return decide(state, batch)
  },
  onDone() {
    const reasons = [...stats.byReason.entries()].map(([r, v]) => `${r}: n=${v.n} pnl=${(v.pnl / 1e9).toFixed(3)} SOL`).join(' | ')
    const ratio = stats.fillRatioN > 0 ? (stats.fillRatioSum / stats.fillRatioN).toFixed(3) : 'n/a'
    console.error(`[diag] entries=${stats.entries} buysFilled=${stats.buysFilled} sellsFilled=${stats.sellsFilled} avgFill/decisionPrice=${ratio} | ${reasons}`)
  },
})
