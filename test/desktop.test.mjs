import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'

test('Сервер завершается при закрытии канала окна приложения', { timeout: 8000 }, async t => {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  probe.close()
  await once(probe, 'close')

  const child = spawn(process.execPath, ['server.mjs', '--desktop'], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, PORT: String(port) },
    windowsHide: true
  })
  t.after(() => { if (child.exitCode === null) child.kill() })
  const exit = once(child, 'exit')
  await once(child.stdout, 'data', { signal: t.signal })
  const response = await fetch('http://127.0.0.1:' + port + '/api/health')
  assert.equal((await response.json()).app, 'tarkov-flea-market-reselling')
  child.stdin.end()
  assert.deepEqual(await exit, [0, null])
})
