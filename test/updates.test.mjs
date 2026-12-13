import test from 'node:test'
import assert from 'node:assert/strict'
import { newestRelease } from '../src/updates.mjs'

test('Обновление учитывает только опубликованные сборки Windows, включая беты', () => {
  const release = tag_name => ({ tag_name, assets: [{ name: 'Tarkov-Flea-Market-Reselling-win-x64.zip', state: 'uploaded' }] })
  assert.equal(newestRelease([], '0.5.0'), '0.5.0')
  assert.equal(newestRelease([release('v0.4.0'), release('v1.0.0-test'),
    { ...release('v2.0.0'), draft: true }, { tag_name: 'v3.0.0', assets: [] },
    { ...release('v0.10.0'), prerelease: true }, release('v0.9.9')], '0.5.0'), '0.10.0')
})
