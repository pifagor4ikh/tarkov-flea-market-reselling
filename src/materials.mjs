const STAPLES = new Set([
  'screw-nuts', 'bolts', 'pack-of-nails', 'pack-of-screws', 'a-pack-of-screws',
  'corrugated-hose', 'duct-tape', 'insulating-tape', 'bundle-of-wires',
  'power-cord', 'light-bulb', 'energy-saving-lamp',
])

export function collectMaterialUses(stations, recipes) {
  const uses = new Map()
  function record(requirement, group, source) {
    if (!requirement?.item || !(requirement.count > 0) ||
        requirement.attributes?.foundInRaid || requirement.attributes?.tool) return
    if (!uses.has(requirement.item)) uses.set(requirement.item, { stations: new Set(), crafts: new Set() })
    uses.get(requirement.item)[group].add(source)
  }
  for (const station of Object.values(stations ?? {})) {
    for (const level of station.levels ?? []) {
      for (const requirement of level.itemRequirements ?? []) record(requirement, 'stations', station.id)
    }
  }
  for (const recipe of recipes ?? []) {
    for (const requirement of recipe.requiredItems ?? []) record(requirement, 'crafts', recipe.id)
  }
  return uses
}

export function materialDemand(item, handbook, uses) {
  const stations = uses?.stations.size ?? 0
  const crafts = uses?.crafts.size ?? 0
  const staple = STAPLES.has(item.normalizedName)
  const building = (item.handbookCategories ?? []).some(id => handbook[id]?.normalizedName === 'building-materials')
  const material = staple || (item.types.includes('barter') && (building || stations >= 2 || crafts >= 3))
  return { material, staple, stations, crafts }
}

export function chooseScanCandidates(candidates, limit) {
  const priority = candidates.filter(item => item.demand.material).sort((a, b) => {
    const score = item => Math.log1p(item.price.listingCount) * 4 +
      Math.log1p(item.demand.stations) * 3 + Math.log1p(item.demand.crafts) * 2
    return Number(b.demand.staple) - Number(a.demand.staple) || score(b) - score(a)
  })
  const chosen = new Map(priority.slice(0, Math.ceil(limit * 0.75)).map(item => [item.tarkovId, item]))
  const byOffers = [...candidates].sort((a, b) => b.price.listingCount - a.price.listingCount)
  const byMovement = [...candidates].sort((a, b) =>
    Math.abs(b.sparkLine?.totalChange || 0) - Math.abs(a.sparkLine?.totalChange || 0))
  for (let index = 0; index < byOffers.length && chosen.size < limit; index++) {
    chosen.set(byOffers[index].tarkovId, byOffers[index])
    if (chosen.size < limit) chosen.set(byMovement[index].tarkovId, byMovement[index])
  }
  return [...chosen.values()]
}

export function marketRowAmount(row) {
  if (row.side === 'sell') return row.net
  return row.profitPerUnit ?? row.current ?? 0
}

export function compareMarketRows(a, b, order) {
  const rankA = a.rank ?? 0
  const rankB = b.rank ?? 0
  if (order === 'money') return marketRowAmount(b) - marketRowAmount(a)
  if (order === 'total') return (b.profit ?? 0) - (a.profit ?? 0)
  if (order === 'liquidity') {
    return (b.liquidity?.score ?? 0) - (a.liquidity?.score ?? 0) || rankB - rankA
  }
  if (order === 'competition') return (a.ahead ?? Infinity) - (b.ahead ?? Infinity) || rankB - rankA

  const materialA = Boolean(a.item.demand?.material)
  const materialB = Boolean(b.item.demand?.material)
  if (materialA !== materialB) return Number(materialB) - Number(materialA)
  if (!materialA) return rankB - rankA

  function score(row) {
    const { staple, stations, crafts } = row.item.demand
    return 3 * Number(staple) + 4 * Math.log1p(stations) + 3 * Math.log1p(crafts) +
      2 * Math.log1p(row.range.typicalOffers ?? 0) + Math.log1p(row.rank ?? 0)
  }
  return Number(b.side !== 'watch') - Number(a.side !== 'watch') || score(b) - score(a)
}
