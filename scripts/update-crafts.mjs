import { writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'

async function load(path) {
  const response = await fetch('https://json.tarkov.dev/' + path, { signal: AbortSignal.timeout(20000) })
  if (!response.ok) throw new Error(path + ' HTTP ' + response.status)
  return (await response.json()).data
}

const modes = { pvp: 'regular', pve: 'pve', season: 'pvp-season' }
const [items, stations, areas] = await Promise.all(
  ['items_ru', 'hideout_ru', 'hideout'].map(file => load('regular/' + file)),
)
const names = {}
const levels = {}
const variants = new Map()
for (const [mode, path] of Object.entries(modes)) {
  const [rows, tasks] = await Promise.all([load(path + '/crafts'), load(path + '/tasks_ru')])
  assert(rows.length && new Set(rows.map(row => row.id)).size === rows.length)
  const included = rows.filter(row => !row.requiredQuestItems.length)
  for (const row of included) {
    const station = stations[areas[row.station].name]
    levels[row.station] = areas[row.station].levels.map(entry => entry.level)
    const task = row.taskUnlock ? tasks[row.taskUnlock + ' name'] : null
    assert(station && (!row.taskUnlock || task), row.id)
    for (const { item, count } of [row.productItem, ...row.requiredItems]) {
      const key = item + ' Name'
      names[item] = items[key]
      assert(names[item] && count > 0, item)
    }
    const recipe = { ...row, stationName: station, task }
    const key = JSON.stringify(recipe)
    if (!variants.has(key)) variants.set(key, { ...recipe, modes: [] })
    variants.get(key).modes.push(mode)
  }
  console.log(mode, included.length)
}
const recipes = [...variants.values()].sort((a,b) =>
  a.stationName.localeCompare(b.stationName, 'ru') || a.level - b.level ||
  names[a.productItem.item].localeCompare(names[b.productItem.item], 'ru'))
const catalog = { source: 'https://json.tarkov.dev/', updated: new Date().toISOString(), names, levels, recipes }
await writeFile(new URL('../public/crafts.json', import.meta.url), JSON.stringify(catalog, null, 2) + '\n')
