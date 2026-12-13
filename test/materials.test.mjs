import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chooseScanCandidates, collectMaterialUses, compareMarketRows, materialDemand } from '../src/materials.mjs'

const nuts = { normalizedName: 'screw-nuts', types: ['barter'] }
const rareKey = { normalizedName: 'rare-key', types: ['keys'] }

test('считает разные станции и рецепты для материалов с барахолки', () => {
  const part = { item: 'nuts', count: 5 }
  const station = (id, requirements) => ({ id, levels: [{ itemRequirements: requirements }] })
  const uses = collectMaterialUses({
    bench: station('bench', [part, part]),
    gym: station('gym', [part]),
    blocked: station('blocked', [{ ...part, attributes: { foundInRaid: true } }]),
  }, [
    { id: 'tool', requiredItems: [{ ...part, attributes: { tool: true } }] },
    { id: 'craft', requiredItems: [part, part] },
  ])
  assert.deepEqual(materialDemand(nuts, {}, uses.get('nuts')), {
    material: true, staple: true, stations: 2, crafts: 1,
  })
  assert.equal(materialDemand(rareKey, {}, uses.get('nuts')).material, false)
  assert.equal(materialDemand({ ...nuts, normalizedName: 'new-material' }, {}, uses.get('nuts')).material, true)
})

test('сканирует гайки и строительные материалы раньше скачка редкого ключа', () => {
  const handbook = { construction: { normalizedName: 'building-materials' } }
  const screw = { ...nuts, normalizedName: 'construction-part', handbookCategories: ['construction'] }
  const keyEntry = { tarkovId: 'key', price: { listingCount: 400 }, sparkLine: { totalChange: 800 },
    demand: materialDemand(rareKey, {}, null) }
  const nutEntry = { tarkovId: 'nuts', price: { listingCount: 20 }, demand: materialDemand(nuts, {}, null) }
  const screwEntry = { tarkovId: 'part', price: { listingCount: 30 }, demand: materialDemand(screw, handbook, null) }

  assert.deepEqual(chooseScanCandidates([keyEntry, nutEntry, screwEntry], 2).map(row => row.tarkovId), ['nuts', 'part'])
  assert.equal(chooseScanCandidates([keyEntry, nutEntry, screwEntry], 3).length, 3)
})

test('обычная выдача ставит ходовой материал перед дорогим ключом, сохраняя сортировку по прибыли', () => {
  const row = (item, rank) => ({
    side: 'buy', item: { demand: materialDemand(item, {}, null) },
    range: { typicalOffers: 35 }, profitPerUnit: rank, rank,
  })
  const key = row(rareKey, 300_000)
  const part = row(nuts, 5_000)
  const watch = { ...part, side: 'watch', rank: undefined }

  assert.deepEqual([key, watch, part].sort((a, b) => compareMarketRows(a, b, 'rank')), [part, watch, key])
  assert.deepEqual([key, part].sort((a, b) => compareMarketRows(a, b, 'money')), [key, part])
})

test('сортировка продаж по сумме сравнивает чистую выручку за штуку', () => {
  const cheaper = { side: 'sell', net: 30_000, extra: 300_000 }
  const dearer = { side: 'sell', net: 45_000, extra: 15_000 }
  assert.deepEqual([cheaper, dearer].sort((a, b) => compareMarketRows(a, b, 'money')), [dearer, cheaper])
})

test('сортировка по ликвидности важнее денежной суммы', () => {
  const slow = { side: 'sell', net: 500_000, rank: 100_000, liquidity: { score: 2 } }
  const active = { side: 'sell', net: 30_000, rank: 5_000, liquidity: { score: 5 } }
  assert.deepEqual([slow, active].sort((a, b) => compareMarketRows(a, b, 'liquidity')), [active, slow])
})

test('сортировка покупок по сумме сравнивает прибыль с одной штуки', () => {
  const larger = { side: 'buy', profit: 30_000, profitPerUnit: 1_500, perSlot: 30_000 }
  const richer = { side: 'buy', profit: 12_000, profitPerUnit: 4_000, perSlot: 12_000 }
  assert.deepEqual([larger, richer].sort((a, b) => compareMarketRows(a, b, 'money')), [richer, larger])
})
