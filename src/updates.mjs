import pkg from '../package.json' with { type: 'json' }

const repo = 'pifagor4ikh/tarkov-flea-market-reselling'
const asset = 'Tarkov-Flea-Market-Reselling-win-x64.zip'

export function newestRelease(releases, current) {
  const versions = releases.filter(r => !r.draft && /^v\d+\.\d+\.\d+$/.test(r.tag_name)
    && r.assets?.some(a => a.name === asset && a.state === 'uploaded'))
    .map(r => r.tag_name.slice(1))
  return versions.reduce((best, candidate) =>
    candidate.localeCompare(best, 'en', { numeric: true }) > 0 ? candidate : best, current)
}

let pending, expires = 0
export function checkUpdates() {
  if (Date.now() >= expires) {
    expires = Date.now() + 60_000
    pending = fetch('https://api.github.com/repos/' + repo + '/releases?per_page=30', {
      headers: { 'User-Agent': pkg.name + '/' + pkg.version },
      signal: AbortSignal.timeout(8000),
    }).then(async response => {
      if (!response.ok) throw new Error('GitHub ' + response.status)
      return { latest: newestRelease(await response.json(), pkg.version) }
    }).catch(() => ({ latest: null }))
  }
  return pending
}
