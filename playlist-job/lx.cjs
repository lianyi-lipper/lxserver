'use strict'

const fs = require('node:fs')
const path = require('node:path')
const wy = require('../server/modules/utils/musicSdk/wy/songList.js').default
const { loadUserApi } = require('../server/server/sources/userApi.js')
const { inspectCompleteMp3, inspectCompleteFlac } = require('../server/server/music/completeAudio.js')

const MAX_BYTES = 128 * 1024 * 1024

async function verifiedAudio(url, interval) {
  const time = /^(\d+):([0-5]\d)$/.exec(interval)
  if (!time || !(+time[1] || +time[2])) throw new Error('Missing track duration')
  const expected = Number(time[1]) * 60 + Number(time[2])
  const target = new URL(url)
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password)
    throw new Error('Invalid source URL')
  const signal = AbortSignal.timeout(180000)
  const response = await fetch(target, { signal, headers: { 'Accept-Encoding': 'identity' } })
  if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel()
    throw new Error('Expected a complete response')
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > MAX_BYTES) throw new Error('Track exceeds size limit')
    chunks.push(chunk)
  }
  const data = Buffer.concat(chunks, size)
  const flac = data.toString('ascii', 0, 4) === 'fLaC'
  const probe = flac ? await inspectCompleteFlac(data, signal) : inspectCompleteMp3(data)
  if (!probe || Math.abs(probe.seconds - expected) > 3) throw new Error('Incomplete or unexpected audio')
  return { data, ext: flac ? 'flac' : 'mp3' }
}

async function openSource(file) {
  const result = await loadUserApi({
    id: 'local', name: 'local', version: '1', owner: 'job', enabled: true, ephemeral: true,
    author: '', description: '', homepage: '', sources: {}, allowUnsafeVM: false,
    script: fs.readFileSync(file, 'utf8'),
  })
  const api = result.apiInstance
  if (!api?.info.sources.wy || !api.handlers.has('request')) {
    api?.dispose()
    throw new Error('Expected a compatible LX source with wy support')
  }
  return api
}

function createAdapter(root) {
  // The upstream SDK reads proxy and VM settings here. Do not initialize the web server.
  global.lx = { config: { 'debug.enabled': false, 'system.allowUnsafeVM': false } }
  let source
  return {
    async getPage(id, page) {
      let timer
      try {
        return await Promise.race([
          wy.getListDetail(id, page),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Playlist timeout')), 90000)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    },
    async getAudio(track, quality) {
      // Load once, and only if a track is actually needed. No scripts run during preview.
      source ??= openSource(path.join(root, 'config', 'source.js'))
      const api = await source
      const musicInfo = {
        ...track, id: 'wy_' + track.songmid, songId: track.songmid,
        meta: {
          songId: track.songmid, songmid: String(track.songmid), picUrl: track.img,
          albumName: track.albumName, albumId: track.albumId, qualitys: track.types, _qualitys: track._types,
        },
      }
      const url = await api.callRequest('musicUrl', 'wy', { musicInfo, quality, type: quality })
      return verifiedAudio(url, track.interval)
    },
    async close() {
      if (source) (await source.catch(() => null))?.dispose()
    },
  }
}

module.exports = { createAdapter, verifiedAudio }
