import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import pkg from '../package.json' with { type: 'json' }
import { MAX_QUOTE_AGE } from './analysis.mjs'
import craftData from '../public/crafts.json' with { type: 'json' }
import { chooseScanCandidates, collectMaterialUses, materialDemand } from './materials.mjs'

const MARKET = 'https://api.tarkov-stammtisch.de/'
const TARKOV = 'https://json.tarkov.dev/'
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const FULL_CHECK_INTERVAL = 10 * MINUTE
const DETAIL_REUSE_INTERVAL = 15 * MINUTE
const MODES = { pvp: 'regular', pve: 'pve', season: 'pvp-season' }
const FEEDS = { pvp: 'eft', pve: 'pve', season: 'season' }
const TYPES = new Set(['barter', 'keys', 'meds', 'provisions', 'injectors'])
const ID = /^[0-9a-f]{24}$/
const CACHE_VERSION = '-v5.json'

export const MODES_LABELS = { pvp: 'PvP', pve: 'PvE', season: 'PvP Season' }

async function getJSON(host, path) {
  const response = await fetch(new URL(path, host), {
    signal: AbortSignal.timeout(12_000),
    headers: { Accept: 'application/json', 'User-Agent': 'TarkovFleaMarketReselling/' + pkg.version },
  })
  if (!response.ok) throw new Error(new URL(path, host).pathname + ' HTTP ' + response.status)
  return response.json()
}

function timedCache(factory, ttl) {
  const entries = new Map()
  return async key => {
    const existing = entries.get(key)
    if (existing?.pending) return existing.pending
    if (existing && Date.now() - existing.updated < ttl) return existing.value
    const entry = {}
    entries.set(key, entry)
    entry.pending = factory(key)
    try {
      entry.value = await entry.pending
      entry.updated = Date.now()
      return entry.value
    } catch (error) {
      entries.delete(key)
      throw error
    } finally {
      entry.pending = null
    }
  }
}

const items = timedCache(async mode => {
  const { data } = await getJSON(TARKOV, MODES[mode] + '/items')
  if (!data?.items || !data.fleaMarket) throw new Error('Tarkov.dev: отсутствует каталог')
  const settings = data.fleaMarket
  const rates = { offer: settings.sellOfferFeeRate, requirement: settings.sellRequirementFeeRate }
  if (![rates.offer, rates.requirement].every(value => Number.isFinite(value) && value > 0)) {
    throw new Error('Tarkov.dev: отсутствуют ставки комиссии')
  }
  return {
    items: data.items,
    handbook: data.handbookCategories ?? {},
    minimumLevel: settings.minPlayerLevel ?? 0,
    enabled: settings.enabled === true,
    resellAllowed: settings.foundInRaidRequired === false,
    rates,
  }
}, 30 * MINUTE)

const translations = timedCache(async () => {
  const { data } = await getJSON(TARKOV, 'regular/items_ru')
  return data ?? {}
}, DAY)

const materialUses = timedCache(async mode => {
  const sources = await Promise.allSettled(['hideout', 'crafts'].map(path =>
    getJSON(TARKOV, MODES[mode] + '/' + path).then(result => result.data),
  ))
  for (const source of sources) {
    if (source.status === 'rejected') console.warn('Материалы ' + mode + ': ' + source.reason.message)
  }
  return collectMaterialUses(sources[0].value, sources[1].value)
}, 30 * MINUTE)

const seasonInfo = timedCache(async () => {
  try {
    const { data } = await getJSON(TARKOV, 'pvp-season/season')
    if (!Number.isFinite(data?.start) || !Number.isFinite(data?.end) || data.end <= data.start) {
      return { status: 'unknown' }
    }
    const now = Date.now()
    const active = now >= data.start && now < data.end
    return { status: active ? 'active' : 'inactive', start: data.start, end: data.end }
  } catch {
    return { status: 'unknown' }
  }
}, 5 * MINUTE)

export async function listModes() {
  const season = await seasonInfo('season')
  const modes = { pvp: MODES_LABELS.pvp, pve: MODES_LABELS.pve }
  if (season.status === 'active' && Date.now() < season.end) modes.season = MODES_LABELS.season
  return { modes, season }
}

async function pool(values, concurrency, callback) {
  const queue = values.entries()
  const results = new Array(values.length)
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    for (const [index, value] of queue) {
      try {
        results[index] = { value: await callback(value) }
      } catch (error) {
        results[index] = { error }
      }
    }
  }))
  return results
}

function fleaItemsPath(mode, limit) {
  return 'api/fleaprice/items?game=' + FEEDS[mode] + '&limit=' + limit
}

export function needsMarketScan(report, sourceRevision, now) {
  if (!report || now - report.updatedAt >= FULL_CHECK_INTERVAL) return true
  if (sourceRevision && sourceRevision !== report.sourceRevision) return true
  return Boolean((report.coverage.failed || report.coverage.missingPages) && now - report.updatedAt >= 2 * MINUTE)
}

async function fleaCatalog(mode) {
  const pageSize = 500
  const query = fleaItemsPath(mode, pageSize)
  const first = await getJSON(MARKET, query)
  if (!Array.isArray(first.data) || !Number.isSafeInteger(first.meta?.total)) {
    throw new Error('Tarkovstammtisch: отсутствует список цен')
  }
  const offsets = Array.from({
    length: Math.max(0, Math.min(20, Math.ceil(first.meta.total / pageSize)) - 1),
  }, (_, index) => (index + 1) * pageSize)
  const pages = await pool(offsets, 3, offset => getJSON(MARKET, query + '&offset=' + offset))
  const validPages = pages.filter(page => Array.isArray(page.value?.data))
  return {
    entries: [...first.data, ...validPages.flatMap(page => page.value.data)],
    missingPages: pages.length - validPages.length,
    sourceRevision: first.meta.lastSync ?? null,
  }
}

function selectCandidates(entries, metadata, uses, limit, now, seasonStart) {
  const candidates = new Map()
  for (const entry of entries) {
    const id = entry.tarkovId
    const price = entry.price
    const observed = Date.parse(price?.updatedAt)
    const item = metadata.items[id]
    if (!ID.test(id) || !entry.sellable || entry.isStale || entry.isLowConfidence || !item?.types ||
      item.types.includes('noFlea') || !item.types.some(type => TYPES.has(type)) ||
      !(item.basePrice > 0) || !(price?.minPrice > 0) || price.listingCount < 3 ||
      !Number.isFinite(observed) || observed < seasonStart ||
      now - observed > MAX_QUOTE_AGE || observed > now + MINUTE) continue
    candidates.set(id, { ...entry, demand: materialDemand(item, metadata.handbook, uses.get(id)) })
  }

  return { candidates: chooseScanCandidates([...candidates.values()], limit), eligible: candidates.size }
}

function formatDepth(raw) {
  return raw.filter(tier => Number.isSafeInteger(tier.price) && tier.price > 0 &&
    Number.isSafeInteger(tier.totalUnits) && Number.isSafeInteger(tier.offers) &&
    tier.totalUnits >= tier.offers && tier.offers > 0).map(tier => {
    const counts = Array.isArray(tier.offerCounts) ? tier.offerCounts : []
    const reliable = counts.length === tier.offers &&
      counts.every(count => Number.isSafeInteger(count) && count > 0) &&
      counts.reduce((total, count) => total + count, 0) === tier.totalUnits
    const largestLot = reliable ? Math.max(...counts) : tier.totalUnits - tier.offers + 1
    const lotSizes = reliable ? counts : tier.offers === 1 ? [tier.totalUnits] : null
    return { price: tier.price, units: tier.totalUnits, offers: tier.offers, largestLot, lotSizes }
  }).sort((a, b) => a.price - b.price)
}

async function readItem(mode, entry, base, localized, minimumLevel, seasonStart) {
  const data = await getJSON(MARKET, 'api/fleaprice/item/' + entry.tarkovId + '?game=' + FEEDS[mode])
  const observedAt = Date.parse(data.price?.updatedAt)
  const now = Date.now()
  if (data.tarkovId !== entry.tarkovId || data.meta?.game !== FEEDS[mode] || !data.sellable ||
      data.price?.isStale || !Number.isFinite(observedAt) || observedAt < seasonStart ||
      now - observedAt > MAX_QUOTE_AGE || observedAt > now + MINUTE) return null
  if (!Array.isArray(data.priceHistory) || !Array.isArray(data.supplyPressure)) {
    throw new Error('Tarkovstammtisch: отсутствует глубина или история')
  }

  const depth = formatDepth(data.supplyPressure)
  const historyByTime = new Map()
  for (const sample of data.priceHistory) {
    const time = Date.parse(sample.timestamp)
    if (time >= Math.max(seasonStart, observedAt - 7 * DAY) && time <= observedAt) {
      historyByTime.set(time, {
        time, price: sample.minPrice, average: sample.avgPrice, units: sample.volumeUnits, offers: sample.listingCount,
      })
    }
  }
  const history = [...historyByTime.values()].sort((a, b) => a.time - b.time)
  if (!depth.length || !history.length) return null
  const category = data.category?.at(-1)?.name ?? ''
  const slug = /^[a-z0-9-]+$/.test(base.normalizedName) ? base.normalizedName : ''
  return {
    id: entry.tarkovId,
    name: localized[base.name] || data.name || entry.name,
    english: data.name || entry.name,
    category,
    demand: entry.demand,
    icon: typeof base.iconLink === 'string' && base.iconLink.startsWith('https://assets.tarkov.dev/')
      ? base.iconLink : null,
    catalogObservedAt: entry.price.updatedAt,
    detailsCheckedAt: now,
    basePrice: base.basePrice,
    level: Math.max(minimumLevel, data.fleaLevelRequirement ?? 0, base.minLevelForFlea ?? 0),
    link: slug ? 'https://tarkov.dev/item/' + slug : null,
    lowConfidence: Boolean(data.price.isLowConfidence),
    observedAt, depth, history,
  }
}

export function createMarketService(directory, scanLimit) {
  const states = new Map()
  const loadState = timedCache(async mode => {
    const record = { report: null, scan: null, startedAt: 0, checkedAt: 0, error: null, done: 0, total: 0 }
    try {
      const file = JSON.parse(await readFile(join(directory, mode + CACHE_VERSION), 'utf8'))
      if (file.mode === mode && Array.isArray(file.items) && Number.isFinite(file.updatedAt)) {
        record.report = file
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('Кэш ' + mode + ': ' + error.message)
    }
    states.set(mode, record)
    return record
  }, Infinity)

  async function checkMarket(mode, record, season) {
    const probe = await getJSON(MARKET, fleaItemsPath(mode, 1)).catch(error => {
      if (record.report && !needsMarketScan(record.report, null, Date.now())) throw error
      return null
    })
    const sourceRevision = probe?.meta?.lastSync ?? null
    if (!record.report?.craftPrices || needsMarketScan(record.report, sourceRevision, Date.now())) await scan(mode, record, season, sourceRevision)
    record.checkedAt = Date.now()
  }

  async function scan(mode, record, season, sourceRevision) {
    const seasonStart = season?.start ?? 0
    const [metadata, localized, catalog, uses] = await Promise.all([
      items(mode),
      translations('ru').catch(error => {
        console.warn('Перевод: ' + error.message)
        return {}
      }),
      fleaCatalog(mode),
      materialUses(mode),
    ])
    if (!metadata.enabled) throw new Error('Барахолка в этом режиме отключена источником')
    const result = selectCandidates(catalog.entries, metadata, uses, scanLimit, Date.now(), seasonStart)
    record.total = result.candidates.length

    const previous = new Map((record.report?.items ?? []).map(item => [item.id, item]))
    const details = await pool(result.candidates, 5, async entry => {
      try {
        const previousItem = previous.get(entry.tarkovId)
        const now = Date.now()
        if (previousItem && previousItem.catalogObservedAt === entry.price.updatedAt &&
          now - previousItem.observedAt <= MAX_QUOTE_AGE &&
          now - previousItem.detailsCheckedAt < DETAIL_REUSE_INTERVAL) {
          return { ...previousItem, demand: entry.demand }
        }
        return await readItem(
          mode, entry, metadata.items[entry.tarkovId], localized, metadata.minimumLevel, seasonStart,
        )
      } finally {
        record.done++
      }
    })
    const errors = details.filter(detail => detail.error)
    if (details.length && errors.length === details.length) throw errors[0].error

    const craftPrices = {}
    for (const entry of catalog.entries) {
      const id = entry.tarkovId
      const base = metadata.items[id]
      const time = Date.parse(entry.price?.updatedAt)
      if (!Object.hasOwn(craftData.names, id) || !entry.sellable || entry.isStale || entry.isLowConfidence ||
          !base || base.types?.includes('noFlea') || !(entry.price?.minPrice > 0) ||
          !(entry.price.listingCount > 0) || !(time >= seasonStart && time <= Date.now() + MINUTE)) continue
      craftPrices[id] = { price: entry.price.minPrice, time, base: base.basePrice,
        level: Math.max(metadata.minimumLevel, entry.fleaLevelRequirement ?? 0, base.minLevelForFlea ?? 0) }
    }
    let report = {
      latestQuote: catalog.entries.reduce((latest, item) => {
        const time = Date.parse(item.price?.updatedAt)
        return time > latest && time <= Date.now() + MINUTE ? time : latest
      }, 0),
      craftPrices,
      mode,
      updatedAt: Date.now(),
      sourceRevision: catalog.sourceRevision ?? sourceRevision,
      seasonStart,
      rates: metadata.rates,
      resellAllowed: metadata.resellAllowed,
      coverage: {
        eligible: result.eligible,
        scanned: result.candidates.length,
        materials: result.candidates.filter(entry => entry.demand.material).length,
        failed: errors.length,
        missingPages: catalog.missingPages,
      },
      items: details.flatMap(detail => detail.value ? [detail.value] : []),
    }

    // An empty catalog during maintenance must not erase the last price history.
    if (!report.items.length && record.report?.items.length) {
      report = {
        ...record.report,
        craftPrices,
        rates: metadata.rates,
        archivedAt: record.report.archivedAt ?? record.report.updatedAt,
        updatedAt: report.updatedAt,
        sourceRevision: report.sourceRevision,
      }
    }
    record.report = report
    try {
      await mkdir(directory, { recursive: true })
      const target = join(directory, mode + CACHE_VERSION)
      const temp = target + '-' + process.pid + '.tmp'
      await writeFile(temp, JSON.stringify(report), 'utf8')
      await rename(temp, target)
    } catch (error) {
      console.warn('Запись кэша ' + mode + ': ' + error.message)
    }
  }

  return async mode => {
    if (!Object.hasOwn(MODES, mode)) return { status: 'invalid' }
    const season = mode === 'season' ? await seasonInfo('season') : null
    if (season && (season.status !== 'active' || Date.now() >= season.end)) {
      return { status: 'unavailable', season }
    }

    const record = states.get(mode) ?? await loadState(mode)
    if (season && record.report && record.report.seasonStart !== season.start) record.report = null
    const now = Date.now()
    if (!record.scan && now - record.startedAt >= MINUTE) {
      record.startedAt = now
      record.done = 0
      record.total = 0
      record.error = null
      record.scan = checkMarket(mode, record, season).catch(error => {
        record.error = 'Обновление рынка не удалось. Проверьте подключение и повторите через минуту.'
        console.error(mode + ': ' + error.message)
      }).finally(() => { record.scan = null })
    }
    const status = record.scan ? 'loading' : record.error ? 'error' : 'ready'
    return {
      status,
      progress: { done: record.done, total: record.total },
      checkedAt: record.checkedAt,
      error: record.error,
      report: record.report,
    }
  }
}
