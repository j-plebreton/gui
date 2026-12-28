// gui-transcribe for Windows: transcribes speech on this computer with whisper.cpp, for a
// narrated preview recording, or in Voice mode what's said while it's said. It keeps
// native/transcribe/main.swift's command line, output and exit codes, so Gui runs either the
// same way (src/main/transcribe.ts, src/main/voice.ts). Gui runs it as Node, in its own
// Electron (ELECTRON_RUN_AS_NODE), with GUI_WHISPER_HOME naming the folder whisper.cpp and its
// models are kept in.
//
//   gui-transcribe <audio.wav> [--locale en-US]
//   gui-transcribe --prepare [--locale en-US]
//   gui-transcribe --listen [--locale en-US] [--hint words]...
//
// --prepare downloads whisper.cpp and the language's models, if they aren't here yet. It
// prints { "file": true } once a file can be transcribed, while the listening model may still
// come. A file downloads them too, if it must. --listen never downloads: without them it exits
// 5 at once. Each download is pinned, and checked against its SHA-256.
//
// A file prints one JSON object to stdout:
//   { "locale": "en-US", "segments": [{ "start": ms, "end": ms, "text": "…",
//     "words": [{ "start": ms, "end": ms, "text": "…" }] }] }
//
// --listen hears raw 16 kHz mono 16-bit little-endian PCM from stdin, as it comes, and prints
// one JSON object per line as it hears: { "ready": true } once it's listening (audio that came
// before waited for it), then { "text": "…", "final": false } with everything heard so far,
// `final` once that much has settled. whisper.cpp doesn't stream: the model stays loaded in a
// whisper-server on loopback, which hears the words since the last settled ones again every
// second or so, and a pause settles them (hearing.ts). The end of stdin settles the last
// words, then it exits 0.
//
// Exit codes: 0 done, 2 bad arguments, 3 unavailable on this computer, 4 language unsupported,
// 5 the language's model isn't on this computer yet (--listen), 1 anything else. Errors go to
// stderr as one line.

import { type ChildProcess, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { availableParallelism, homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import {
  Feed,
  HEAR_EVERY_MS,
  type Heard,
  Hearing,
  notSpeech,
  segments,
  type WhisperSegment,
  wav,
} from './hearing'

interface Pinned {
  url: string
  sha256: string
  size: number
}

/** whisper.cpp's x64 CPU build, with whisper-cli and whisper-server: ~9 MB. */
const WHISPER_BUILD = 'b5907'
const WHISPER: Pinned = {
  url: `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_BUILD}/whisper-bin-x64.zip`,
  sha256: 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b',
  size: 9_168_428,
}

interface Model extends Pinned {
  name: string
}

/** The models, at one commit of ggerganov/whisper.cpp on Hugging Face */
const MODEL_REVISION = '5359861c739e955e79d9a303bcbc70fb988958b1'
const model = (name: string, sha256: string, size: number): Model => ({
  name,
  url: `https://huggingface.co/ggerganov/whisper.cpp/resolve/${MODEL_REVISION}/ggml-${name}.bin`,
  sha256,
  size,
})

/**
 * A recording is heard once, after it's made: the small model (~190 MB), which hears better.
 * Voice mode hears the same words again every second or so: the base model (~150 MB), which
 * keeps up on a CPU. English has models of its own, which hear it better than the
 * multilingual ones.
 */
const MODELS = {
  english: {
    file: model(
      'small.en-q5_1',
      'bfdff4894dcb76bbf647d56263ea2a96645423f1669176f4844a1bf8e478ad30',
      190_098_681,
    ),
    live: model(
      'base.en',
      'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002',
      147_964_211,
    ),
  },
  other: {
    file: model(
      'small-q5_1',
      'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb',
      190_085_487,
    ),
    live: model(
      'base',
      '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe',
      147_951_465,
    ),
  },
}

/** The languages whisper hears, by ISO 639-1 code (whisper.cpp's g_lang) */
const LANGUAGES = new Set(
  (
    'en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no ' +
    'th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br eu is hy ne mn bs kk sq sw ' +
    'gl mr pa si km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl ' +
    'mg as tt haw ln ha ba jw su yue'
  ).split(' '),
)

/** Words a designer says that the recognizer hears wrong without a hint (main.swift's) */
const DESIGN_WORDS = [
  'px',
  'pixels',
  'padding',
  'margin',
  'kerning',
  'tracking',
  'leading',
  'line height',
  'letter spacing',
  'border radius',
  'drop shadow',
  'z-index',
  'flexbox',
  'grid',
  'gap',
  'sans serif',
  'serif',
  'Inter',
  'hero',
  'CTA',
  'nav',
  'dropdown',
  'tagline',
  'opacity',
  'contrast',
  'heading',
  'button',
  'card',
]

class Exit extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message)
  }
}

function fail(message: string, code: number): never {
  throw new Exit(message, code)
}

const home = () =>
  process.env.GUI_WHISPER_HOME ||
  join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Gui', 'whisper')
const binDir = () => join(home(), `whisper-${WHISPER_BUILD}`)
const exe = (name: string) => join(binDir(), 'Release', `${name}.exe`)
const modelPath = (pinned: Model) => join(home(), 'models', `ggml-${pinned.name}.bin`)

/**
 * `file` as whisper.cpp is given it: from the folder it's started in (`home`). It takes its
 * arguments in the system's code page and reads them as UTF-8, so a path through a user's
 * folder named José isn't found.
 */
const fromHome = (file: string) => relative(home(), file)

/** At most 8 threads: more were slower, measured on a 20-thread i7-12700F. */
const threads = () => String(Math.max(1, Math.min(8, availableParallelism() - 2)))

interface Language {
  /** BCP 47, as the output's `locale` */
  locale: string
  /** whisper's language code */
  code: string
  models: (typeof MODELS)['english']
}

/** Languages Windows and whisper have different codes for: Norwegian Bokmål, Filipino, Javanese */
const WHISPER_CODES: Record<string, string> = { nb: 'no', fil: 'tl', jv: 'jw' }

function language(requested: string): Language {
  const locale = requested.replace(/_/g, '-')
  const given = locale.split('-')[0].toLowerCase()
  const code = WHISPER_CODES[given] ?? given
  if (!LANGUAGES.has(code)) fail(`Speech transcription doesn't support ${locale}.`, 4)
  return { locale, code, models: code === 'en' ? MODELS.english : MODELS.other }
}

/**
 * whisper takes a prompt as the words before the audio, and writes like them: a list of words
 * makes it leave out capitals and full stops. So the hints go in a sentence.
 */
export function prompt(hints: string[]) {
  const words = [...DESIGN_WORDS, ...hints]
  return `Notes on a design: ${words.slice(0, -1).join(', ')} and ${words.at(-1)}.`
}

// MARK: Getting whisper.cpp and the models

/** A download untouched this long was cut off (Gui quit), and nothing will finish it. */
const STALE_MS = 60 * 60_000

/** Removes what downloads that were cut off left behind; one under way is still being written. */
async function clearStale() {
  for (const folder of [home(), join(home(), 'models')]) {
    for (const name of await readdir(folder).catch(() => [])) {
      if (!/\.(part|zip)$/.test(name)) continue
      const path = join(folder, name)
      const info = await stat(path).catch(() => null)
      if (info && Date.now() - info.mtimeMs > STALE_MS)
        await rm(path, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

/** Downloads `pinned` to `file`, and puts it there only once its size and SHA-256 check out. */
async function download(pinned: Pinned, file: string) {
  const part = `${file}.${randomUUID()}.part`
  await clearStale()
  try {
    const response = await fetch(pinned.url, { redirect: 'follow' })
    if (!response.ok || !response.body)
      fail(`Couldn't download ${pinned.url}: HTTP ${response.status}.`, 1)
    const hash = createHash('sha256')
    let size = 0
    const body = Readable.fromWeb(response.body as WebReadableStream)
    body.on('data', (chunk: Buffer) => {
      size += chunk.length
      hash.update(chunk)
      if (size > pinned.size) body.destroy(new Error(`${pinned.url} is larger than expected.`))
    })
    await pipeline(body, createWriteStream(part))
    const sha256 = hash.digest('hex')
    if (size !== pinned.size || sha256 !== pinned.sha256)
      fail(`${pinned.url} isn't the file Gui expects (SHA-256 ${sha256}).`, 1)
    await rename(part, file)
  } finally {
    await rm(part, { force: true })
  }
}

function run(command: string, args: string[]) {
  return new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: home(),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8')
    })
    child.once('error', reject)
    child.once('close', (code) => resolve({ code, stderr }))
  })
}

const lastLine = (text: string) => text.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? ''

async function getWhisper() {
  if (existsSync(exe('whisper-cli')) && existsSync(exe('whisper-server'))) return
  await mkdir(home(), { recursive: true })
  const zip = join(home(), `whisper-${WHISPER_BUILD}.${randomUUID()}.zip`)
  // Unpacked beside the folder it becomes, then moved into place whole.
  const unpacking = `${binDir()}.${randomUUID()}.part`
  try {
    await download(WHISPER, zip)
    await mkdir(unpacking, { recursive: true })
    // Windows' own bsdtar reads zip files (Windows 10 1803 and later).
    const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    const { code, stderr } = await run(tar, ['-xf', zip, '-C', unpacking])
    if (code !== 0) fail(`Couldn't unpack whisper.cpp: ${lastLine(stderr)}`, 1)
    if (!existsSync(join(unpacking, 'Release', 'whisper-server.exe')))
      fail("whisper.cpp's download had no whisper-server.", 1)
    // Another transcriber may have got it meanwhile.
    if (existsSync(exe('whisper-server'))) return
    await rm(binDir(), { recursive: true, force: true })
    await rename(unpacking, binDir())
  } finally {
    await rm(unpacking, { recursive: true, force: true })
    await rm(zip, { force: true })
  }
}

async function getModel(pinned: Model) {
  const file = modelPath(pinned)
  if (existsSync(file)) return file
  await mkdir(join(home(), 'models'), { recursive: true })
  await download(pinned, file)
  return file
}

async function prepare(lang: Language) {
  // Here too, as a launch with everything downloaded gets no further.
  await clearStale()
  await getWhisper()
  await getModel(lang.models.file)
  process.stdout.write(`${JSON.stringify({ file: true })}\n`)
  await getModel(lang.models.live)
}

// MARK: A file

async function transcribeFile(file: string, lang: Language) {
  if (!existsSync(file)) fail(`There's no file at ${file}.`, 1)
  await getWhisper()
  const weights = await getModel(lang.models.file)
  const out = await mkdtemp(join(tmpdir(), 'gui-transcribe-'))
  try {
    const base = join(out, 'transcript')
    const { code, stderr } = await run(exe('whisper-cli'), [
      ...['-m', fromHome(weights), '-f', fromHome(file), '-l', lang.code, '-t', threads()],
      // Greedy: beam search took 4 s of a 9 s clip's 6 s, for the same words.
      ...['-bs', '1', '-bo', '1', '--prompt', prompt([]), '-np', '-ojf'],
      ...['-of', fromHome(base)],
    ])
    if (code !== 0) fail((lastLine(stderr) || 'whisper-cli failed.').slice(0, 200), 1)
    const data = JSON.parse(await readFile(`${base}.json`, 'latin1')) as {
      transcription?: WhisperSegment[]
    }
    return { locale: lang.locale, segments: segments(data.transcription ?? []) }
  } finally {
    await rm(out, { recursive: true, force: true })
  }
}

// MARK: Listening

function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() =>
        typeof address === 'object' && address
          ? resolve(address.port)
          : reject(new Error('No port.')),
      )
    })
  })
}

/** whisper-server on loopback, with the model loaded */
class Server {
  private constructor(
    private readonly child: ChildProcess,
    private readonly port: number,
  ) {}

  static async start(weights: string, lang: Language): Promise<Server> {
    const port = await freePort()
    const child = spawn(
      exe('whisper-server'),
      [
        ...['-m', fromHome(weights), '-l', lang.code, '-t', threads()],
        ...['-bs', '1', '-bo', '1', '-nt'],
        ...['--host', '127.0.0.1', '--port', String(port)],
      ],
      { cwd: home(), stdio: 'ignore', windowsHide: true },
    )
    const server = new Server(child, port)
    let exited = false
    const gone = () => {
      exited = true
    }
    child.once('exit', gone)
    child.once('error', gone)
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline && !exited) {
      const ok = await fetch(`http://127.0.0.1:${port}/health`)
        .then((response) => response.ok)
        .catch(() => false)
      if (ok) return server
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    server.stop()
    return fail("whisper-server didn't start.", 1)
  }

  async hear(pcm: Int16Array, hints: string[]): Promise<string> {
    const form = new FormData()
    form.append('file', new Blob([wav(pcm)], { type: 'audio/wav' }), 'audio.wav')
    form.append('response_format', 'json')
    form.append('temperature', '0.0')
    form.append('prompt', prompt(hints))
    const response = await fetch(`http://127.0.0.1:${this.port}/inference`, {
      method: 'POST',
      body: form,
    })
    if (!response.ok) fail(`whisper-server answered HTTP ${response.status}.`, 1)
    const data = (await response.json()) as { text?: string; error?: string }
    if (data.error) fail(data.error.slice(0, 200), 1)
    const text = (data.text ?? '').replace(/\s+/g, ' ').trim()
    return notSpeech(text) ? '' : text
  }

  stop() {
    if (this.child.exitCode === null && !this.child.killed) this.child.kill()
  }
}

async function listen(lang: Language, hints: string[]) {
  const weights = modelPath(lang.models.live)
  if (!existsSync(exe('whisper-server')) || !existsSync(weights))
    fail(`This computer doesn't have the speech model for ${lang.locale} yet.`, 5)
  // Audio that comes while the model loads waits in the feed.
  const feed = new Feed()
  let ended = false
  let wake: (() => void) | null = null
  const nudge = () => {
    const resolve = wake
    wake = null
    resolve?.()
  }
  process.stdin.on('data', (chunk: Buffer) => {
    feed.push(chunk)
    nudge()
  })
  const end = () => {
    ended = true
    nudge()
  }
  process.stdin.once('end', end)
  process.stdin.once('close', end)
  process.stdin.once('error', end)

  const server = await Server.start(weights, lang)
  // A kill of this process ends the server too: libuv puts it in a job object that closes
  // with this process.
  process.once('exit', () => server.stop())
  const hearing = new Hearing(
    feed,
    (pcm) => server.hear(pcm, hints),
    (line: Heard) => process.stdout.write(`${JSON.stringify(line)}\n`),
  )
  process.stdout.write(`${JSON.stringify({ ready: true })}\n`)
  try {
    for (;;) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, HEAR_EVERY_MS)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
        if (ended) nudge()
      })
      // Taken before the step: the input may end while it hears, and the last words settle
      // in a step that knew it had.
      const last = ended
      await hearing.step(last)
      if (last) break
    }
  } finally {
    server.stop()
  }
}

/** The hints to give the recognizer: each --hint once, a short run of words each */
function hintList(given: string[]) {
  const out: string[] = []
  for (const item of given) {
    const words = item.split(/\s+/).filter(Boolean).join(' ')
    if (words && words.length <= 60 && !out.includes(words) && !DESIGN_WORDS.includes(words))
      out.push(words)
  }
  return out.slice(0, 36)
}

async function main(argv: string[]) {
  const args = [...argv]
  const take = (flag: string) => {
    const at = args.indexOf(flag)
    if (at < 0) return null
    if (at + 1 >= args.length) fail(`${flag} needs a value.`, 2)
    return args.splice(at, 2)[1]
  }
  const requested = take('--locale') ?? (Intl.DateTimeFormat().resolvedOptions().locale || 'en-US')
  const hints: string[] = []
  for (let hint = take('--hint'); hint !== null; hint = take('--hint')) hints.push(hint)
  const flag = (name: string) => {
    const at = args.indexOf(name)
    if (at >= 0) args.splice(at, 1)
    return at >= 0
  }
  const preparing = flag('--prepare')
  const listening = flag('--listen')
  const usage =
    'Usage: gui-transcribe <audio file> [--locale xx-YY] | --prepare [--locale xx-YY]' +
    ' | --listen [--locale xx-YY] [--hint words]...'
  if (
    args.length !== (preparing || listening ? 0 : 1) ||
    (preparing && listening) ||
    (hints.length > 0 && !listening)
  )
    fail(usage, 2)
  if (process.platform !== 'win32' || process.arch !== 'x64')
    fail('Speech transcription with whisper.cpp needs Windows on x64.', 3)
  const lang = language(requested)
  if (preparing) return prepare(lang)
  if (listening) return listen(lang, hintList(hints))
  process.stdout.write(JSON.stringify(await transcribeFile(args[0], lang)))
}

/** Exits once what's written to stdout and stderr is out: a pipe may still be taking it. */
function exit(code: number) {
  let waiting = 2
  const done = () => {
    if (--waiting === 0) process.exit(code)
  }
  process.stdout.write('', done)
  process.stderr.write('', done)
}

main(process.argv.slice(2)).then(
  () => exit(0),
  (error: unknown) => {
    const code = error instanceof Exit ? error.code : 1
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${message.split('\n')[0]}\n`)
    exit(code)
  },
)
