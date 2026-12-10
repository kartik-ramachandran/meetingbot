// Whisper and Kokoro, shipped inside the app so transcripts and Buddy's voice
// are free and stay on the computer (see server/local-speech.js).
//
// Each file is downloaded once into desktop/.speech-cache (not in git, about
// 590 MB), checked against the SHA-256 below, then unpacked into the staged
// app as speech/whisper and speech/kokoro. To move to a newer release, change
// the address and its hash together.

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, rmSync, cpSync, renameSync, writeFileSync, readdirSync } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

const DOWNLOADS = {
  // whisper.cpp's Windows CPU build (MIT): whisper-server.exe and its DLLs.
  whisper: { file: 'whisper-bin-x64-b5454.zip', url: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-x64.zip',
    sha256: '6ba69e3482d7826214f90a6a9c84ca07782aec1e1d0c6a7c30c994fd5d816ccb' },
  // Whisper small, English only, quantised for whisper.cpp (MIT).
  model: { file: 'ggml-small.en-q5_1.bin', url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en-q5_1.bin',
    sha256: 'bfdff4894dcb76bbf647d56263ea2a96645423f1669176f4844a1bf8e478ad30' },
  // Silero voice activity detection for whisper.cpp (MIT): skips silences.
  vad: { file: 'ggml-silero-v5.1.2.bin', url: 'https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin',
    sha256: '29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf' },
  // Kokoro 82M v1.0 for sherpa-onnx (Apache-2.0). The full-precision model:
  // the int8 one is smaller but twice as slow on a desktop CPU.
  kokoro: { file: 'kokoro-multi-lang-v1_0.tar.bz2', url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_0.tar.bz2',
    sha256: 'c5f7e2d2caf082bc1d20fb70334a61d99d20b484500aad32e7cf84c128ea3298' },
  // Node.js LTS (MIT), to run Kokoro: Electron's memory sandbox refuses the
  // audio buffers sherpa-onnx returns. Hash from nodejs.org's SHASUMS256.txt.
  node: { file: 'node-v24.21.0-win-x64.zip', url: 'https://nodejs.org/dist/v24.21.0/node-v24.21.0-win-x64.zip',
    sha256: '158f7685b44de51f6c0df1d153526cbcd3e1bc739a8dfc607721cef75de9e541' },
}

// Windows' own tar unpacks .zip and .tar.bz2; Git's tar, earlier on PATH in Git Bash, does not.
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')

async function sha256(file) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return hash.digest('hex')
}

async function fetchChecked(cache, { file, url, sha256: expected }) {
  const target = path.join(cache, file)
  if (existsSync(target) && await sha256(target) === expected) return target
  console.log(`downloading ${url}`)
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`${url} answered ${res.status}`)
  const partial = `${target}.partial`
  await pipeline(Readable.fromWeb(res.body), createWriteStream(partial))
  const actual = await sha256(partial)
  if (actual !== expected) {
    rmSync(partial, { force: true })
    throw new Error(`${file} is not the file expected (SHA-256 ${actual}); if the release changed on purpose, update its hash in scripts/speech.mjs`)
  }
  renameSync(partial, target)
  return target
}

/** Download (once) and lay out Whisper and Kokoro in `out`. */
export async function stageSpeech(cache, out) {
  mkdirSync(cache, { recursive: true })
  const got = {}
  for (const [key, download] of Object.entries(DOWNLOADS)) got[key] = await fetchChecked(cache, download)

  rmSync(out, { recursive: true, force: true })
  const work = path.join(cache, 'unpacked')
  rmSync(work, { recursive: true, force: true })
  mkdirSync(work, { recursive: true })

  // Whisper: only the server and the libraries it loads.
  execFileSync(TAR, ['-xf', got.whisper, '-C', work])
  const release = path.join(work, 'Release')
  const whisper = path.join(out, 'whisper')
  mkdirSync(whisper, { recursive: true })
  for (const name of readdirSync(release)) {
    if (name === 'whisper-server.exe' || name === 'whisper.dll' || /^ggml.*\.dll$/i.test(name)) cpSync(path.join(release, name), path.join(whisper, name))
  }
  cpSync(got.model, path.join(whisper, 'model.bin'))
  cpSync(got.vad, path.join(whisper, 'vad.bin'))

  // Kokoro: the model, its voices, and what it needs for English.
  execFileSync(TAR, ['-xjf', got.kokoro, '-C', work])
  const unpacked = path.join(work, 'kokoro-multi-lang-v1_0')
  const kokoro = path.join(out, 'kokoro')
  mkdirSync(kokoro, { recursive: true })
  for (const name of ['model.onnx', 'voices.bin', 'tokens.txt', 'lexicon-us-en.txt', 'LICENSE']) cpSync(path.join(unpacked, name), path.join(kokoro, name))
  cpSync(path.join(unpacked, 'espeak-ng-data'), path.join(kokoro, 'espeak-ng-data'), { recursive: true })

  // Node: just the program and its licence.
  const nodeFolder = path.basename(DOWNLOADS.node.file, '.zip')
  execFileSync(TAR, ['-xf', got.node, '-C', work, `${nodeFolder}/node.exe`, `${nodeFolder}/LICENSE`])
  mkdirSync(path.join(out, 'node'), { recursive: true })
  for (const name of ['node.exe', 'LICENSE']) cpSync(path.join(work, nodeFolder, name), path.join(out, 'node', name))
  rmSync(work, { recursive: true, force: true })

  writeFileSync(path.join(out, 'NOTICE.txt'), `Speech engines shipped with Buddy, so transcripts and its voice stay on this computer.

whisper.cpp ${DOWNLOADS.whisper.url}
  MIT licence, https://github.com/ggml-org/whisper.cpp
Whisper small.en (OpenAI), as ${DOWNLOADS.model.url}
  MIT licence
Silero VAD, as ${DOWNLOADS.vad.url}
  MIT licence
Kokoro-82M v1.0 (hexgrad), packaged by sherpa-onnx: ${DOWNLOADS.kokoro.url}
  Apache 2.0 licence; espeak-ng-data from espeak-ng (GPL-3.0), https://github.com/espeak-ng/espeak-ng
Node.js, as ${DOWNLOADS.node.url}, to run Kokoro
  MIT licence (node/LICENSE)
`)
  console.log(`staged Whisper and Kokoro in ${out}`)
}
