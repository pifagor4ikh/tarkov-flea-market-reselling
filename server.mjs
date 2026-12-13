import { createServer } from 'node:http'
import { join } from 'node:path'
import pkg from './package.json' with { type: 'json' }
import { checkUpdates } from './src/updates.mjs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createMarketService, listModes } from './src/market.mjs'

const host = '127.0.0.1'
const port = Number(process.env.PORT ?? 4785)
const scanLimit = Number(process.env.RADAR_SCAN_LIMIT ?? 96)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT: укажите 1–65535')
if (!Number.isInteger(scanLimit) || scanLimit < 12 || scanLimit > 300) {
  throw new Error('RADAR_SCAN_LIMIT: укажите 12–300')
}

const local = process.platform === 'win32' && process.env.LOCALAPPDATA
const cache = local ? join(local, 'TarkovFleaMarketReselling', 'Cache') : fileURLToPath(new URL('./.cache/', import.meta.url))
const market = createMarketService(cache, scanLimit)
const staticFiles = new Map([
  ['/', ['public/index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['public/style.css', 'text/css; charset=utf-8']],
  ['/skyline.png', ['public/skyline.png', 'image/png']],
  ['/app.mjs', ['public/app.mjs', 'text/javascript; charset=utf-8']],
  ['/crafts.json', ['public/crafts.json', 'application/json; charset=utf-8']],
  ['/crafts.mjs', ['src/crafts.mjs', 'text/javascript; charset=utf-8']],
  ['/analysis.mjs', ['src/analysis.mjs', 'text/javascript; charset=utf-8']],
  ['/materials.mjs', ['src/materials.mjs', 'text/javascript; charset=utf-8']],
  ['/favicon.png', ['public/favicon.png', 'image/png']],
])
const assets = new Map(await Promise.all(
  [...staticFiles].map(async ([route, [file, type]]) => [
    route, [await readFile(new URL(file, import.meta.url)), type],
  ]),
))

function json(response, value, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Referrer-Policy', 'no-referrer')
  response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' https://assets.tarkov.dev; base-uri 'none'; frame-ancestors 'none'; object-src 'none'")
  if (request.method !== 'GET') return json(response, { error: 'method' }, 405)
  // Browser requests from other sites should neither trigger scans nor read local data.
  if (request.headers.host !== host + ':' + port && request.headers.host !== 'localhost:' + port) {
    return json(response, { error: 'host' }, 403)
  }
  if (request.headers['sec-fetch-site'] === 'cross-site') return json(response, { error: 'origin' }, 403)

  const url = new URL(request.url, 'http://' + host)
  try {
    if (url.pathname === '/api/health') return json(response, { app: 'tarkov-flea-market-reselling' })
    if (url.pathname === '/api/version') return json(response, { version: pkg.version })
    if (url.pathname === '/api/updates') return json(response, await checkUpdates())
    if (url.pathname === '/api/modes') return json(response, await listModes())
    if (url.pathname === '/api/market') {
      const result = await market(url.searchParams.get('mode') ?? 'pvp')
      const since = Number(url.searchParams.get('since'))
      if (since > 0 && result.report?.updatedAt === since) {
        const { report, ...unchanged } = result
        return json(response, { ...unchanged, unchanged: true })
      }
      return json(response, result, result.status === 'invalid' ? 400 : 200)
    }
    const asset = assets.get(url.pathname)
    if (!asset) return json(response, { error: 'not found' }, 404)
    response.writeHead(200, { 'Content-Type': asset[1] })
    response.end(asset[0])
  } catch (error) {
    console.error(error)
    return json(response, { error: 'Сервер не смог обработать запрос.' }, 500)
  }
})

server.on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? 'Порт ' + port + ' уже занят. Задайте другой PORT.' : error)
  process.exitCode = 1
})
// Only the desktop launcher supplies a private pipe that closes with its window.
if (process.argv.includes('--desktop')) {
  process.stdin.on('end', () => process.exit(0))
  process.stdin.resume()
}
server.listen(port, host, () => console.log('Tarkov Flea Market reselling · http://' + host + ':' + port))
