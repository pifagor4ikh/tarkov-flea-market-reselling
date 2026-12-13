import { listingFee, MAX_QUOTE_AGE } from './analysis.mjs'

export function locks(row, profile) {
  const reasons = []
  if (!profile.max && (profile.levels[row.station] ?? 0) < row.level) reasons.push('Нужен ур. ' + row.level)
  if (row.taskUnlock && !profile.tasks[row.taskUnlock]) reasons.push('Задание «' + row.task + '»')
  return reasons
}

export function estimate(row, report, profile, now = Date.now()) {
  const prices = report?.craftPrices
  const output = prices?.[row.productItem.item]
  if (!output || output.level > profile.level) return null
  let oldest = output.time
  let cost = 0
  for (const input of row.requiredItems) {
    if (input.attributes.tool) continue
    const quote = prices[input.item]
    if (!quote || quote.level > profile.level) return null
    oldest = Math.min(oldest, quote.time)
    cost += quote.price * input.count
  }
  cost = Math.round(cost)
  if (!cost || !row.duration || now - oldest > 86400000) return null
  const fee = listingFee(output.base, output.price, row.productItem.count, report.rates, profile)
  if (fee === null) return null
  const revenue = output.price * row.productItem.count
  const profit = revenue - fee - cost
  return { cost, fee, revenue, profit, roi: profit * 100 / cost, hourly: Math.round(profit * 3600 / row.duration),
    oldest, archive: now - oldest > MAX_QUOTE_AGE }
}
