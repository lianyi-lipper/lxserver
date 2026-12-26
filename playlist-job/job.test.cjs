'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { spawnSync } = require('node:child_process')
const { run, snapshot, validateConfig } = require('./job.cjs')

const track = songmid => ({ source: 'wy', songmid, name: 'test / track', singer: 'A', interval: '00:05' })
const page = ids => ({ list: ids.map(track), total: ids.length, limit: 1000 })
const example = { playlistIds: ['90'], firstRun: 'download', quality: '320k' }

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-job-'))
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  const requested = []
  const options = {
    root, config: structuredClone(example), getPage: async () => page([1, 2]),
    async getAudio(song) {
      requested.push(song.songmid)
      return { data: Buffer.from('fake-' + song.songmid), ext: 'mp3' }
    },
  }
  return {
    options, root, requested, music: path.join(root, 'music'),
    db: () => new DatabaseSync(path.join(root, 'state', 'history.sqlite')),
  }
}

test('baseline is per playlist; real saves are permanent across playlists, moves and quality changes', async t => {
  const { options, root, requested, music } = fixture(t)
  options.config.firstRun = 'baseline'
  assert.equal((await run({ ...options, preview: true })).baseline, 2)
  assert.deepEqual(fs.readdirSync(root), [])
  assert.equal((await run(options)).baseline, 2)
  options.getPage = async () => page([2, 3, 1])
  assert.equal((await run({ ...options, preview: true })).pending, 1)
  assert.equal((await run(options)).saved, 1)
  const file = path.join(music, fs.readdirSync(music)[0])
  options.getPage = async () => page([])
  await run(options)
  assert.equal(fs.readFileSync(file, 'utf8'), 'fake-3')
  fs.renameSync(file, path.join(root, 'archived'))
  options.config.quality = 'flac'
  options.config.playlistIds.push('91')
  options.getPage = async () => page([3, 1, 2])
  assert.equal((await run(options)).saved, 0)
  assert.deepEqual(requested, [3])
})

test('cross-list duplicates are requested once; failures alone are retried next time', async t => {
  const { options, requested } = fixture(t)
  options.config.playlistIds.push('91')
  options.getPage = async id => page(id === '90' ? [1, 2] : [2, 3])
  const getAudio = options.getAudio
  options.getAudio = async song => {
    const value = await getAudio(song)
    if (song.songmid === 2) throw new Error('test failure')
    return value
  }
  assert.equal((await run(options)).failed, 1)
  options.getAudio = getAudio
  assert.equal((await run(options)).saved, 1)
  assert.deepEqual(requested, [1, 2, 3, 2])
})

test('a failed or truncated scan is never used to seed history', async t => {
  const { options } = fixture(t)
  options.config.firstRun = 'baseline'
  options.getPage = async () => ({ ...page([1]), total: 3 })
  assert.equal((await run(options)).failed, 1)
  options.getPage = async () => page([1, 2, 3])
  assert.equal((await run(options)).baseline, 3)
  const pages = async (_, n) => ({ ...page(n === 1 ? [1, 2] : [3]), limit: 2, total: 3 })
  assert.equal((await snapshot('90', pages)).size, 3)
  await assert.rejects(snapshot('90', async () => page([1, 1])))
  await assert.rejects(snapshot('90', async () => page([Number.MAX_SAFE_INTEGER + 2])))
  assert.throws(() => validateConfig({ ...example, playlistIds: ['not a number'] }))
})

test('overlapping writers cannot both resolve a track; a later run can acquire the lock', async t => {
  const { options, requested } = fixture(t)
  const getPage = options.getPage
  await run({ ...options, getPage: async () => {
    await assert.rejects(run(options), error => error.errcode === 5 || error.errcode === 6)
    return getPage()
  } })
  assert.equal((await run(options)).saved, 0)
  assert.deepEqual(requested, [1, 2])
})

test('recovery checks the committed digest; a changed file is never silently adopted or overwritten', async t => {
  const { options, requested, db, music } = fixture(t)
  await run(options)
  function simulateCrashAfterPublish() {
    const history = db()
    history.exec('UPDATE tracks SET saved=0')
    history.close()
  }
  simulateCrashAfterPublish()
  assert.equal((await run(options)).skipped, 2)
  simulateCrashAfterPublish()
  const file = path.join(music, fs.readdirSync(music)[0])
  fs.writeFileSync(file, 'fake-X')
  await assert.rejects(run(options), /Conflicting/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'fake-X')
  assert.deepEqual(requested, [1, 2])
})

test('a new run never overwrites an unrelated file; the ledger remains retryable', async t => {
  const { options, music } = fixture(t)
  fs.mkdirSync(music)
  const collision = path.join(music, 'wy-1 A - test _ track.mp3')
  fs.writeFileSync(collision, 'original')
  await assert.rejects(run(options), /overwrite/)
  assert.equal(fs.readFileSync(collision, 'utf8'), 'original')
  fs.renameSync(collision, path.join(music, 'previous.mp3'))
  assert.equal((await run(options)).saved, 2)
})

test('CLI loads the real LX VM, verifies synthetic MP3 frames and exits without a server', t => {
  const { root, music } = fixture(t)
  const config = path.join(root, 'config')
  fs.mkdirSync(config)
  fs.writeFileSync(path.join(config, 'job.json'), JSON.stringify(example))
  fs.writeFileSync(path.join(config, 'source.js'), [
    "lx.on('request', ({action, source, info}) => {",
    "  if (action !== 'musicUrl' || source !== 'wy' || info.musicInfo.meta.songId !== 55 || info.type !== '320k') throw Error('bad call')",
    "  return 'https://fake.invalid/signed?secret=private'",
    "})",
    "lx.send('inited', { sources: { wy: { actions: ['musicUrl'], qualitys: ['320k'] } } })",
  ].join('\n'))
  // No network access. Exercise the CLI in a fresh process using synthetic frames only.
  const stub = path.join(root, 'offline.cjs')
  const wy = require.resolve('../server/modules/utils/musicSdk/wy/songList.js')
  fs.writeFileSync(stub, [
    'require(' + JSON.stringify(wy) + ').default.getListDetail = async () => (' + JSON.stringify(page([55])) + ')',
    'global.fetch = async url => {',
    "  if (url.hostname !== 'fake.invalid') throw Error('external access disabled')",
    '  const frame = Buffer.alloc(417)',
    '  frame.set([255, 251, 144, 0])',
    '  return new Response(Buffer.concat(Array(process.env.FRAMES * 1).fill(frame)))',
    '}',
  ].join('\n'))
  const invoke = (frames, ...args) => {
    const result = spawnSync(process.execPath, ['-r', stub, path.join(__dirname, 'cli.cjs'), '--root', root, ...args], {
      env: { ...process.env, FRAMES: String(frames) }, encoding: 'utf8', timeout: 15000,
    })
    assert.ifError(result.error)
    assert.doesNotMatch(result.stdout + result.stderr, /secret=private/)
    return result
  }
  assert.equal(invoke(192, '--preview').status, 0)
  assert.equal(fs.existsSync(music), false)
  const truncated = invoke(10)
  assert.equal(truncated.status, 1, truncated.stdout + truncated.stderr)
  assert.deepEqual(fs.readdirSync(music), [])
  const valid = invoke(192)
  assert.equal(valid.status, 0, valid.stdout + valid.stderr)
  assert.equal(fs.readdirSync(music).length, 1)
  fs.unlinkSync(path.join(config, 'source.js'))
  assert.match(invoke(0).stdout, /"skipped":1/)
})
