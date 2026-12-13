import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import pkg from '../package.json' with { type: 'json' }

const cwd = process.argv[2]
const probe = createServer().listen(0, '127.0.0.1')
await once(probe, 'listening')
const { port } = probe.address()
probe.close()
await once(probe, 'close')
const child = spawn(join(cwd, 'runtime', 'node.exe'), ['server.mjs', '--desktop'], {
  cwd, windowsHide: true, env: { ...process.env, PORT: String(port), PATH: '' },
})
const exit = once(child, 'exit')
child.stderr.pipe(process.stderr)
const signal = AbortSignal.timeout(15000)
try {
  await once(child.stdout, 'data', { signal })
  for (const route of ['', 'api/health', 'api/version', 'app.mjs', 'crafts.json', 'style.css']) {
    const res = await fetch('http://127.0.0.1:' + port + '/' + route, { signal })
    assert.equal(res.status, 200)
    if (route === 'api/version') assert.equal((await res.json()).version, pkg.version)
  }
} finally {
  child.stdin.end()
}
assert.deepEqual(await exit, [0, null])
