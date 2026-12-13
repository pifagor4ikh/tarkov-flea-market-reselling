const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

export const MAX_QUOTE_AGE = 3 * HOUR
export const BULK_MINIMUM = 100
export const BULK_LOT_MINIMUM = 10

const MOSCOW_HOUR = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', hourCycle: 'h23',
})

export const DEFAULT_PROFILE = Object.freeze({
  budget: 1_000_000,
  quantity: 20,
  bulkBudget: 50_000_000,
  bulkQuantity: 500,
  bulkMinimum: BULK_MINIMUM,
  bulkMinProfit: null,
  targetProfit: 5_000,
  targetMinQuantity: 1,
  slots: 4,
  level: 79,
  intel: false,
  management: 0,
})

const STANDARD_LISTING_CAP = 1_000
const FIVE_TOTAL = new Set([
  '5d1b376e86f774252519444e', // Fierce Hatchling moonshine
  '5c052e6986f7746b207bc3c9', // Portable defibrillator
  '5c052fb986f7746b2101e909', // UHF RFID reader
  '5c05300686f7746dce784e5d', // VPX flash storage module
  '5734758f24597738025ee253', // Golden neck chain
  '5bc9bc53d4351e00367fbcee', // Golden rooster figurine
  '59faf7ca86f7740dbe19f6c2', // Roler Submariner gold wrist watch
])

export function listingLimit(itemId) {
  const totalCap = FIVE_TOTAL.has(itemId) ? 5 : null
  return { cap: totalCap ?? STANDARD_LISTING_CAP, totalCap }
}

function percentile(numbers, fraction) {
  const values = [...numbers].sort((a, b) => a - b)
  const position = (values.length - 1) * fraction
  const index = Math.floor(position)
  return values[index] + (values[Math.ceil(position)] - values[index]) * (position - index)
}

export function weeklyRange(history, asOf, seasonStart = 0) {
  const recent = history.filter(point => point.time >= asOf - 7 * DAY &&
    point.time <= asOf && point.time >= seasonStart && point.price > 0)
    .sort((a, b) => a.time - b.time)
  const baseline = recent.filter(point => point.time <= asOf - 4 * HOUR)
  const days = new Set(baseline.map(point => Math.floor((asOf - point.time) / DAY))).size
  if (days < 5 || baseline.length < 18) return null

  const prices = baseline.map(point => point.price)
  const center = Math.round(percentile(prices, 0.5))
  const low = Math.round(percentile(prices, 0.25))
  const high = Math.round(percentile(prices, 0.75))
  const volume = baseline.map(point => point.units).filter(units => units > 0)
  const offers = baseline.map(point => point.offers).filter(count => count > 0)
  const midpoint = Math.floor(prices.length / 2)
  const drift = (percentile(prices.slice(midpoint), 0.5) -
    percentile(prices.slice(0, midpoint), 0.5)) / center
  let previousBand = 0
  let crossings = 0
  if (high > low) {
    for (const price of prices) {
      const currentBand = price <= low ? -1 : price >= high ? 1 : 0
      if (currentBand === 0) continue
      if (previousBand && previousBand !== currentBand) crossings++
      previousBand = currentBand
    }
  }

  return {
    low, high, center, days, drift, crossings,
    typicalUnits: volume.length >= 12 ? Math.round(percentile(volume, 0.5)) : null,
    typicalOffers: offers.length >= 12 ? Math.round(percentile(offers, 0.5)) : null,
    history: recent,
  }
}

export function recurringPricePeaks(history, asOf) {
  const groups = new Map()
  for (const point of history) {
    if (point.time < asOf - 7 * DAY || point.time > asOf - 4 * HOUR ||
        !(point.price > 0) || !(point.offers >= 3) || !(point.units > 0)) continue
    const local = MOSCOW_HOUR.format(point.time)
    const day = local.slice(0, 10)
    const hour = Math.floor(Number(local.slice(11, 13)) / 4) * 4
    if (!groups.has(day)) groups.set(day, new Map())
    const windows = groups.get(day)
    if (!windows.has(hour)) windows.set(hour, [])
    windows.get(hour).push(point)
  }

  const days = []
  for (const windows of groups.values()) {
    const windowsOfDay = new Map()
    for (const [hour, samples] of windows) {
      const times = samples.map(point => point.time)
      if (Math.max(...times) - Math.min(...times) < HOUR) continue
      const prices = samples.map(point => point.average > point.price
        ? Math.min(point.average, point.price * 1.10) : point.price)
      windowsOfDay.set(hour, {
        price: percentile(prices, 0.5),
        units: percentile(samples.map(point => point.units), 0.5),
      })
    }
    if (windowsOfDay.size < 3) continue
    const values = [...windowsOfDay.values()]
    days.push({
      windows: windowsOfDay,
      usual: percentile(values.map(window => window.price), 0.5),
      high: values.reduce((best, window) => window.price > best.price ? window : best),
    })
  }
  if (days.length < 5) return []

  function summarize(samples, hour, requiredDays) {
    const high = samples.filter(sample => sample.window.price >= sample.usual * 1.08)
    if (high.length < Math.max(requiredDays, Math.ceil(samples.length * 0.6))) return null
    return {
      hour, hits: high.length, days: samples.length,
      price: Math.floor(percentile(high.map(sample => sample.window.price), 0.25)),
      units: Math.floor(percentile(high.map(sample => sample.window.units), 0.25)),
    }
  }

  const peaks = []
  for (let hour = 0; hour < 24; hour += 4) {
    const samples = days.filter(day => day.windows.has(hour)).map(day => ({
      usual: day.usual, window: day.windows.get(hour),
    }))
    if (samples.length < 4) continue
    const peak = summarize(samples, hour, 3)
    if (peak) peaks.push(peak)
  }
  if (peaks.length) return peaks.sort((a, b) => b.price - a.price || b.hits - a.hits)

  const flexible = summarize(days.map(day => ({ usual: day.usual, window: day.high })), null, 4)
  return flexible ? [flexible] : []
}

export function marketLiquidity(history, asOf) {
  const recent = history.filter(point =>
    point.time >= asOf - 3 * DAY && point.time <= asOf &&
    Number.isFinite(point.offers) && point.offers >= 0 &&
    Number.isFinite(point.units) && point.units >= 0,
  ).sort((a, b) => a.time - b.time)
  if (recent.length < 12 || recent.at(-1).time - recent[0].time < 36 * HOUR) return null

  const offerChanges = []
  const unitChanges = []
  for (let index = 1; index < recent.length; index++) {
    const current = recent[index]
    const previous = recent[index - 1]
    const elapsed = current.time - previous.time
    if (elapsed < HOUR / 2 || elapsed > 6 * HOUR) continue
    const scale = 2 * HOUR / elapsed
    offerChanges.push(Math.abs(current.offers - previous.offers) * scale)
    unitChanges.push(Math.abs(current.units - previous.units) * scale)
  }
  if (offerChanges.length < 10) return null

  const offers = percentile(recent.map(point => point.offers), 0.5)
  const units = percentile(recent.map(point => point.units), 0.5)
  const offerMovement = percentile(offerChanges, 0.5)
  const unitMovement = percentile(unitChanges, 0.5)
  const low = offers < 8 || units < 30 || offerMovement < 1 || unitMovement < 4
  const high = offers >= 20 && units >= 100 && offerMovement >= 4 && unitMovement >= 20
  const score = 0.28 * Math.log1p(offers) + 0.32 * Math.log1p(units) +
    0.2 * Math.log1p(offerMovement) + 0.2 * Math.log1p(unitMovement)
  return { grade: low ? 'low' : high ? 'high' : 'medium', score, offers, units, unitMovement }
}

export function depthAt(depth, cutoff) {
  let units = 0
  let offers = 0
  let largestLot = 0
  for (const tier of depth) {
    if (tier.price > cutoff) break
    units += tier.units
    offers += tier.offers
    largestLot = Math.max(largestLot, tier.largestLot)
  }
  return { units, offers, largestLot, supportedUnits: Math.max(0, units - largestLot) }
}

function enoughDepth(totals, minimum) {
  return totals.units >= minimum && totals.offers >= 3 &&
    totals.supportedUnits >= Math.max(2, Math.ceil(minimum * 0.4))
}

function supportedPrice(depth, minimum) {
  for (const tier of depth) {
    if (enoughDepth(depthAt(depth, tier.price), minimum)) return tier.price
  }
  return null
}

function listingFeePerUnit(basePrice, sellPrice, rates, profile) {
  if (![basePrice, sellPrice, rates?.offer, rates?.requirement].every(
    value => Number.isFinite(value) && value > 0,
  )) return null

  let offerPower = Math.log10(basePrice / sellPrice)
  let requirementPower = -offerPower
  if (offerPower > 0) offerPower **= 1.08
  if (requirementPower > 0) requirementPower **= 1.08

  const feePerUnit = basePrice * rates.offer * 4 ** offerPower +
    sellPrice * rates.requirement * 4 ** requirementPower
  const discount = (profile.intel ? 0.3 : 0) + profile.management * 0.003
  return feePerUnit * (1 - discount)
}

export function listingFee(basePrice, sellPrice, units, rates, profile) {
  if (!Number.isFinite(units) || units <= 0) return null
  const fee = listingFeePerUnit(basePrice, sellPrice, rates, profile)
  return fee === null ? null : Math.round(units * fee)
}

function* individualUnits(count) {
  for (let index = 0; index < count; index++) yield 1
}

export function planPurchase(item, cutoff, sellPrice, rates, profile,
  { minimumReturn = 0.03, wholeLots = false } = {}) {
  const limitInfo = listingLimit(item.id)
  const limit = limitInfo.cap
  const maxQuantity = Math.min(profile.quantity, profile.slots * limit, limitInfo.totalCap ?? Infinity)
  const oneUnitFee = listingFee(item.basePrice, sellPrice, 1, rates, profile)
  if (oneUnitFee === null) return null

  let quantity = 0
  let cost = 0
  let fee = 0
  let highestBuyPrice = 0
  let filledLots = 0
  const fullLotFee = listingFee(item.basePrice, sellPrice, limit, rates, profile)

  for (const tier of item.depth) {
    if (tier.price > cutoff || tier.price >= sellPrice - oneUnitFee) break
    const candidates = wholeLots ? tier.lotSizes : individualUnits(tier.units)
    for (const units of candidates) {
      const next = quantity + units
      if (next > maxQuantity) {
        if (wholeLots) continue
        break
      }
      const remainder = next % limit
      const nextFee = Math.floor(next / limit) * fullLotFee +
        (remainder ? listingFee(item.basePrice, sellPrice, remainder, rates, profile) : 0)
      const nextCost = cost + tier.price * units
      if (nextCost + nextFee > profile.budget) {
        if (wholeLots) continue
        break
      }
      quantity = next
      cost = nextCost
      fee = nextFee
      highestBuyPrice = tier.price
      filledLots++
      if (quantity >= maxQuantity) break
    }
    if (quantity >= maxQuantity) break
  }
  if (!quantity) return null

  const slots = Math.ceil(quantity / limit)
  const profit = sellPrice * quantity - cost - fee
  if (profit <= 0 || profit / cost < minimumReturn) return null
  return {
    quantity, slots, fee, cost, profit, highestBuyPrice,
    buyPrice: Math.round(cost / quantity),
    buyLots: wholeLots ? filledLots : null,
    profitPerUnit: Math.round(profit / quantity),
    perSlot: Math.floor(profit / slots),
    ...limitInfo,
  }
}

function confirmedLotDepth(depth, minimumLotSize) {
  return depth.flatMap(tier => {
    const lotSizes = (tier.lotSizes ?? []).filter(size => size >= minimumLotSize).sort((a, b) => b - a)
    if (!lotSizes.length) return []
    return [{
      price: tier.price, lotSizes, offers: lotSizes.length, largestLot: lotSizes[0],
      units: lotSizes.reduce((sum, size) => sum + size, 0),
    }]
  })
}

function hasBulkDepth(totals, minimum) {
  return totals.units >= minimum && totals.offers >= 2 &&
    totals.supportedUnits >= Math.ceil(minimum * 0.35)
}

function findBulkPurchase(item, market, profile, range, liquidity, current, peaks) {
  const minimum = Math.max(BULK_MINIMUM, profile.bulkMinimum)
  const quantity = profile.bulkQuantity
  if (!peaks.length || listingLimit(item.id).totalCap !== null ||
      liquidity.grade !== 'high' || quantity < minimum) return null

  const depth = confirmedLotDepth(item.depth, BULK_LOT_MINIMUM)
  if (!hasBulkDepth(depthAt(depth, Infinity), minimum)) return null
  const bulkItem = { ...item, depth }
  const bulkProfile = { ...profile, budget: profile.bulkBudget, quantity }
  const minimumProfit = Number.isSafeInteger(profile.bulkMinProfit) && profile.bulkMinProfit > 0
    ? profile.bulkMinProfit : null
  const minimumReturn = minimumProfit === null ? 0.01 : 0
  let best = null
  for (const peak of peaks) {
    if (peak.units < minimum) continue
    const sellPrice = Math.floor(peak.price * 0.98)
    const fee = listingFeePerUnit(item.basePrice, sellPrice, market.rates, profile)
    if (fee === null) continue
    const net = sellPrice - Math.ceil(fee)
    const cutoff = minimumProfit === null
      ? Math.floor(net / (1 + minimumReturn)) : net - minimumProfit
    const available = depthAt(depth, cutoff)
    if (!hasBulkDepth(available, minimum)) continue

    const plan = planPurchase(bulkItem, cutoff, sellPrice, market.rates, bulkProfile,
      { minimumReturn, wholeLots: true })
    if (!plan || plan.quantity < minimum || plan.buyLots < 2 ||
      (minimumProfit !== null && plan.profit < minimumProfit * plan.quantity)) continue
    const competition = depthAt(item.depth, sellPrice)
    const signal = {
      type: 'bulk', side: 'buy', item, range, liquidity, sellPrice, current,
      minimum, available, peak, cutoff, ahead: competition.units, ...plan,
      rank: plan.profit / (1 + competition.units / (range.typicalUnits || minimum)),
    }
    if (!best || signal.rank > best.rank) best = signal
  }
  return best
}

function findProfitTarget(item, market, profile, range, liquidity, current) {
  const minimumProfit = profile.targetProfit
  const minimumQuantity = profile.targetMinQuantity
  if (!Number.isSafeInteger(minimumProfit) || minimumProfit <= 0 ||
      !Number.isSafeInteger(minimumQuantity) || minimumQuantity <= 0 ||
      minimumQuantity > (listingLimit(item.id).totalCap ?? Infinity)) return null

  const offerRank = Math.max(5, Math.ceil(depthAt(item.depth, Infinity).offers * 0.25))
  let offers = 0
  const anchor = item.depth.find(tier => (offers += tier.offers) >= offerRank)
  if (!anchor) return null
  const sellPrice = Math.floor(Math.min(anchor.price - 1, range.high * 1.03))
  const nearTarget = depthAt(item.depth, Math.floor(sellPrice * 1.10)).offers -
    depthAt(item.depth, Math.ceil(sellPrice * 0.96) - 1).offers
  if (nearTarget < 3) return null

  const fee = listingFeePerUnit(item.basePrice, sellPrice, market.rates, profile)
  if (fee === null) return null
  const cutoff = sellPrice - Math.ceil(fee) - minimumProfit
  const wholeLots = minimumQuantity > profile.quantity
  const depth = wholeLots ? confirmedLotDepth(item.depth, 1) : item.depth
  const targetProfile = wholeLots
    ? { ...profile, budget: profile.bulkBudget, quantity: Math.max(profile.bulkQuantity, minimumQuantity) }
    : profile
  const minimum = Math.max(3, Math.min(12, Math.ceil((range.typicalUnits ?? 0) * 0.02)))
  const available = depthAt(depth, cutoff)
  const supported = wholeLots ? available.offers >= 2 && available.supportedUnits >= 2
    : enoughDepth(available, minimum)
  if (!supported || available.units < minimumQuantity) return null

  const plan = planPurchase({ ...item, depth }, cutoff, sellPrice, market.rates, targetProfile,
    { minimumReturn: 0, wholeLots })
  if (!plan || plan.quantity < minimumQuantity || (wholeLots && plan.buyLots < 2) ||
      plan.profit < minimumProfit * plan.quantity) return null

  const ahead = depthAt(item.depth, sellPrice).units - plan.quantity
  const typicalMovement = Math.max(20, Math.ceil(liquidity.unitMovement * 1.5))
  if (ahead > typicalMovement) return null
  return {
    type: 'target', side: 'buy', item, range, liquidity, sellPrice, current,
    minimum, available, cutoff, ahead, ...plan,
    rank: plan.profitPerUnit / (1 + ahead / typicalMovement),
  }
}

export function analyzeItem(item, market, profile, now = Date.now()) {
  const age = now - item.observedAt
  if (age < -60_000 || age > MAX_QUOTE_AGE || item.level > profile.level ||
    item.lowConfidence || !item.depth.length) {
    return null
  }

  const range = weeklyRange(item.history, item.observedAt, market.seasonStart)
  if (!range) return null
  const liquidity = marketLiquidity(range.history, item.observedAt)
  if (!liquidity || liquidity.grade === 'low') return null

  const minimum = Math.max(5, Math.ceil((range.typicalUnits ?? 0) * 0.06))
  const current = supportedPrice(item.depth, minimum)
  if (!current) return null

  const dipCutoff = Math.floor(Math.min(range.center * 0.88, range.low * 0.96))
  const rangeCutoff = Math.floor(Math.min(range.center * 0.94, range.low * 1.03))
  const dipDepth = depthAt(item.depth, dipCutoff)
  const rangeDepth = depthAt(item.depth, rangeCutoff)
  const span = (range.high - range.low) / range.center
  const oscillates = span >= 0.09 && range.crossings >= 3 && Math.abs(range.drift) <= 0.18
  const signals = []
  const peaks = liquidity.grade === 'high' ? recurringPricePeaks(range.history, item.observedAt) : []

  function addBuy(type, cutoff, sellPrice) {
    const fee = listingFee(item.basePrice, sellPrice, 1, market.rates, profile)
    if (fee === null) return
    const usableCutoff = Math.min(cutoff, Math.floor((sellPrice - fee) / 1.03))
    const available = depthAt(item.depth, usableCutoff)
    if (!enoughDepth(available, minimum)) return
    const plan = planPurchase(item, usableCutoff, sellPrice, market.rates, profile)
    if (!plan || (plan.totalCap === null && plan.quantity < Math.min(10, profile.quantity))) return
    const competition = depthAt(item.depth, sellPrice)
    signals.push({
      type, side: 'buy', item, range, liquidity, sellPrice, current, minimum, available,
      ahead: competition.units, ...plan,
      // Extra supply near the exit price reduces ranking. It does not imply a sale rate.
      rank: plan.perSlot / (1 + competition.units / (range.typicalUnits || minimum)),
    })
  }

  if (market.resellAllowed && enoughDepth(dipDepth, minimum)) {
    addBuy('dip', dipCutoff, Math.floor(range.center * 0.98))
  }
  if (market.resellAllowed && signals.length === 0 && oscillates && enoughDepth(rangeDepth, minimum)) {
    addBuy('range', rangeCutoff, Math.floor(range.high * 0.98))
  }

  if (market.resellAllowed) {
    const bulk = findBulkPurchase(item, market, profile, range, liquidity, current, peaks)
    if (bulk) signals.push(bulk)
  }

  const cheapest = item.depth[0].price
  const breakout = current >= Math.max(range.center * 1.12, range.high * 1.06) &&
    cheapest >= Math.max(range.center * 1.08, range.high * 1.02)
  const nearUpper = oscillates && current >= Math.max(range.center * 1.06, range.high * 0.99) &&
    cheapest >= Math.max(range.center * 1.03, range.high * 0.94)
  if (breakout || nearUpper) {
    const sellPrice = Math.max(1, Math.min(current - 1, Math.floor(cheapest * 1.08)))
    const fee = listingFee(item.basePrice, sellPrice, 1, market.rates, profile)
    const limitInfo = listingLimit(item.id)
    const comparisonQuantity = Math.min(limitInfo.cap, DEFAULT_PROFILE.quantity)
    const lotFee = listingFee(item.basePrice, sellPrice, comparisonQuantity, market.rates, profile)
    const usualFee = listingFee(item.basePrice, range.center, comparisonQuantity, market.rates, profile)
    const extra = lotFee === null || usualFee === null ? 0
      : (sellPrice - range.center) * comparisonQuantity - lotFee + usualFee
    if (extra > 0) {
      const ahead = depthAt(item.depth, sellPrice).units
      signals.push({
        type: breakout ? 'rise' : 'range-sell', side: 'sell', item, range, liquidity,
        sellPrice, current, minimum, fee, net: sellPrice - fee, extra, ahead,
        available: null, ...limitInfo,
        rank: extra / (1 + ahead / (range.typicalUnits || minimum)),
      })
    }
  }

  const target = market.resellAllowed ? findProfitTarget(item, market, profile, range, liquidity, current) : null
  return { item, range, liquidity, current, minimum, signals, target, peaks, dipDepth, dipCutoff }
}
