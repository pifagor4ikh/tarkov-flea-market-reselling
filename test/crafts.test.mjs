import test from 'node:test'
import assert from 'node:assert/strict'
import catalog from '../public/crafts.json' with { type: 'json' }
import { estimate, locks } from '../src/crafts.mjs'
import { DEFAULT_PROFILE, listingFee } from '../src/analysis.mjs'

test('Все варианты крафтов однозначны внутри режима и имеют русские названия результатов', () => {
  for (const mode of ['pvp', 'pve', 'season']) {
    const rows = catalog.recipes.filter(r => r.modes.includes(mode))
    assert.ok(rows.length > 0)
    assert.equal(new Set(rows.map(r => r.id)).size, rows.length)
    for (const r of rows) {
      assert.equal(r.requiredQuestItems.length, 0)
      assert.ok(catalog.levels[r.station].includes(r.level))
      assert.ok(catalog.names[r.productItem.item])
      if (r.taskUnlock) assert.ok(r.task)
    }
  }
})

test('Доступность зависит от уровня станции и задания, издание даёт только подсказку', () => {
  const row = { station: 's', level: 2, taskUnlock: 't', task: 'Тест',
    gameEditions: ['e'] }
  const profile = { max: true, levels: { s: 1 }, tasks: {} }
  assert.deepEqual(locks(row, profile), ['Задание «Тест»'])
  profile.tasks.t = true
  assert.deepEqual(locks(row, profile), [])
  profile.max = false
  assert.equal(locks(row, profile).length, 1)
  profile.levels.s = 2
  assert.deepEqual(locks(row, profile), [])
})

test('Расчёт партии учитывает комиссию, дробный расход и возврат инструментов', () => {
  const now = Date.now()
  const row = { duration: 1800, requiredQuestItems: [], productItem: { item: 'out', count: 2 },
    requiredItems: [{ item: 'tool', attributes: { tool: true }, count: 1 },
      { item: 'in', count: 0.66, attributes: {} }] }
  const report = { rates: { offer: 0.03, requirement: 0.04 }, craftPrices: {
    in: { price: 1000, time: now, level: 1 }, out: { price: 800, base: 700, time: now, level: 1 },
  } }
  const calc = () => estimate(row, report, DEFAULT_PROFILE, now)
  const profit = 1600 - 660 - listingFee(700, 800, 2, report.rates, DEFAULT_PROFILE)
  assert.equal(calc().profit, profit)
  assert.equal(calc().hourly, profit * 2)
  assert.equal(calc().roi, profit * 100 / 660)
  assert.equal(calc().archive, false)
  report.craftPrices.in.time -= 14400000
  assert.equal(calc().archive, true)
  report.craftPrices.in.time -= 86400000
  assert.equal(calc(), null)
  delete report.craftPrices.in
  assert.equal(calc(), null)
})
