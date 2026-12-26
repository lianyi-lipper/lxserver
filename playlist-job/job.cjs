'use strict'

// One process per scheduled run. The server's mirror sync and cache cleanup never run here.
const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')

const digest = data => createHash('sha256').update(data).digest('hex')
const decimalId = value => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value)

function validateConfig(config) {
  const { playlistIds, firstRun, quality } = config ?? {}
  if (!Array.isArray(playlistIds) || !playlistIds.length || !playlistIds.every(decimalId))
    throw new Error('playlistIds must be an array of decimal ID strings')
  if (!['baseline', 'download'].includes(firstRun)) throw new Error('Choose baseline or download for firstRun')
  if (!['128k', '320k', 'flac', 'flac24bit'].includes(quality)) throw new Error('Invalid quality')
  return { playlistIds: [...new Set(playlistIds)], firstRun, quality }
}

// Fail the whole snapshot on a missing page. A partial first scan must not become a baseline.
async function snapshot(id, getPage) {
  const tracks = new Map()
  let expected
  for (let page = 1; ; page++) {
    const { list, total, limit } = await getPage(id, page)
    if (!Array.isArray(list) || !Number.isSafeInteger(total) || total < 0 ||
        !Number.isSafeInteger(limit) || limit < 1 || total > 100000 ||
        (expected !== undefined && expected !== total) ||
        list.length !== Math.min(limit, total - tracks.size)) throw new Error('Incomplete playlist')
    expected = total
    for (const track of list) {
      const key = String(track.songmid)
      if (track.source !== 'wy' || !decimalId(key) || tracks.has(key) ||
          (typeof track.songmid === 'number' && !Number.isSafeInteger(track.songmid)))
        throw new Error('Unexpected track identity')
      tracks.set(key, track)
    }
    if (tracks.size === total) return tracks
  }
}

function openLedger(stateDir, preview) {
  const file = path.join(stateDir, 'history.sqlite')
  if (!preview) fs.mkdirSync(stateDir, { recursive: true })
  const readOnly = preview && fs.existsSync(file)
  const db = new DatabaseSync(preview && !readOnly ? ':memory:' : file, { readOnly })
  try {
    if (!readOnly) {
      // Hold the OS-backed SQLite lock across commits. A crash releases it automatically.
      db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE;')
      db.exec("CREATE TABLE IF NOT EXISTS initialized (playlist TEXT PRIMARY KEY);" +
        "CREATE TABLE IF NOT EXISTS baseline (playlist TEXT, id TEXT, PRIMARY KEY (playlist, id));" +
        "CREATE TABLE IF NOT EXISTS tracks (id TEXT PRIMARY KEY, filename TEXT NOT NULL," +
        " size INTEGER NOT NULL, sha256 TEXT NOT NULL, saved INTEGER NOT NULL, updated TEXT NOT NULL);" +
        "COMMIT;")
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function initialize(db, playlist, ids, baseline) {
  db.exec('BEGIN')
  try {
    db.prepare('INSERT INTO initialized VALUES (?)').run(playlist)
    if (baseline) {
      const insert = db.prepare('INSERT INTO baseline VALUES (?, ?)')
      for (const id of ids) insert.run(playlist, id)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function markSaved(db, id) {
  db.prepare('UPDATE tracks SET saved=1, updated=CURRENT_TIMESTAMP WHERE id=?').run(id)
}

// A completed record is permanent, even when the owner archives or renames the file.
// A process killed between atomic publication and the last commit can verify its output.
function wasSaved(db, dest, id, preview) {
  const row = db.prepare('SELECT * FROM tracks WHERE id=?').get(id)
  if (!row) return false
  if (row.saved) return true
  if (path.basename(row.filename) !== row.filename) throw new Error('Invalid ledger path')
  const file = path.join(dest, row.filename)
  let info
  try { info = fs.lstatSync(file) } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  if (!info.isFile() || info.size !== row.size || digest(fs.readFileSync(file)) !== row.sha256)
    throw new Error('Conflicting file')
  if (!preview) markSaved(db, id)
  return true
}

function publish(db, dest, id, track, { data, ext }) {
  if (!Buffer.isBuffer(data) || !data.length || !['mp3', 'flac'].includes(ext))
    throw new Error('Expected verified audio')
  const title = Array.from([track.singer, track.name].filter(Boolean).join(' - ')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')).slice(0, 52).join('').trim()
  const name = 'wy-' + id + (title ? ' ' + title : '') + '.' + ext
  const file = path.join(dest, name)
  const tmp = path.join(dest, '.' + randomUUID() + '.part')
  if (fs.existsSync(file)) throw new Error('Refusing to overwrite an existing file')
  const fd = fs.openSync(tmp, 'wx')
  try {
    try {
      fs.writeFileSync(fd, data)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    db.prepare('INSERT OR REPLACE INTO tracks VALUES (?, ?, ?, ?, 0, CURRENT_TIMESTAMP)')
      .run(id, name, data.length, digest(data))
    fs.linkSync(tmp, file) // Atomic publication without replacing a file created concurrently.
    markSaved(db, id)
  } finally {
    fs.unlinkSync(tmp)
  }
}

async function run({ root, config, preview = false, getPage, getAudio, report = () => {} }) {
  const { playlistIds, firstRun, quality } = validateConfig(config)
  const dest = path.join(root, 'music')
  const db = openLedger(path.join(root, 'state'), preview)
  const summary = { preview, playlists: 0, baseline: 0, skipped: 0, pending: 0, saved: 0, failed: 0 }
  try {
    const pending = new Map()
    const seen = new Set()
    const initialized = db.prepare('SELECT 1 FROM initialized WHERE playlist=?')
    const excluded = db.prepare('SELECT 1 FROM baseline WHERE playlist=? AND id=?')
    for (const playlist of playlistIds) {
      let tracks
      try {
        tracks = await snapshot(playlist, getPage)
      } catch {
        report({ playlist, error: 'playlist_unavailable_or_incomplete' })
        summary.failed++
        continue
      }
      summary.playlists++
      const first = !initialized.get(playlist)
      const seed = first && firstRun === 'baseline'
      if (first && !preview) initialize(db, playlist, tracks.keys(), seed)
      if (seed) {
        summary.baseline += tracks.size
        continue
      }
      for (const [id, track] of tracks) {
        if (excluded.get(playlist, id) || seen.has(id)) continue
        seen.add(id)
        if (wasSaved(db, dest, id, preview)) summary.skipped++
        else pending.set(id, track)
      }
    }
    summary.pending = pending.size
    if (preview || !pending.size) return summary
    fs.mkdirSync(dest, { recursive: true })
    for (const [id, track] of pending) {
      let audio
      try {
        audio = await getAudio(track, quality)
      } catch {
        report({ id, error: 'source_or_audio_failed' })
        summary.failed++
        continue
      }
      // A storage error is fatal. Do not fetch more data if it cannot be committed.
      publish(db, dest, id, track, audio)
      summary.saved++
      report({ id, saved: true })
    }
    return summary
  } finally {
    db.close()
  }
}

module.exports = { run, validateConfig, snapshot }
