// Recording the meeting.
//
// The audio is taken from the operating system, not from the browser. Chromium
// plays the meeting into a PulseAudio null sink and ffmpeg records that sink's
// monitor, which means we never depend on a page exposing a capturable stream —
// the same code works whether the call is Meet, Teams or Zoom, and keeps
// working when they change their web client.
//
// ffmpeg writes a new file every SEGMENT_SECONDS. Each one is a complete WebM
// with its own header, so it can be transcribed on its own; a single stream cut
// into pieces would leave every piece after the first undecodable.

import { spawn } from 'node:child_process'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'

const SEGMENT_SECONDS = Number(process.env.SEGMENT_SECONDS || 25)

/** Anything smaller than this is silence or a truncated tail. */
const MIN_SEGMENT_BYTES = 4000

export class AudioRecorder {
  /**
   * @param {string} dir     where segments are written
   * @param {string} monitor PulseAudio source to record, e.g. meetsink.monitor
   * @param {(file: string) => Promise<void>} onSegment called once per finished segment
   */
  constructor(dir, monitor, onSegment) {
    this.dir = dir
    this.monitor = monitor
    this.onSegment = onSegment
    this.proc = null
    this.stopped = false
    this.seen = new Set()
    this.watcher = null
  }

  async start() {
    await mkdir(this.dir, { recursive: true })
    this.origin = performance.now()
    this.recordingStartedAt = new Date().toISOString()

    this.proc = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'pulse', '-i', this.monitor,
      // Bring every voice to one loudness before anything else sees it. Meeting
      // audio arrives as quiet as the quietest speaker's microphone, and speech
      // recognition fails on quiet audio: a real "hello, hello" at -50 dB came
      // back as "Thank you." Loudness normalisation keeps adjusting through the
      // call, lifting quiet speakers and holding loud ones back. A flat volume
      // boost does not do this and did not fix it.
      '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11',
      '-ac', '1', '-ar', '16000',                 // mono 16k is plenty for speech and cheap to ship
      '-c:a', 'libopus', '-b:a', '24k',
      '-f', 'segment',
      '-segment_time', String(SEGMENT_SECONDS),
      '-segment_list', path.join(this.dir, 'segments.csv'),
      '-segment_list_type', 'csv',
      '-reset_timestamps', '1',
      path.join(this.dir, 'seg-%05d.webm'),
    ], { stdio: ['ignore', 'ignore', 'pipe'] })

    this.proc.stderr.on('data', d => console.error('[ffmpeg]', String(d).trim()))
    this.proc.on('exit', code => {
      if (!this.stopped) console.error(`[audio] ffmpeg exited early (${code})`)
    })

    // Poll rather than watch: ffmpeg writes the next segment while the previous
    // one is still open, so a file is only finished once a later one exists.
    this.watcher = setInterval(() => this.sweep().catch(() => {}), 2000)
    console.log(`[audio] recording ${this.monitor} in ${SEGMENT_SECONDS}s segments`)
  }

  /** Hand over every segment that ffmpeg has definitely finished with. */
  sweep(options = {}) {
    this.sweeping = (this.sweeping || Promise.resolve()).catch(() => {}).then(() => this.sweepFinished(options))
    return this.sweeping
  }

  async sweepFinished({ final = false } = {}) {
    let files
    try { files = (await readdir(this.dir)).filter(f => f.endsWith('.webm')).sort() }
    catch { return }

    // The newest file is still being written unless we are shutting down.
    const finished = final ? files : files.slice(0, -1)

    for (const name of finished) {
      if (this.seen.has(name)) continue
      this.seen.add(name)

      const full = path.join(this.dir, name)
      try {
        const info = await stat(full)
        if (info.size < MIN_SEGMENT_BYTES) { await rm(full, { force: true }); continue }
        const csv = await readFile(path.join(this.dir, 'segments.csv'), 'utf8').catch(() => '')
        const row = csv.split(/\r?\n/).map(line => line.split(',')).find(parts => path.basename(parts[0]?.replaceAll('"', '') || '') === name)
        const timing = row && Number.isFinite(Number(row[1])) && Number.isFinite(Number(row[2]))
          ? { startMs: Math.max(0, Math.round(Number(row[1]) * 1000)), endMs: Math.round(Number(row[2]) * 1000), recordingStartedAt: this.recordingStartedAt } : null
        await this.onSegment(full, timing)
      } catch (e) {
        console.error('[audio] segment failed:', e.message)
      } finally {
        await rm(full, { force: true }).catch(() => {})
      }
    }
  }

  async stop() {
    this.stopped = true
    if (this.watcher) clearInterval(this.watcher)
    if (this.proc && !this.proc.killed) {
      // SIGINT lets ffmpeg close the open segment properly; killing it outright
      // would leave the last chunk of the meeting unplayable.
      this.proc.kill('SIGINT')
      await new Promise(r => { this.proc.once('exit', r); setTimeout(r, 5000) })
    }
    await this.sweep({ final: true })
    console.log('[audio] stopped')
  }
}

/**
 * A null sink for Chromium to play into, plus its monitor for us to record.
 * Returns the monitor name.
 */
export async function setUpAudio() {
  const sink = 'meetsink'
  await run('pulseaudio', ['--start', '--exit-idle-time=-1']).catch(() => {})
  await run('pactl', ['load-module', 'module-null-sink', `sink_name=${sink}`,
    'sink_properties=device.description=MeetSink'])
  await run('pactl', ['set-default-sink', sink])
  return `${sink}.monitor`
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: 'ignore' })
    p.on('exit', code => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`))))
    p.on('error', reject)
  })
}
