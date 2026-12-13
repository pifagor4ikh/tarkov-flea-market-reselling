import { analyzeItem, weeklyRange, marketLiquidity, BULK_MINIMUM, BULK_LOT_MINIMUM, DEFAULT_PROFILE, listingLimit, MAX_QUOTE_AGE } from './analysis.mjs'
import { compareMarketRows, marketRowAmount } from './materials.mjs'
import { locks, estimate } from './crafts.mjs'

const $ = selector => document.querySelector(selector)
const number = new Intl.NumberFormat('ru-RU')
const date = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' })
const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' })
const dateTime = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const money = value => number.format(value) + ' ₽'
const qty = value => number.format(value) + ' шт.'
const labels = {
  dip: 'Глубокая просадка',
  range: 'Нижняя граница',
  rise: 'Рост выше диапазона',
  'range-sell': 'Верхняя граница',
  bulk: 'По историческим пикам',
  target: 'По текущим ценам',
}

function saved(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem('tarkov-resell:' + key)) ?? fallback
  } catch {
    return fallback
  }
}

function persist(key, value) {
  try {
    localStorage.setItem('tarkov-resell:' + key, JSON.stringify(value))
  } catch {
    // The settings remain available in memory when browser storage is disabled.
  }
}

const profiles = saved('profiles', {})
let currentMode = 'pvp'

function marketProfile() {
  const savedProfile = profiles[currentMode] ?? {}
  return Object.fromEntries(Object.entries(DEFAULT_PROFILE).map(([key, defaultValue]) =>
    [key, savedProfile[key] ?? defaultValue],
  ))
}
const favorites = new Set(saved('favorites', []))
const favoriteCrafts = new Set(saved('favorite-crafts', []))
const modal = $('#item-dialog')
const narrow = matchMedia('(max-width: 930px)')
let favoritesOnly = false
let chartDays = 7
let archive = false
let catalog = []
let filter = 'all'
const strategy = $('#buy-strategy')
const usePeaks = $('#use-peaks')
const profitInput = $('#target-profit')
const quantityInput = $('#target-min-quantity')
const selectedStrategy = () => strategy.value === 'quick' ? 'quick' : usePeaks.checked ? 'bulk' : 'target'
const buyMode = () => filter === 'buy' ? selectedStrategy() : null
const dealFields = [
  [profitInput, () => usePeaks.checked ? 'bulkMinProfit' : 'targetProfit'],
  [quantityInput, () => usePeaks.checked ? 'bulkMinimum' : 'targetMinQuantity'],
]
let selected = null
let visibleRows = 14
let report = null
let apiStatus = 'loading'
let statusMessage = 'Подключение к источнику цен…'
let signals = []
let targets = []

let requestVersion = 0
let pollTimer = null
let cleanupChart = null
let detailKey = null
let nextExpiry = Infinity
const DAY = 86_400_000
const CHECK_INTERVAL = 60_000
let activeModes = { pvp: 'PvP', pve: 'PvE' }

function element(tag, value, className) {
  const node = document.createElement(tag)
  if (value !== undefined) node.textContent = value
  if (className) node.className = className
  return node
}

function itemThumb(item) {
  const img = element('img', undefined, 'item-thumb')
  img.src = item.icon ?? 'https://assets.tarkov.dev/' + item.id + '-icon.webp'
  img.alt = ''
  img.loading = 'lazy'
  img.decoding = 'async'
  img.addEventListener('error', () => img.remove(), { once: true })
  return img
}

async function fetchJSON(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(17_000) })
  if (!response.ok) throw new Error('HTTP ' + response.status)
  return response.json()
}

function staleSource() {
  return report && !report.items.length && report.latestQuote && Date.now() - report.latestQuote > MAX_QUOTE_AGE
}

function updateStatus() {
  $('#statusline').dataset.status = archive ? 'archive' : apiStatus
  const snapshot = report?.archivedAt ?? report?.updatedAt
  $('#coverage').textContent = report ? 'Проверено предметов: ' + number.format(report.coverage.scanned) : ''
  $('#coverage').title = report ? 'Материалов: ' + number.format(report.coverage.materials) : ''
  const archiveState = apiStatus === 'loading' ? 'Проверяем цены…'
    : apiStatus === 'error' ? 'Не удалось обновить цены' : 'Нет свежих цен'
  const archiveText = archive && snapshot ? 'Архив от ' + dateTime.format(snapshot) + ' · ' + archiveState : ''
  $('#status').title = archive ? statusMessage : ''
  $('#refresh').setAttribute('aria-busy', String(apiStatus === 'loading'))
  $('#status').textContent = apiStatus === 'ready' && staleSource()
    ? 'Последние цены от ' + dateTime.format(report.latestQuote) : archiveText || statusMessage
  $('#refresh').disabled = apiStatus === 'loading'
}

function updateModeButtons() {
  for (const button of $('#modes').querySelectorAll('button')) {
    button.hidden = !Object.hasOwn(activeModes, button.dataset.mode)
    button.setAttribute('aria-pressed', String(currentMode === button.dataset.mode))
  }
}

async function refreshModes() {
  try {
    const { modes } = await fetchJSON('/api/modes')
    activeModes = modes
    if (!Object.hasOwn(activeModes, currentMode)) {
      changeMode('pvp')
    }
    updateModeButtons()
  } catch {
    updateModeButtons()
  }
}

function schedulePoll(ms, version) {
  clearTimeout(pollTimer)
  pollTimer = setTimeout(() => {
    if (version === requestVersion) poll(version)
  }, ms)
}

async function poll(version) {
  const mode = currentMode
  try {
    const since = report?.updatedAt ? '&since=' + report.updatedAt : ''
    const response = await fetchJSON('/api/market?mode=' + mode + since)
    if (version !== requestVersion) return
    if (response.status === 'unavailable' && mode === 'season') {
      delete activeModes.season
      changeMode('pvp')
      return
    }
    const previousStatus = apiStatus
    const changed = !response.unchanged && response.report?.updatedAt !== report?.updatedAt
    if (!response.unchanged) report = response.report
    apiStatus = response.status
    if (apiStatus === 'loading') {
      const { total, done } = response.progress
      statusMessage = total
        ? 'Проверяем глубину лотов: ' + done + ' из ' + total + '…'
        : report ? 'Проверяем, появились ли свежие цены…' : 'Загружаем цены и правила рынка…'
      schedulePoll(850, version)
    } else if (apiStatus === 'error') {
      statusMessage = response.error + (report ? ' Показан предыдущий снимок.' : '')
      schedulePoll(CHECK_INTERVAL, version)
    } else if (report) {
      statusMessage = 'Снимок от ' + clock.format(report.updatedAt)
      if (response.checkedAt) statusMessage += ' · проверено в ' + clock.format(response.checkedAt)
      if (report.coverage.failed || report.coverage.missingPages) statusMessage += ' · данные получены частично'
      if (!report.resellAllowed) statusMessage += ' · режим требует «Найдено в рейде» для продажи'
      schedulePoll(CHECK_INTERVAL, version)
    }
    updateStatus()
    if (changed || (!report && apiStatus !== previousStatus) || Date.now() >= nextExpiry) renderSignals(true)
  } catch {
    if (version !== requestVersion) return
    apiStatus = 'error'
    statusMessage = 'Локальный сервер недоступен. Повторяем подключение…'
    updateStatus()
    renderSignals(true)
    schedulePoll(30_000, version)
  }
}

function changeMode(mode) {
  currentMode = mode
  persist('mode', mode)
  report = null
  selected = null
  visibleRows = 14
  apiStatus = 'loading'
  statusMessage = 'Загружаем рынок ' + activeModes[mode] + '…'
  clearTimeout(pollTimer)
  updateModeButtons()
  renderSignals(true)
  poll(++requestVersion)
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const use = document.createElementNS(svg.namespaceURI, 'use')
  use.setAttribute('href', '#' + name)
  svg.setAttribute('aria-hidden', 'true')
  svg.append(use)
  return svg
}

function liquidityLabel(liquidity) {
  return liquidity.grade === 'high' ? 'Высокая' : liquidity.grade === 'medium' ? 'Средняя' : 'Низкая'
}

function signalKey(signal) {
  return signal.item.id + ':' + signal.type
}

function recalculateRows() {
  const profile = marketProfile()
  signals = []
  targets = []
  catalog = []
  nextExpiry = Infinity
  const now = Date.now()
  const items = report?.items ?? []
  archive = Boolean(items.length && (report.archivedAt ||
    items.every(item => now > item.observedAt + MAX_QUOTE_AGE)))
  for (const item of items) {
    if (archive) {
      // Only display observed prices in archive mode. Never compute trades on expired quotes.
      const range = weeklyRange(item.history, item.observedAt, report.seasonStart)
      if (!range || item.lowConfidence || item.level > profile.level) continue
      const liquidity = marketLiquidity(range.history, item.observedAt)
      if (liquidity) catalog.push({
        item, range, liquidity, current: range.history.at(-1).price, side: 'archive', type: 'archive',
      })
      continue
    }
    const expiresAt = item.observedAt + MAX_QUOTE_AGE + 1
    if (expiresAt > now) nextExpiry = Math.min(nextExpiry, expiresAt)
    const analysis = analyzeItem(item, report, profile, now)
    if (!analysis) continue
    signals.push(...analysis.signals)
    if (analysis.target) targets.push(analysis.target)
    const buy = analysis.signals.find(signal => signal.type === 'bulk') ??
      analysis.signals.find(signal => signal.side === 'buy')
    catalog.push(buy ?? {
      ...analysis, peak: analysis.peaks[0], type: 'watch', side: 'watch', ...listingLimit(item.id),
    })
  }
  detailKey = null
  updateStatus()
}

function getLists(query) {
  const include = row => (!favoritesOnly || favorites.has(row.item.id)) &&
    (row.item.name + ' ' + row.item.english).toLocaleLowerCase('ru').includes(query)
  const trades = signals.filter(include)
  const items = catalog.filter(include)
  const all = archive ? items : [...trades]
  if ((favoritesOnly || query) && !archive) {
    // Search and favorites also include monitored items without current signals.
    const trading = new Set(trades.map(trade => trade.item.id))
    for (const row of items) if (!trading.has(row.item.id)) all.push(row)
  }
  const mode = selectedStrategy()
  const buy = mode === 'target' ? targets.filter(include)
    : trades.filter(row => row.side === 'buy' &&
      (mode === 'bulk' ? row.type === 'bulk' : row.type !== 'bulk'))
  return { all, buy, sell: trades.filter(row => row.side === 'sell') }
}

function updateFavoriteCounts() {
  const count = favorites.size + favoriteCrafts.size
  $('#saved-count').hidden = !count
  $('#saved-count').textContent = count
  $('#item-total').textContent = favorites.size
  $('#craft-total').textContent = favoriteCrafts.size
}

function updateControls(lists) {
  const profile = marketProfile()
  $('#page-title').textContent = favoritesOnly ? 'Избранное' : !$('#crafts').hidden ? 'Крафты убежища' : 'Радар барахолки'
  updateFavoriteCounts()
  $('#filters [data-filter=all] span').textContent = archive || favoritesOnly || $('#search').value.trim() ? 'Все предметы' : 'Все сигналы'
  for (const button of document.querySelectorAll('#filters button')) {
    button.setAttribute('aria-pressed', String(filter === button.dataset.filter))
    button.querySelector('small').textContent = report ? lists[button.dataset.filter].length : '—'
  }
  $('.limits').hidden = filter !== 'buy'
  const picking = filter === 'buy' && strategy.value === 'target'
  const peaks = usePeaks.checked
  usePeaks.closest('label').hidden = !picking
  profitInput.required = !peaks
  profitInput.placeholder = peaks ? 'Авто 1%' : ''
  quantityInput.min = peaks ? BULK_MINIMUM : 1
  quantityInput.max = peaks ? profile.bulkQuantity : 1000
  for (const [input, profileKey] of dealFields) {
    input.closest('label').hidden = !picking
    if (document.activeElement !== input) input.value = profile[profileKey()] ?? ''
  }
  const note = $('#target-budget-note')
  note.hidden = !picking || (!peaks && profile.targetMinQuantity <= profile.quantity)
  note.textContent = peaks
    ? 'Партия от ' + BULK_MINIMUM + ' до ' + qty(profile.bulkQuantity) + ' · Бюджет ' + money(profile.bulkBudget) + '. Без суммы прибыли — от 1%.'
    : 'Для этой партии применяется бюджет крупной закупки ' + money(profile.bulkBudget) + '.'
  const sort = $('#sort')
  sort.querySelector('[value=money]').textContent = archive ? 'По цене' : filter === 'sell' ? 'По выручке за шт.'
    : filter === 'buy' ? 'По прибыли за шт.' : 'По сумме за шт.'
  sort.querySelector('[value=total]').hidden = buyMode() !== 'bulk'
  sort.querySelector('[value=competition]').hidden = archive
  if (archive && sort.value === 'competition') sort.value = 'rank'
  $('#price-label').textContent = archive ? 'Мин. цена' : ['bulk', 'target'].includes(buyMode()) ? 'Брать до' : 'Цена'
  $('#result-label').textContent = archive ? 'К медиане' : buyMode() === 'bulk' ? 'За партию' : 'За штуку'
}

function emptyList(query) {
  const profile = marketProfile()
  const empty = element('div', undefined, 'empty')
  let heading = 'Сигналов пока нет'
  let description = 'Список обновится автоматически, когда появятся подходящие лоты.'
  let action
  if (!report && apiStatus === 'loading') {
    heading = 'Загружаем рынок'
    description = 'Собираем цены и объёмы лотов. При первом запуске это может занять несколько минут.'
  } else if (!report && apiStatus === 'error') {
    heading = 'Не удалось получить цены'
    description = 'Проверьте подключение и нажмите «Обновить».'
  } else if (staleSource()) {
    heading = 'Свежих цен пока нет'
    description = 'Котировки старше трёх часов. Возможно, идут технические работы. Радар проверит цены снова через минуту.'
  } else if (favoritesOnly && !favorites.size) {
    heading = 'В избранном пока пусто'
    description = 'Нажмите звезду рядом с предметом, чтобы следить за его ценой.'
    action = ['Открыть радар', () => $('[data-view=radar]').click()]
  } else if (query) {
    heading = 'Ничего не найдено'
    description = 'Попробуйте часть названия на русском или английском или выберите другую вкладку.'
    action = ['Очистить поиск', () => { $('#search').value = ''; renderSignals() }]
  } else if (archive && filter !== 'all') {
    heading = 'Нет свежих цен'
    description = 'Сигналы появятся после обновления рынка. Пока можно посмотреть историю цен.'
    action = ['Открыть историю', () => $('[data-filter=all]').click()]
  } else if (favoritesOnly && filter === 'all') {
    heading = 'Нет данных по избранному'
    description = 'Сохранённые предметы появятся, когда попадут в выборку этого режима.'
  } else if (buyMode() === 'target') {
    heading = 'Нет сделок с такой прибылью'
    description = 'Попробуйте уменьшить количество или прибыль за штуку.'
  } else if (buyMode() === 'bulk') {
    heading = 'Крупных закупок пока нет'
    description = 'Ищем партии от ' + qty(profile.bulkMinimum) + ' с повторяющимися пиками цены. Проверьте бюджет и порог прибыли.'
    action = ['Настроить закупку', () => $('#settings-button').click()]
  } else if (!catalog.length) {
    heading = 'Нет подходящих предметов'
    description = 'Проверьте уровень персонажа в настройках или дождитесь свежих цен.'
  }
  empty.append(icon(query ? 'magnifier' : 'radar'), element('strong', heading), element('p', description))
  if (action) {
    const button = element('button', action[0], 'button secondary')
    button.addEventListener('click', action[1])
    empty.append(button)
  }
  return empty
}

const percent = new Intl.NumberFormat('ru-RU', { style: 'percent', maximumFractionDigits: 1, signDisplay: 'exceptZero' })
const relative = row => row.current / row.range.center - 1
function sparkline(range) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const line = document.createElementNS(svg.namespaceURI, 'path')
  const values = range.history.map(point => point.price)
  const min = Math.min(...values)
  const span = Math.max(...values) - min || 1
  const first = range.history.at(-1).time - 7 * DAY
  const path = range.history.map(({ price, time }, index, points) => {
    const start = !index || time - points[index - 1].time > DAY / 2
    return (start ? 'M' : 'L') + ((time - first) * 100 / (7 * DAY)).toFixed(1) + ' ' + (28 - (price - min) * 26 / span).toFixed(1)
  })
  line.setAttribute('d', path.join(' '))
  svg.setAttribute('viewBox', '0 0 100 30')
  svg.setAttribute('aria-hidden', 'true')
  svg.append(line)
  return svg
}

function renderRow(signal) {
  const { item, side, type } = signal
  const entry = $('#signal-row').content.firstElementChild.cloneNode(true)
  const row = entry.querySelector('.signal')
  const star = entry.querySelector('.favorite')
  star.title = (favorites.has(item.id) ? 'Убрать из избранного' : 'В избранное') + ' · ' + item.name
  star.setAttribute('aria-label', star.title)
  star.setAttribute('aria-pressed', String(favorites.has(item.id)))
  star.addEventListener('click', () => {
    if (favorites.has(item.id)) favorites.delete(item.id)
    else favorites.add(item.id)
    persist('favorites', [...favorites])
    const index = [...document.querySelectorAll('.favorite')].indexOf(star)
    renderSignals()
    const stars = document.querySelectorAll('.favorite')
    const focus = stars[index] ?? stars[index - 1] ?? $('#search')
    focus.focus({ preventScroll: true })
  })
  const buy = side === 'buy'
  const sell = side === 'sell'
  const bulk = type === 'bulk'
  const planned = bulk || type === 'target'
  const delta = relative(signal)
  entry.dataset.side = side
  entry.dataset.trend = delta > 0 ? 'up' : 'down'
  row.dataset.signalKey = signalKey(signal)
  row.setAttribute('aria-pressed', String(signalKey(signal) === selected))
  row.querySelector('.thumb').append(itemThumb(item))
  row.querySelector('strong').textContent = item.name
  row.title = item.name + ' · ' + item.english
  const subtitle = row.querySelector('.signal-type')
  if (buy || sell) {
    const badge = element('span', undefined, 'badge')
    badge.append(icon(side), buy ? bulk ? 'По пикам' : 'Купить' : 'Продать')
    subtitle.append(badge)
    if (planned) subtitle.append(element('span', qty(signal.quantity)))
    else subtitle.append(element('span', labels[type]))
  } else subtitle.textContent = item.english
  const price = row.querySelector('.price')
  price.textContent = money(planned ? signal.cutoff : signal.current)
  if (planned) {
    if (!['bulk', 'target'].includes(buyMode())) price.prepend('до ')
    price.append(element('small', 'Цель ' + money(signal.sellPrice)))
  }
  row.querySelector('.spark').append(sparkline(signal.range))
  const total = buyMode() === 'bulk'
  const value = row.querySelector('.signal-money strong')
  value.textContent = archive ? percent.format(delta) : (buy ? '+' : '') + money(total ? signal.profit : marketRowAmount(signal))
  row.querySelector('.signal-money span').textContent = archive ? 'к медиане' : buy ? total ? '+' + money(signal.profitPerUnit) + '/шт.' : 'прибыль' : sell ? 'выручка' : 'без сигнала'
  row.addEventListener('click', () => {
    selected = signalKey(signal)
    for (const button of document.querySelectorAll('.signal')) {
      button.setAttribute('aria-pressed', String(button.dataset.signalKey === selected))
    }
    renderDetail(signal)
    if (narrow.matches) {
      modal.append($('#detail'))
      modal.showModal()
      modal.scrollTop = 0
    }
  })
  return entry
}

function renderSignals(recalculate = false) {
  if (recalculate) recalculateRows()
  const query = $('#search').value.toLocaleLowerCase('ru').trim()
  const lists = getLists(query)
  updateControls(lists)
  if (!$('#crafts').hidden) {
    showCrafts()
    return
  }
  const sort = $('#sort').value
  const matching = lists[filter].sort((a, b) => compareMarketRows(a, b, sort))
  const visible = matching.slice(0, visibleRows)
  const active = visible.find(row => signalKey(row) === selected) ?? visible[0]
  if (modal.open && selected !== (active && signalKey(active))) modal.close()
  selected = active ? signalKey(active) : null
  const list = $('#signals')
  list.replaceChildren(...visible.map(renderRow))
  if (!matching.length) list.append(emptyList(query))
  if (matching.length > visibleRows) {
    const more = element('button', 'Показать ещё · ' + (matching.length - visibleRows), 'button secondary page-more')
    more.addEventListener('click', () => {
      const index = visibleRows
      visibleRows += 14
      renderSignals()
      list.querySelectorAll('.signal')[index]?.focus()
    })
    list.append(more)
  }
  renderDetail(active)
}

function metric(title, value, emphasized = false) {
  const block = element('div', undefined, emphasized ? 'emphasis' : undefined)
  block.append(element('dt', title), element('dd', value))
  return block
}


function renderDetail(signal) {
  const key = signal ? signalKey(signal) : 'empty'
  if (key === detailKey) return
  detailKey = key
  cleanupChart?.()
  cleanupChart = null
  const panel = $('#detail')
  panel.replaceChildren()

  if (!signal) {
    const empty = element('div', undefined, 'empty')
    const title = element('h2', 'Недельный график')
    title.id = 'detail-title'
    empty.append(title, element('p', 'Здесь появятся цена, объём и расчёт для выбранного сигнала.'))
    panel.append(empty)
    return
  }

  const { item, range } = signal
  const isBuy = signal.side === 'buy'
  const watch = signal.side === 'watch'
  const heading = element('div', undefined, 'detail-heading')
  const thumb = element('span', undefined, 'thumb')
  thumb.append(icon('box'), itemThumb(item))
  const title = element('h2', item.name)
  title.id = 'detail-title'
  const name = element('div')
  name.append(title, element('p', item.english))
  heading.append(thumb, name)
  if (item.link) {
    const link = element('a', undefined, 'icon-button')
    link.append(icon('external'))
    link.title = 'Открыть на Tarkov.dev'
    link.setAttribute('aria-label', link.title)
    link.href = item.link
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    heading.append(link)
  }
  panel.dataset.side = signal.side
  panel.scrollTop = 0
  panel.append(heading)
  const meta = element('div', undefined, 'meta')
  const liquidity = element('span', undefined, 'liquidity')
  liquidity.append(icon('bars'), liquidityLabel(signal.liquidity) + ' ликвидность')
  liquidity.dataset.grade = signal.liquidity.grade
  meta.append(liquidity, element('span', 'Ур. ' + item.level),
    element('span', dateTime.format(item.observedAt)))
  panel.append(meta)

  const chart = element('div', undefined, 'chart-wrap')
  const legend = element('div', undefined, 'chart-meta')
  const canvas = element('canvas')
  canvas.setAttribute('role', 'img')
  const periods = element('div', undefined, 'segments')
  periods.setAttribute('role', 'group')
  periods.setAttribute('aria-label', 'Период графика')
  const tooltip = element('span', undefined, 'chart-tooltip')
  tooltip.hidden = true
  const redraw = () => {
    cleanupChart?.()
    for (const button of periods.children) {
      button.setAttribute('aria-pressed', String(Number(button.dataset.days) === chartDays))
    }
    tooltip.hidden = true
    canvas.setAttribute('aria-label', 'Минимальные цены за ' + periods.querySelector('[aria-pressed=true]').textContent +
      '. Недельная медиана ' + money(range.center))
    cleanupChart = drawChart(canvas, tooltip, range, chartDays)
  }
  for (const [days, caption] of [[1,'24 ч'], [3,'3 д'], [7,'7 д']]) {
    const button = element('button', caption)
    button.dataset.days = days
    button.addEventListener('click', () => { chartDays = days; redraw() })
    periods.append(button)
  }
  legend.append(element('h3', 'Динамика цены'), periods)
  const caption = element('div', undefined, 'chart-caption')
  caption.append(element('span', 'Минимальная цена'), element('span', 'Диапазон недели'))
  chart.append(legend, canvas, tooltip, caption)
  panel.append(chart)
  redraw()

  const metrics = element('dl', undefined, 'metrics')
  const summary = element('div', undefined, 'deal')
  const section = element('div', undefined, 'panel-head')
  section.append(element('h3', archive ? 'Последний снимок' : watch ? 'Обзор цены' : 'Расчёт сделки'))
  const tag = element('span', archive ? 'Архив' : watch ? 'Без сигнала' : labels[signal.type], 'badge')
  section.append(tag)
  summary.append(section, metrics)
  panel.append(summary)
  if (archive || watch) {
    metrics.append(
      metric(archive ? 'Мин. цена на снимке' : 'Подтверждённая цена', money(signal.current)),
      metric('Медиана за неделю', money(range.center)),
      metric('Типичный диапазон', money(range.low) + ' – ' + money(range.high)),
      metric('Отклонение от медианы', percent.format(relative(signal)), true),
    )
    if (archive) {
      summary.append(element('p', 'Цены устарели. Расчёт сделок возобновится, когда появятся свежие данные.', 'detail-note'))
      return
    }
    metrics.append(metric('Порог просадки', money(signal.dipCutoff)),
      metric('По этой цене или дешевле', qty(signal.dipDepth.units)),
      metric('Минимум для сигнала', qty(signal.minimum)))
  } else if (isBuy) {
    metrics.append(
      metric('Купить не дороже', money(signal.cutoff)),
      metric('Средняя цена закупки', money(signal.buyPrice)),
      metric('Выставить за', money(signal.sellPrice)),
      metric('Комиссия за штуку', money(Math.round(signal.fee / signal.quantity))),
      metric('Закупка · ' + qty(signal.quantity), money(signal.cost)),
      metric('Прибыль за штуку', '+' + money(signal.profitPerUnit), true),
      metric('Прибыль за партию', '+' + money(signal.profit), true),
    )
  } else {
    metrics.append(
      metric('Подтверждённая цена', money(signal.current)),
      metric('Медиана за неделю', money(range.center)),
      metric('Выставить за', money(signal.sellPrice)),
      metric('Комиссия за штуку', money(signal.fee)),
      metric('Выручка за штуку', money(signal.net), true),
    )
  }
  const details = element('details')
  const toggle = element('summary', 'Лоты, спрос и лимиты')
  toggle.append(icon('chevron'))
  details.append(toggle)
  panel.append(details)
  if (!watch) {
    details.append(element('p', 'По цене продажи или дешевле' +
      (signal.type === 'target' ? ' после закупки останется ' : ' на снимке ') + qty(signal.ahead) + '.', 'detail-note'))
  }
  if (isBuy) {
    details.append(element('p', 'Доступно по порогу закупки ' + qty(signal.available.units) +
      ' Нужно слотов — ' + signal.slots + '. Комиссия за партию — ' + money(signal.fee) + '.', 'detail-note'))
    const depthNote = signal.type === 'bulk'
      ? 'Целых лотов в плане — ' + signal.buyLots + '. Учитываются лоты от ' + qty(BULK_LOT_MINIMUM)
      : 'Дешёвых лотов — ' + signal.available.offers + '. Без крупнейшего остаётся ' +
        qty(signal.available.supportedUnits) + ' Порог по объёму — ' + qty(signal.minimum)
    details.append(element('p', depthNote, 'detail-note'))
  }
  if (signal.peak) {
    const peak = signal.peak
    const hour = value => String(value % 24).padStart(2, '0') + ':00'
    const window = peak.hour === null ? 'Время пиков менялось' :
      'Окно пика ' + hour(peak.hour) + '–' + hour(peak.hour + 4) + ' МСК'
    details.append(element('p', window + ' · ориентир ' + money(peak.price) +
      ' · в ' + peak.hits + ' из ' + peak.days + ' дней.', 'detail-note'))
  }

  if (item.demand?.material) {
    const { stations, crafts } = item.demand
    const reasons = []
    if (stations) reasons.push(number.format(stations) + ' станций убежища')
    if (crafts) reasons.push(number.format(crafts) + ' рецептов')
    if (range.typicalOffers) reasons.push(number.format(range.typicalOffers) + ' лотов в типичном снимке')
    if (reasons.length) details.append(element('p', 'Материал · ' + reasons.join(' · '), 'detail-note'))
  }

  const { liquidity: activity } = signal
  details.append(element('p', 'В типичном снимке ' + number.format(Math.round(activity.offers)) + ' лотов, ' +
    qty(Math.round(activity.units)) + ' Обычно за 2 ч. объём объявлений менялся на ' +
    qty(Math.round(activity.unitMovement)), 'detail-note'))
  const limit = signal.totalCap === null
    ? 'Лимит на лот — ' + qty(signal.cap)
    : 'Лимит предмета — ' + qty(signal.totalCap) + ' суммарно во всех активных лотах.'
  details.append(element('p', limit, 'detail-note'))
}

function drawChart(canvas, tooltip, range, days) {
  const ctx = canvas.getContext('2d')
  const last = range.history.at(-1).time
  const first = last - days * DAY
  const points = range.history.filter(point => point.time >= first)
  const values = points.map(point => point.price).filter(price => price > 0)
  const min = Math.min(range.low, ...values) * 0.96
  const max = Math.max(range.high, ...values) * 1.04
  const compact = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 })
  let marker = null
  let scale = null

  function paint() {
    const { width, height } = canvas.getBoundingClientRect()
    if (!width || !height) return
    const ratio = window.devicePixelRatio || 1
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(height * ratio)
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0)

    ctx.font = '11px Segoe UI, sans-serif'
    const axisPrices = Array.from({ length: 5 }, (_, tick) => compact.format(max - (max - min) * tick / 4))
    const left = Math.ceil(Math.max(...axisPrices.map(label => ctx.measureText(label).width))) + 10
    const right = width - 7
    const top = 7
    const bottom = height - 23
    const x = time => left + (time - first) / (last - first) * (right - left)
    const y = price => bottom - (price - min) / (max - min) * (bottom - top)
    scale = { x, first, last, left, right }
    ctx.lineWidth = 1
    ctx.strokeStyle = '#323438'
    ctx.fillStyle = '#9da2ac'
    ctx.textAlign = 'right'
    ctx.textBaseline = 'middle'
    for (let tick = 0; tick <= 4; tick++) {
      const position = top + (bottom - top) * tick / 4
      ctx.beginPath()
      ctx.moveTo(left, position)
      ctx.lineTo(right, position)
      ctx.stroke()
      ctx.fillText(axisPrices[tick], left - 6, position)
    }
    ctx.fillStyle = '#ffffff0b'
    ctx.fillRect(left, y(range.high), right - left, Math.max(1, y(range.low) - y(range.high)))
    ctx.strokeStyle = '#ffa35c'
    ctx.lineWidth = 2
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    const gradient = ctx.createLinearGradient(0, top, 0, bottom)
    gradient.addColorStop(0, '#ff862a52')
    gradient.addColorStop(1, '#ff862a00')
    ctx.fillStyle = gradient
    let startX
    function fillArea() {
      if (!lastValid) return
      ctx.stroke()
      ctx.lineTo(x(lastValid.time), bottom)
      ctx.lineTo(startX, bottom)
      ctx.closePath()
      ctx.fill()
      ctx.beginPath()
    }
    ctx.beginPath()
    let lastValid = null
    for (const point of points) {
      if (!(point.price > 0)) {
        lastValid = null
        continue
      }
      if (!lastValid || point.time - lastValid.time > 12 * 60 * 60 * 1000) {
        fillArea()
        startX = x(point.time)
        ctx.moveTo(startX, y(point.price))
      } else {
        ctx.lineTo(x(point.time), y(point.price))
      }
      lastValid = point
    }
    fillArea()
    if (marker) {
      ctx.setLineDash([4, 4])
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(x(marker.time), top)
      ctx.lineTo(x(marker.time), bottom)
      ctx.stroke()
      ctx.setLineDash([])
    }
    ctx.textBaseline = 'alphabetic'
    ctx.fillStyle = '#9da2ac'
    for (const fraction of days === 7 && width > 400 ? [0,1/7,2/7,3/7,4/7,5/7,6/7,1] : [0, 1/3, 2/3, 1]) {
      const time = first + (last - first) * fraction
      ctx.textAlign = fraction === 0 ? 'left' : fraction === 1 ? 'right' : 'center'
      ctx.fillText((days === 1 ? clock : date).format(time), x(time), height - 4)
    }
    const focus = marker ?? points.at(-1)
    if (focus) {
      ctx.fillStyle = '#ff9a4a'
      ctx.beginPath()
      ctx.arc(x(focus.time), y(focus.price), 3.5, 0, 2 * Math.PI)
      ctx.fill()
    }
  }

  function pointer(event) {
    if (!scale) return
    const position = event.clientX - canvas.getBoundingClientRect().left
    const time = scale.first + (position - scale.left) / (scale.right - scale.left) *
      (scale.last - scale.first)
    marker = null
    for (const point of points) {
      if (point.price > 0 && (!marker || Math.abs(point.time - time) < Math.abs(marker.time - time))) {
        marker = point
      }
    }
    if (marker) {
      tooltip.textContent = dateTime.format(marker.time) + ' · ' + money(marker.price)
      tooltip.hidden = false
    }
    paint()
  }

  function finish() {
    marker = null
    tooltip.hidden = true
    paint()
  }

  const observer = new ResizeObserver(paint)
  observer.observe(canvas)
  canvas.addEventListener('pointermove', pointer)
  canvas.addEventListener('pointerleave', finish)
  return () => {
    observer.disconnect()
    canvas.removeEventListener('pointermove', pointer)
    canvas.removeEventListener('pointerleave', finish)
  }
}

$('#modes').addEventListener('click', event => {
  const mode = event.target.closest('button')?.dataset.mode
  if (mode && mode !== currentMode && Object.hasOwn(activeModes, mode)) changeMode(mode)
})
modal.addEventListener('close', () => $('.dashboard').append($('#detail')))
narrow.addEventListener('change', () => { if (!narrow.matches) modal.close() })
function switchList(crafting) {
  $('#favorite-types').hidden = !favoritesOnly
  $('#craft-only').hidden = favoritesOnly
  for (const option of $('#favorite-types').querySelectorAll('button')) {
    option.setAttribute('aria-pressed', String(option.dataset.type === (crafting ? 'crafts' : 'items')))
  }
  if (crafting && favoritesOnly) {
    $('#craft-search').value = ''
    $('#station-filter').value = ''
    $('#access').value = 'all'
  }
  $('#crafts').hidden = !crafting
  $('#filters').hidden = $('.dashboard').hidden = crafting
  $('#coverage').hidden = crafting
  $('#search').value = ''
  $('[data-filter=all]').click()
}
$('#favorite-types').addEventListener('click', event => {
  const button = event.target.closest('button')
  if (button) switchList(button.dataset.type === 'crafts')
})
$('#views').addEventListener('click', event => {
  const button = event.target.closest('button')
  if (!button) return
  favoritesOnly = button.dataset.view === 'favorites'
  for (const option of $('#views').querySelectorAll('button')) {
    option.setAttribute('aria-pressed', String(option === button))
  }
  const preferCrafts = favoriteCrafts.size > 0 && (!favorites.size || !$('#crafts').hidden)
  switchList(button.dataset.view === 'crafts' || (favoritesOnly && preferCrafts))
})
document.addEventListener('keydown', event => {
  if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey &&
    !document.querySelector('dialog[open]') && !event.target.matches('input,select')) {
    event.preventDefault()
    $($('#crafts').hidden ? '#search' : '#craft-search').focus()
  }
})
function setDefaultSort() {
  const sort = $('#sort')
  if (buyMode() === 'bulk') sort.value = 'total'
  else if (buyMode() === 'target') sort.value = 'money'
  else if (sort.value === 'total') sort.value = 'rank'
}

function changeStrategy() {
  setDefaultSort()
  visibleRows = 14
  renderSignals()
}
strategy.addEventListener('change', changeStrategy)
usePeaks.addEventListener('change', changeStrategy)
$('#filters').addEventListener('click', event => {
  const button = event.target.closest('button')
  if (!button) return
  if (filter !== button.dataset.filter) {
    filter = button.dataset.filter
    setDefaultSort()
  }
  visibleRows = 14
  renderSignals()
  const tabs = $('#filters')
  const offset = button.getBoundingClientRect().left - tabs.getBoundingClientRect().left
  if (offset < 0 || offset + button.offsetWidth > tabs.clientWidth) {
    tabs.scrollLeft += offset + (button.offsetWidth - tabs.clientWidth) / 2
  }
})
$('#search').addEventListener('input', () => { visibleRows = 14; renderSignals() })
$('#sort').addEventListener('change', () => { visibleRows = 14; renderSignals() })
for (const [input, profileKey] of dealFields) {
  input.addEventListener('input', () => {
    if (!input.validity.valid) return
    const amount = input.value === '' ? null : input.valueAsNumber
    const profile = marketProfile()
    const key = profileKey()
    if (profile[key] === amount) return
    profiles[currentMode] = { ...profile, [key]: amount }
    persist('profiles', profiles)
    visibleRows = 14
    renderSignals(true)
  })
  input.addEventListener('blur', () => {
    if (!input.validity.valid) input.value = marketProfile()[profileKey()] ?? ''
  })
}
$('#refresh').addEventListener('click', () => {
  clearTimeout(pollTimer)
  refreshModes()
  apiStatus = 'loading'
  statusMessage = 'Проверяем свежие цены…'
  updateStatus()
  poll(++requestVersion)
})
$('#check-updates').addEventListener('click', async event => {
  const button = event.currentTarget
  const result = $('#update-result')
  const link = $('#download-update')
  button.disabled = true
  link.hidden = true
  result.textContent = 'Проверяем GitHub…'
  try {
    const { latest } = await fetchJSON('/api/updates')
    if (!latest) throw new Error()
    const { version } = await fetchJSON('/api/version')
    result.textContent = latest === version ? 'Установлена последняя версия.' : 'Доступна версия v' + latest
    link.href = 'https://github.com/pifagor4ikh/tarkov-flea-market-reselling/releases/tag/v' + latest
    link.hidden = latest === version
  } catch {
    result.textContent = 'Не удалось проверить GitHub. Повторите через минуту.'
  } finally {
    button.disabled = false
  }
})
$('#settings-button').addEventListener('click', () => {
  fetchJSON('/api/version').then(({ version }) => { $('#app-version').textContent = 'v' + version }).catch(() => {})
  $('#profile-note').textContent = 'Для режима ' + activeModes[currentMode] + ' в этом браузере'
  const form = $('#settings-form')
  for (const [key, value] of Object.entries(marketProfile())) {
    const input = form.elements.namedItem(key)
    if (input?.type === 'checkbox') input.checked = value
    else if (input) input.value = value
  }
  form.elements.bulkMinimum.max = form.elements.bulkQuantity.value
  $('#settings-dialog').showModal()
})
for (const button of [$('#close-settings'), $('#cancel-settings')]) {
  button.addEventListener('click', () => $('#settings-dialog').close())
}
$('#settings-form').elements.bulkQuantity.addEventListener('input', event => {
  const form = event.target.form
  form.elements.bulkMinimum.max = event.target.value || '1000'
})
$('#settings-form').addEventListener('submit', event => {
  if (event.submitter?.value !== 'save') return
  const form = event.target
  const profile = marketProfile()
  for (const key of Object.keys(DEFAULT_PROFILE)) {
    const input = form.elements.namedItem(key)
    if (input) profile[key] = input.type === 'checkbox' ? input.checked : input.valueAsNumber
  }
  profiles[currentMode] = profile
  persist('profiles', profiles)
  renderSignals(true)
})


let craftData, craftMode, hideout, recipes
async function showCrafts() {
  if (!craftData) {
    try {
      craftData = await fetchJSON('/crafts.json')
    } catch {
      $('#craft-count').textContent = 'Каталог недоступен. Перезапустите приложение.'
      return
    }
  }
  if (craftMode !== currentMode) {
    craftMode = currentMode
    recipes = craftData.recipes.filter(r => r.modes.includes(craftMode))
    hideout = saved('hideout-' + craftMode, { max: true, levels: {}, tasks: {} })
    $('#max-stations').checked = hideout.max
    const stations = new Map(recipes.map(r => [r.station, r.stationName]))
    $('#stations').replaceChildren()
    $('#station-filter').replaceChildren(new Option('Все станции', ''))
    for (const [id, name] of stations) {
      $('#station-filter').add(new Option(name, id))
      const label = element('label', name)
      const select = element('select')
      select.dataset.station = id
      select.add(new Option('Нет', '0'))
      for (const level of craftData.levels[id]) select.add(new Option('Ур. ' + level, level))
      select.value = hideout.levels[id] ?? 0
      label.append(select)
      $('#stations').append(label)
    }
    const tasks = new Map(recipes.filter(r => r.task).map(r => [r.taskUnlock, r.task]))
    $('#tasks').replaceChildren()
    for (const [id, name] of [...tasks].sort((a,b) => a[1].localeCompare(b[1], 'ru'))) {
      const label = element('label')
      const input = element('input')
      input.type = 'checkbox'
      input.value = id
      input.checked = !!hideout.tasks[id]
      label.append(input, name)
      $('#tasks').append(label)
    }
  }
  renderCrafts()
}

function renderCrafts() {
  if (!recipes) return
  $('#stations').hidden = hideout.max
  const completed = document.querySelectorAll('#tasks :checked').length
  const total = $('#tasks').children.length
  $('#task-count').textContent = completed + ' / ' + total
  $('#all-tasks').checked = total > 0 && completed === total
  $('#all-tasks').indeterminate = completed > 0 && completed < total
  const { names } = craftData
  const query = $('#craft-search').value.trim().toLowerCase().replaceAll('ё', 'е')
  const station = $('#station-filter').value
  const access = $('#access').value
  const sort = $('#craft-sort').value
  const onlySaved = favoritesOnly || $('#craft-only input').checked
  const pool = onlySaved ? recipes.filter(r => favoriteCrafts.has(r.id)) : recipes
  const profile = marketProfile()
  const rows = []
  for (const r of pool) {
    if (station && station !== r.station) continue
    const reasons = locks(r, hideout)
    if (access === 'open' && reasons.length || access === 'locked' && !reasons.length) continue
    const items = [r.productItem, ...r.requiredItems]
    if (query && ![r.task, r.stationName, ...items.map(i => names[i.item])].join(' ').toLowerCase().replaceAll('ё', 'е').includes(query)) continue
    rows.push({ r, reasons, value: estimate(r, report, profile) })
  }
  if (sort !== 'station') {
    const rank = row => (row.reasons.length ? 3 : 0) + (!row.value ? 2 : row.value.archive ? 1 : 0)
    rows.sort((a,b) => rank(a) - rank(b) || (b.value?.[sort] ?? 0) - (a.value?.[sort] ?? 0))
  }
  $('#craft-count').textContent = 'Показано ' + rows.length + ' из ' + pool.length + ' · доступны ' +
    rows.filter(x => !x.reasons.length).length + ' · с оценкой ' + rows.filter(x => x.value).length
  $('#craft-note').textContent = 'Каталог Tarkov.dev от ' + date.format(new Date(craftData.updated)) +
    '. Доходность = прибыль после комиссии / стоимость расходников. Минимальные цены барахолки без топлива, покупки инструментов и проверки объёма лотов. Архив — цены старше 3 ч, до 24 ч. Без оценки — недостаточно рыночных данных или особые условия.'
  const opened = new Set([...$('#recipes').querySelectorAll('details[open]')].map(d => d.dataset.id))
  const describe = i => names[i.item] + (i.count ? ' × ' + number.format(i.count) : '') +
    (i.attributes?.functional ? ' (исправный)' : '') + (i.consumed ? ' (расходуется)' : '')
  $('#recipes').replaceChildren(...rows.map(({ r, reasons, value }) => {
    const card = element('details')
    card.dataset.id = r.id
    card.open = opened.has(r.id)
    const head = element('summary')
    const title = element('div')
    const duration = [Math.floor(r.duration / 3600) + ' ч', Math.floor(r.duration % 3600 / 60) + ' мин', r.duration % 60 + ' с'].filter(s => !s.startsWith('0 ')).join(' ')
    title.append(element('strong', describe(r.productItem)), element('p', r.stationName + ' · ур. ' + r.level + ' · ' + duration))
    if (reasons.length) title.append(element('span', reasons.join(' · '), 'locked'))
    if (r.gameEditions.length) {
      const note = r.gameEditions.includes('edge_of_darkness') && r.gameEditions.includes('eod_tue_edition')
        ? 'Крафт может быть недоступен без Edge of Darkness или обновления с него до The Unheard Edition.'
        : 'Крафт может быть доступен только в некоторых изданиях игры.'
      title.append(element('p', note, 'locked'))
    }
    const result = element('div', undefined, 'craft-result')
    if (value) {
      result.append(element('strong', money(value.profit) + ' · ' + number.format(+value.roi.toFixed(1)) + '%',
        value.profit > 0 ? 'gain' : 'loss'), element('p', money(value.hourly) + '/ч'))
      if (value.archive) result.append(element('span', 'Архив · ' + dateTime.format(value.oldest), 'locked'))
    } else result.append('Без оценки')
    head.append(itemThumb({ id: r.productItem.item }), title, result, icon('chevron'))
    card.append(head)
    const line = (label, text) => {
      if (!text) return
      const p = element('p')
      p.append(element('b', label + ' · '), text)
      card.append(p)
    }
    line('Расходники', r.requiredItems.filter(i => !i.attributes.tool).map(describe).join(', '))
    line('Инструменты', r.requiredItems.filter(i => i.attributes.tool).map(describe).join(', '))
    line('Задание', r.task)
    if (value) line('Расчёт', 'Продажа ' + money(value.revenue) + ' − расходники ' + money(value.cost) +
      ' − комиссия ' + money(value.fee) + ' = ' + money(value.profit) + ' · старейшая цена ' + dateTime.format(value.oldest))
    const row = element('div', undefined, 'craft-row')
    const star = element('button', undefined, 'icon-button craft-star')
    star.append(icon('star'))
    function updateStar() {
      const active = favoriteCrafts.has(r.id)
      star.setAttribute('aria-pressed', String(active))
      star.title = (active ? 'Убрать крафт из избранного' : 'Добавить крафт в избранное') + ' · ' + describe(r.productItem)
      star.setAttribute('aria-label', star.title)
    }
    updateStar()
    star.addEventListener('click', () => {
      if (favoriteCrafts.has(r.id)) favoriteCrafts.delete(r.id)
      else favoriteCrafts.add(r.id)
      persist('favorite-crafts', [...favoriteCrafts])
      updateFavoriteCounts()
      if (onlySaved) {
        const index = [...$('#recipes').children].indexOf(row)
        renderCrafts()
        const stars = document.querySelectorAll('.craft-star')
        ;(stars[index] ?? stars[index - 1] ?? $('#craft-search')).focus({ preventScroll: true })
      } else updateStar()
    })
    row.append(star, card)
    return row
  }))
  if (!rows.length) $('#recipes').append(element('p', onlySaved && !pool.length
    ? 'В избранном пока нет крафтов. Нажмите звёздочку рядом с рецептом во вкладке «Крафты».'
    : 'Рецептов по этим условиям нет. Измените поиск или фильтры.'))
}

$('#crafts aside').addEventListener('change', ({ target }) => {
  const { station } = target.dataset
  if (target.id === 'all-tasks') {
    for (const input of document.querySelectorAll('#tasks input')) {
      input.checked = target.checked
      hideout.tasks[input.value] = target.checked
    }
  } else if (target.matches('#tasks input')) {
    hideout.tasks[target.value] = target.checked
  }
  if (station) hideout.levels[station] = Number(target.value)
  hideout.max = $('#max-stations').checked
  persist('hideout-' + craftMode, hideout)
  renderCrafts()
})
$('.craft-tools').addEventListener('input', renderCrafts)
$('#craft-only input').addEventListener('change', renderCrafts)

// Load cached prices without waiting for the seasonal mode lookup.
const previousMode = saved('mode', 'pvp')
if (Object.hasOwn(activeModes, previousMode)) currentMode = previousMode
updateModeButtons()
renderSignals(true)
if (previousMode === 'season') {
  await refreshModes()
  if (!requestVersion && activeModes.season) changeMode('season')
} else {
  refreshModes()
}
if (!requestVersion) poll(++requestVersion)
setInterval(() => { if (!document.hidden) refreshModes() }, 5 * 60_000)
