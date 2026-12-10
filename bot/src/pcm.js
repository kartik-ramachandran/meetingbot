// The meeting's audio as raw PCM (16-bit mono) at a chosen rate, from either
// place it can come from: a PulseAudio monitor recorded by ffmpeg (the Linux
// container), or the page itself (Windows; see page-audio.js).
//
// Returns { stream, stop }, where stream emits 'data' with Buffers.

import { spawn } from 'node:child_process'

export function openPcm(source, rate, { filter, label = 'audio' } = {}) {
  if (typeof source !== 'string') return source.open(rate, { level: Boolean(filter) })
  const proc = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'pulse', '-i', source,
    ...(filter ? ['-af', filter] : []),
    '-ac', '1', '-ar', String(rate), '-f', 's16le', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  proc.stderr.on('data', d => console.error(`[${label}]`, String(d).trim()))
  proc.on('error', error => console.error(`[${label}] audio unavailable:`, error.message))
  return { stream: proc.stdout, stop: () => { if (proc.exitCode === null) proc.kill('SIGTERM') } }
}
