#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { parseArgs } = require('node:util')

const report = entry => fs.writeSync(1, JSON.stringify(entry) + '\n')

async function main() {
  const { values } = parseArgs({ options: {
    root: { type: 'string', default: 'playlist-private' },
    preview: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    console.log('node playlist-job/cli.cjs [--root DIRECTORY] [--preview]\n' +
      'Read DIRECTORY/config/job.json and optional local source.js. Run once and exit.')
    return 0
  }
  const root = path.resolve(values.root)
  const { run, validateConfig } = require('./job.cjs')
  const { createAdapter } = require('./lx.cjs')
  let config
  try {
    config = validateConfig(JSON.parse(fs.readFileSync(path.join(root, 'config', 'job.json'), 'utf8')))
  } catch {
    report({ error: 'invalid_config', hint: 'Check config/job.json against playlist-job/example.json' })
    return 2
  }
  // Suppress upstream diagnostics which may include URLs or script contents.
  for (const method of ['log', 'info', 'debug', 'warn', 'error']) console[method] = () => {}
  const adapter = createAdapter(root)
  try {
    const result = await run({ root, config, preview: values.preview, ...adapter, report })
    report(result)
    return result.failed ? 1 : 0
  } finally {
    await adapter.close()
  }
}

// Do not leave timers or open connections from a source script running after a batch.
main().then(status => process.exit(status), error => {
  const busy = error?.errcode === 5 || error?.errcode === 6
  report({ error: busy ? 'job_locked' : 'job_failed', code: String(error?.code || 'CHECK_SETUP_OR_STORAGE') })
  process.exit(busy ? 3 : 2)
})
