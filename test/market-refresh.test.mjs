import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createMarketService } from '../src/market.mjs'

test('минутная проверка не скачивает каталог повторно и обновляет только изменившиеся предметы', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'tarkov-market-test-'))
  const originalNow = Date.now
  const originalFetch = globalThis.fetch
  const start = Date.UTC(2026, 11, 13, 18)
  let now = start
  let revision = 'revision-a'
  const ids = ['57347c77245977448d35f6e2', '57347c5b245977448d35f6e1']
  const catalogTimes = new Map(ids.map(id => [id, now]))
  const requests = []

  function record(id) {
    return {
      tarkovId: id, sellable: true, name: id,
      price: { listingCount: 20, minPrice: 15_000, updatedAt: new Date(catalogTimes.get(id)).toISOString() },
    }
  }

  globalThis.fetch = async url => {
    requests.push(url.pathname + url.search)
    let data
    if (url.pathname === '/api/fleaprice/items') {
      const limit = Number(url.searchParams.get('limit'))
      return Response.json({
        data: ids.slice(0, limit).map(record), meta: { total: ids.length, lastSync: revision },
      })
    } else if (url.pathname.startsWith('/api/fleaprice/item/')) {
      const id = url.pathname.split('/').at(-1)
      const entry = record(id)
      return Response.json({
        ...entry, meta: { game: 'eft' }, category: [], supplyPressure: [
          { price: 15_000, totalUnits: 30, offers: 3, offerCounts: [10, 10, 10] },
        ],
        priceHistory: [{
          timestamp: entry.price.updatedAt, minPrice: 15_000, volumeUnits: 30, listingCount: 3,
        }],
      })
    } else if (url.pathname === '/regular/items') {
      data = {
        fleaMarket: { sellOfferFeeRate: 0.05, sellRequirementFeeRate: 0.05, enabled: true, foundInRaidRequired: false },
        items: Object.fromEntries(ids.map(id => [id, { name: id, types: ['barter'], basePrice: 15_000 }])),
      }
    } else {
      data = url.pathname === '/regular/crafts' ? [] : {}
    }
    return Response.json({ data })
  }
  Date.now = () => now

  try {
    const market = createMarketService(temp, 12)
    async function ready() {
      for (let attempt = 0; attempt < 100; attempt++) {
        const response = await market('pvp')
        if (response.status !== 'loading') {
          assert.equal(response.status, 'ready')
          return response
        }
        await delay(5)
      }
      assert.fail('Market did not become ready')
    }

    const first = await ready()
    assert.equal(first.report.items.length, 2)
    assert.equal(first.checkedAt, start)
    assert.equal(requests.filter(path => path.startsWith('/api/fleaprice/item/')).length, 2)

    requests.length = 0
    now += 45_000
    const shared = await Promise.all([market('pvp'), market('pvp')])
    assert(shared.every(response => response.status === 'ready'))
    assert.deepEqual(requests, [])

    now += 15_000
    const unchanged = await ready()
    assert.equal(unchanged.checkedAt, now)
    assert.equal(unchanged.report.updatedAt, first.report.updatedAt)
    assert.deepEqual(requests, ['/api/fleaprice/items?game=eft&limit=1'])

    requests.length = 0
    now += 60_000
    revision = 'revision-b'
    catalogTimes.set(ids[0], now)
    const refreshed = await ready()
    assert.equal(refreshed.report.updatedAt, now)
    assert.deepEqual(requests, [
      '/api/fleaprice/items?game=eft&limit=1', '/api/fleaprice/items?game=eft&limit=500',
      '/api/fleaprice/item/' + ids[0] + '?game=eft',
    ])

    now += 4 * 60 * 60_000
    revision = 'maintenance'
    const archived = await ready()
    assert.equal(archived.report.archivedAt, refreshed.report.updatedAt)
    assert.deepEqual(archived.report.items, refreshed.report.items)

    now += 60_000
    revision = 'revision-c'
    for (const id of ids) catalogTimes.set(id, now)
    const resumed = await ready()
    assert.equal(resumed.report.archivedAt, undefined)
    assert.equal(resumed.report.items[0].observedAt, now)
  } finally {
    globalThis.fetch = originalFetch
    Date.now = originalNow
    for (const file of await readdir(temp)) await unlink(join(temp, file))
    await rmdir(temp)
  }
})
