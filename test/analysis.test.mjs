import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analyzeItem, DEFAULT_PROFILE, listingFee, listingLimit, marketLiquidity, MAX_QUOTE_AGE, recurringPricePeaks, weeklyRange } from '../src/analysis.mjs'

const HOUR = 60 * 60 * 1000
const now = Date.UTC(2026, 11, 13, 16)
const rates = { offer: 0.05, requirement: 0.05 }
const market = { seasonStart: 0, rates, resellAllowed: true }
const profile = { ...DEFAULT_PROFILE, budget: 2_000_000 }
const tier = (price, units, offers, largestLot) => ({ price, units, offers, largestLot })
const usual = tier(100_000, 100, 25, 4)
const lots = (price, ...lotSizes) => ({
  ...tier(price, lotSizes.reduce((sum, size) => sum + size, 0), lotSizes.length, Math.max(...lotSizes)),
  lotSizes,
})

function item(depth, prices = [100_000], units = 100) {
  return {
    id: 'item',
    observedAt: now,
    basePrice: 100_000,
    level: 15,
    depth,
    history: Array.from({ length: 28 }, (_, index) => ({
      time: now - (28 - index) * 6 * HOUR, units: units + (index % 2 ? 10 : -10),
      offers: index % 2 ? 24 : 18, price: prices[index % prices.length],
    })),
  }
}

function analyze(depth, prices, trackedMarket = market, session = profile) {
  return analyzeItem(item(depth, prices), trackedMarket, session, now)?.signals ?? []
}

test('игнорирует один дешёвый лот на 5 штук среди дорогих предложений', () => {
  assert.deepEqual(analyze([tier(60_000, 5, 1, 5), usual]), [])
})

test('игнорирует большую дешёвую пачку с двумя единичными лотами', () => {
  assert.deepEqual(analyze([tier(60_000, 52, 3, 50), usual]), [])
})

test('оценивает цену нескольких дешёвых лотов, комиссию и лимит на слот', () => {
  const [signal] = analyze([tier(60_000, 3, 1, 3), tier(62_000, 18, 5, 5), usual],
    undefined, market, { ...profile, quantity: 10, slots: 2 })
  assert.equal(signal.type, 'dip')
  assert.equal(signal.quantity, 10)
  assert.equal(signal.slots, 1)
  assert.equal(signal.cost, 614_000)
  assert.equal(signal.available.units, 21)
  assert.equal(signal.available.offers, 6)
  assert.equal(signal.ahead, 21)
  assert.equal(signal.fee, listingFee(100_000, signal.sellPrice, 10, rates, profile))
  assert.equal(signal.profit, 10 * signal.sellPrice - signal.cost - signal.fee)
  assert.equal(signal.profitPerUnit, Math.round(signal.profit / 10))
})

test('выдаёт сигнал у нижнего края регулярного диапазона', () => {
  const prices = [75_000, 80_000, 97_000, 120_000, 125_000, 95_000]
  const [signal] = analyze([tier(79_000, 21, 6, 5), usual], prices)
  assert.equal(signal.type, 'range')
  assert.ok(signal.sellPrice > signal.current)
})

test('верхний сигнал рассчитывает выручку для товара в схроне', () => {
  const [signal] = analyze([tier(140_000, 60, 10, 6)])
  assert.equal(signal.type, 'rise')
  assert.equal(signal.side, 'sell')
  assert.equal(signal.sellPrice, 139_999)
  assert.equal(signal.net, signal.sellPrice - signal.fee)
  assert.ok(signal.extra > 0)
})

test('вычёркивает ставки без комиссии и просроченные снимки, учитывает границы сезона', () => {
  const cheap = [tier(60_000, 21, 6, 5), usual]
  assert.deepEqual(analyze(cheap, undefined, { ...market, resellAllowed: false }), [])
  assert.deepEqual(analyze(cheap, undefined, { ...market, rates: null }), [])
  const example = item(cheap)
  assert.equal(analyzeItem(example, market, profile, now + MAX_QUOTE_AGE + 1), null)
  assert.equal(weeklyRange(example.history, now, now - 2 * 24 * HOUR), null)
})

test('скидки применяются к оценке комиссии за весь лот', () => {
  assert.equal(listingFee(100_000, 100_000, 5, rates, profile), 50_000)
  assert.equal(listingFee(100_000, 100_000, 5, rates, { ...profile, intel: true, management: 50 }), 27_500)
})

test('семь заданных предметов ограничены пятью суммарно при нескольких свободных слотах', () => {
  const specialItems = [
    '5d1b376e86f774252519444e', '5c052e6986f7746b207bc3c9',
    '5c052fb986f7746b2101e909', '5c05300686f7746dce784e5d',
    '5734758f24597738025ee253', '5bc9bc53d4351e00367fbcee',
    '59faf7ca86f7740dbe19f6c2',
  ]
  for (const id of specialItems) {
    const example = { ...item([tier(60_000, 21, 6, 5), usual]), id }
    const [buy] = analyzeItem(example, market, { ...profile, slots: 4 }, now).signals
    assert.equal(buy.quantity, 5)
    assert.equal(buy.cap, 5)
    assert.equal(buy.totalCap, 5)
    assert.equal(buy.slots, 1)
    const [sell] = analyzeItem({ ...example, depth: [tier(140_000, 30, 8, 6)] },
      market, profile, now).signals
    assert.equal(sell.cap, 5)
    assert.equal(sell.totalCap, 5)
  }
})

test('обычные предметы используют фиксированный предел 1000 штук в одном лоте', () => {
  const example = { ...item([tier(60_000, 1200, 12, 100), usual]), id: '57347c77245977448d35f6e2' }
  const buying = { ...profile, budget: 100_000_000, quantity: 1010, normalCap: 20, fallbackCap: 5 }
  const [buy] = analyzeItem(example, market, { ...buying, slots: 1 }, now).signals
  assert.deepEqual(listingLimit(example.id), { cap: 1000, totalCap: null })
  assert.equal(buy.quantity, 1000)
  assert.equal(buy.slots, 1)
  const [larger] = analyzeItem(example, market, { ...buying, slots: 2 }, now).signals
  assert.equal(larger.quantity, 1010)
  assert.equal(larger.slots, 2)
  assert.equal(larger.fee, listingFee(example.basePrice, larger.sellPrice, 1000, rates, buying) +
    listingFee(example.basePrice, larger.sellPrice, 10, rates, buying))
  assert.equal(larger.profitPerUnit, Math.round(larger.profit / 1010))
})

test('исключает карту с редкими лотами, даже если цена выглядит выгодной', () => {
  const example = item([tier(60_000, 21, 6, 5), usual])
  example.history = example.history.map((point, index) => ({
    ...point, offers: index % 2 ? 9 : 6, units: index % 2 ? 11 : 7,
  }))
  assert.equal(marketLiquidity(example.history, now).grade, 'low')
  assert.equal(analyzeItem(example, market, profile, now), null)
})

test('застоявшееся предложение и низкая уверенность источника исключаются', () => {
  const example = item([tier(60_000, 21, 6, 5), usual])
  const stagnant = example.history.map(point => ({ ...point, offers: 200, units: 800 }))
  assert.equal(marketLiquidity(stagnant, now).grade, 'low')
  assert.equal(analyzeItem({ ...example, history: stagnant }, market, profile, now), null)
  assert.equal(analyzeItem({ ...example, lowConfidence: true }, market, profile, now), null)
  assert.equal(marketLiquidity(example.history.slice(-7), now), null)
})

function cycleHistory(oneOff = false) {
  return Array.from({ length: 84 }, (_, index) => {
    const time = now - (84 - index) * 2 * HOUR
    const moscowHour = (new Date(time).getUTCHours() + 3) % 24
    const isPeak = moscowHour >= 4 && moscowHour < 8 &&
      (!oneOff || time >= now - 24 * HOUR)
    return {
      time, price: isPeak ? 100_000 : 60_000,
      average: isPeak ? 105_000 : 61_000,
      units: index % 2 ? 520 : 450, offers: index % 2 ? 70 : 53,
    }
  })
}

test('повторяющийся утренний пик отделяется от единичного скачка', () => {
  const [peak] = recurringPricePeaks(cycleHistory(), now)
  assert.equal(peak.hour, 4)
  assert.equal(peak.price, 105_000)
  assert(peak.hits >= 5)
  assert.deepEqual(recurringPricePeaks(cycleHistory(true), now), [])
})

test('долгая сделка заполняет партию по текущим ценовым уровням и вычитает комиссию', () => {
  const example = {
    ...item([lots(60_000, 20, 20, 20, 20, 15, 15, 5), lots(62_000, 20, 20, 15, 15),
      lots(140_000, 300)]),
    history: cycleHistory(),
  }
  const [bulk] = analyzeItem(example, market, profile, now).signals.filter(signal => signal.type === 'bulk')
  assert.equal(bulk.peak.hour, 4)
  assert.equal(bulk.quantity, 180)
  assert.equal(bulk.buyLots, 10)
  assert.equal(bulk.available.units, 180)
  assert.equal(bulk.cost, 110 * 60_000 + 70 * 62_000)
  assert.equal(bulk.sellPrice, 102_900)
  assert.equal(bulk.profit, 180 * bulk.sellPrice - bulk.cost - bulk.fee)
  assert.equal(bulk.profitPerUnit, Math.round(bulk.profit / bulk.quantity))
  assert(bulk.cutoff >= 62_000 && bulk.cutoff < bulk.sellPrice)
})

test('малый объём лотов, недостаточный бюджет и лимит 5 исключают длинную сделку', () => {
  const example = { ...item([lots(60_000, 70, 50, 30), lots(140_000, 300)]), history: cycleHistory() }
  const cases = [
    [{ ...example, depth: [lots(60_000, 38, 30), lots(140_000, 300)] }, profile],
    [{ ...example, depth: [lots(60_000, ...Array(40).fill(5)), lots(140_000, 300)] }, profile],
    [{ ...example, depth: [lots(60_000, 150, 5), lots(140_000, 300)] }, profile],
    [example, { ...profile, bulkMinimum: 200 }],
    [example, { ...profile, bulkBudget: 5_000_000 }],
    [{ ...example, id: '5c05300686f7746dce784e5d' }, profile],
  ]
  for (const [stock, settings] of cases) {
    assert(!analyzeItem(stock, market, settings, now).signals.some(signal => signal.type === 'bulk'))
  }
})

test('минимум в рублях вычитается из цены продажи после комиссии', () => {
  const example = {
    ...item([lots(60_000, 70, 50, 30), lots(140_000, 300)]),
    history: cycleHistory(),
  }
  const [automatic] = analyzeItem(example, market, profile, now).signals.filter(signal => signal.type === 'bulk')
  const [selected] = analyzeItem(example, market, { ...profile, bulkMinProfit: 5_000 }, now)
    .signals.filter(signal => signal.type === 'bulk')
  const perUnitCeiling = Math.ceil(listingFee(example.basePrice, selected.sellPrice, 1000, rates, profile) / 1000)
  assert.equal(selected.cutoff, selected.sellPrice - perUnitCeiling - 5_000)
  assert(selected.cutoff < automatic.cutoff)
  assert(selected.profit >= 5_000 * selected.quantity)
})

test('сумма в рублях отсекает партию, которая проходит по автоматическому проценту', () => {
  const example = {
    ...item([lots(90_000, 70, 50, 30), lots(140_000, 300)]),
    history: cycleHistory(),
  }
  assert(analyzeItem(example, market, profile, now).signals.some(signal => signal.type === 'bulk'))
  assert(!analyzeItem(example, market, { ...profile, bulkMinProfit: 5_000 }, now)
    .signals.some(signal => signal.type === 'bulk'))
})

test('поиск заданной прибыли считает цену выхода по текущим лотам и вычитает комиссию', () => {
  const example = item([tier(55_000, 12, 4, 4), tier(85_000, 60, 8, 12), tier(90_000, 120, 20, 20)])
  const result = analyzeItem(example, market, profile, now)
  const { target } = result
  assert.equal(target.type, 'target')
  assert.equal(target.sellPrice, 84_999)
  assert.equal(target.quantity, 12)
  const roundedFee = Math.ceil(listingFee(example.basePrice, target.sellPrice, 1000, rates, profile) / 1000)
  assert.equal(target.cutoff, target.sellPrice - roundedFee - profile.targetProfit)
  assert(target.profit >= target.quantity * profile.targetProfit)
  assert.equal(target.ahead, 0)
  assert(!result.signals.some(signal => signal.type === 'target'))
  assert.equal(analyzeItem(example, market, { ...profile, targetProfit: 30_000 }, now).target, null)
})

test('поиск прибыли исключает отдельный дешёвый лот и переполненную очередь на продажу', () => {
  const exit = [tier(85_000, 60, 8, 12), tier(90_000, 120, 20, 20)]
  const oneLot = item([tier(55_000, 100, 1, 100), ...exit])
  const crowded = item([tier(55_000, 50, 5, 10), ...exit])
  const unsupported = item([tier(55_000, 12, 4, 4), tier(85_000, 1, 1, 1), tier(200_000, 120, 20, 20)])
  for (const example of [oneLot, crowded, unsupported]) {
    assert.equal(analyzeItem(example, market, profile, now).target, null)
  }
})

test('минимум 100 штук проверяет целые лоты, порог цены и бюджет крупной закупки', () => {
  const ordinaryOffers = [tier(85_000, 60, 8, 12), tier(90_000, 120, 20, 20)]
  const example = item([lots(55_000, 60, 55, 25), ...ordinaryOffers])
  const requested = { ...profile, targetMinQuantity: 100 }
  const { target } = analyzeItem(example, market, requested, now)
  assert.equal(target.quantity, 140)
  assert.equal(target.buyLots, 3)
  assert(target.highestBuyPrice <= target.cutoff)
  assert(target.profit >= target.quantity * requested.targetProfit)

  const onlyNinetyNine = item([lots(55_000, 60, 39), ...ordinaryOffers])
  const cases = [
    [onlyNinetyNine, requested],
    [example, { ...requested, bulkBudget: 5_000_000 }],
    [{ ...example, id: '5c05300686f7746dce784e5d' }, requested],
  ]
  for (const [stock, settings] of cases) {
    assert.equal(analyzeItem(stock, market, settings, now).target, null)
  }
})

test('конкуренция учитывает штуки по цене продажи и дешевле за вычетом закупки', () => {
  const example = item([lots(55_000, 4, 3, 3, 2), lots(84_999, 9),
    tier(85_000, 60, 8, 12), tier(90_000, 120, 20, 20)])
  const { target } = analyzeItem(example, market, profile, now)
  assert.equal(target.sellPrice, 84_999)
  assert.equal(target.quantity, 12)
  assert.equal(target.ahead, 9)
})
