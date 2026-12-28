import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app } from 'electron'
import { z } from 'zod'
import { IS_WINDOWS, THIS_COMPUTER, YOUR_COMPUTER } from '../shared/platform'
import { type ChildProcess, type SpawnProcessOptions, spawnProcess } from './process'

/**
 * Transcribes a narrated recording's audio on this computer, through the gui-transcribe helper.
 * On a Mac that's Apple's SpeechAnalyzer (macOS 26+; native/transcribe, scripts/build-native.sh),
 * and the system downloads a language's model the first time. On Windows it's whisper.cpp
 * (native/whisper), which Gui's own Electron runs as Node; it downloads whisper.cpp and the
 * language's models into Gui's data folder the first time. Either way nothing leaves the machine.
 */

export interface TranscriptWord {
  start: number
  end: number
  text: string
}

export interface TranscriptSegment {
  start: number
  end: number
  text: string
  words: TranscriptWord[]
}

/** Times are ms from the clip's start, the frames' and the timeline's clock. */
export interface Transcript {
  engine: 'apple' | 'whisper'
  locale: string
  segments: TranscriptSegment[]
}

const TIMEOUT_MS = 3 * 60_000
const MAX_OUTPUT = 4 * 1024 * 1024

const ms = z
  .number()
  .finite()
  .min(0)
  .max(24 * 60 * 60 * 1000)
const word = z.object({ start: ms, end: ms, text: z.string().max(200) })
const output = z.object({
  locale: z.string().max(40),
  segments: z
    .array(
      z.object({
        start: ms,
        end: ms,
        text: z.string().max(10_000),
        words: z.array(word).max(5000).default([]),
      }),
    )
    .max(5000),
})

export class TranscribeError extends Error {}

export function transcriberPath() {
  // Built with the main process (electron.vite.config.ts), beside it in out/main.
  if (IS_WINDOWS) return fileURLToPath(new URL('./gui-transcribe.js', import.meta.url))
  return app.isPackaged
    ? join(process.resourcesPath, 'bin', 'gui-transcribe')
    : join(app.getAppPath(), 'native', '.build', 'gui-transcribe')
}

/** A transcriber that's a script, which Gui's own Electron runs as Node: whisper.cpp's */
const isScript = (helper: string) => /\.[cm]?js$/.test(helper)

/** Where the whisper.cpp transcriber keeps whisper.cpp and its models */
function whisperHome() {
  return join(app.getPath('userData'), 'whisper')
}

/**
 * Starts the transcriber `helper` with `args`: a program, or a script that Gui's Electron runs
 * as Node (`process.execPath`; Bun's under the tests). What a script starts ends with it, as
 * libuv puts a Windows child in a job object that's closed when its parent ends, so killing
 * it alone is enough.
 */
export function spawnTranscriber(
  helper: string,
  args: string[],
  options: SpawnProcessOptions,
): ChildProcess {
  // A script that isn't there doesn't start, as a program that isn't there doesn't (ENOENT),
  // where Electron would start and fail to find it.
  if (!isScript(helper) || !existsSync(helper)) return spawnProcess(helper, args, options)
  return spawnProcess(process.execPath, [helper, ...args], {
    ...options,
    extra: { ...options.extra, ELECTRON_RUN_AS_NODE: '1', GUI_WHISPER_HOME: whisperHome() },
  })
}

/** Why this computer can't transcribe at all, or null when it may. */
export function transcriptionUnavailable(): string | null {
  if (IS_WINDOWS) return process.arch === 'x64' ? null : 'Transcripts need Windows on x64.'
  if (process.platform !== 'darwin') return 'Transcripts need macOS or Windows.'
  const major = Number(process.getSystemVersion().split('.')[0])
  if (Number.isFinite(major) && major < 26) return 'Transcripts need macOS 26 or later.'
  return null
}

/**
 * The model download can be large; the helper gives up rather than run on. whisper.cpp's gives
 * up by itself once nothing more comes, so a slow connection has the time it takes.
 */
const PREPARE_TIMEOUT_MS = IS_WINDOWS ? 3 * 60 * 60_000 : 15 * 60_000
/** A clip waits this long for the model, as its message can't be sent meanwhile. */
const CLIP_WAIT_MS = 15 * 60_000
let preparing: Promise<boolean> | null = null
let prepared = false
/** While it's `preparing`: resolves once a file can be transcribed, or it ended. */
let fileReady: Promise<unknown> = Promise.resolve()

/**
 * Gets this computer's speech model for the user's language before the first narrated clip, or the
 * first comment said aloud, needs it: the system downloads it once and keeps it. Runs once a
 * launch (again if it failed), and stops when Gui quits. Resolves with whether the model is here.
 */
export function prepareTranscription(helper = transcriberPath()): Promise<boolean> {
  if (prepared) return Promise.resolve(true)
  if (transcriptionUnavailable()) return Promise.resolve(false)
  if (preparing) return preparing
  let ready = () => {}
  fileReady = new Promise<void>((resolve) => {
    ready = resolve
  })
  const getting = new Promise<boolean>((resolve) => {
    const child = spawnTranscriber(helper, ['--prepare'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: PREPARE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    })
    const stop = () => child.kill('SIGKILL')
    app.once('will-quit', stop)
    let over = false
    const done = (ok: boolean) => {
      if (over) return
      over = true
      if (preparing === getting) preparing = null
      prepared = ok
      app.off('will-quit', stop)
      ready()
      resolve(ok)
    }
    // whisper.cpp's says when the model for files is here, and goes on to the listening one.
    child.stdout?.on('data', ready)
    child.once('error', (error) => {
      console.error('[gui] could not get the speech model ready', error)
      done(false)
    })
    child.once('close', (code) => done(code === 0))
  })
  preparing = getting
  return getting
}

/** Why the transcriber can't be used, when its file is missing from this copy of Gui */
export const TRANSCRIBER_MISSING = 'The transcriber is missing from this copy of Gui.'

const EXIT_MESSAGES: Record<number, string> = {
  3: `Speech transcription is unavailable on ${THIS_COMPUTER}.`,
  4: `Speech transcription doesn’t support ${YOUR_COMPUTER}’s language yet.`,
}

/** The last line of a transcriber's stderr: on Windows, Electron may write lines before it. */
const lastLine = (text: string) => text.split(/\r?\n/).filter(Boolean).at(-1) ?? ''

/** What the transcriber's exit `code` means for the user, when it says it can't hear at all */
export function transcriberExitMessage(code: number): string | null {
  return EXIT_MESSAGES[code] ?? null
}

/** The transcriber had no speech model after all: the next `prepareTranscription` gets it. */
export function modelMissing() {
  prepared = false
}

/** Waits for a file's speech model that's on its way, unless `signal` stops it. */
async function modelReady(signal: AbortSignal) {
  if (!preparing || signal.aborted) return
  let late = false
  let stop = () => {}
  const stopped = new Promise<void>((resolve) => {
    stop = resolve
    signal.addEventListener('abort', stop, { once: true })
  })
  const timer = setTimeout(() => {
    late = true
    stop()
  }, CLIP_WAIT_MS)
  await Promise.race([fileReady, stopped])
  clearTimeout(timer)
  signal.removeEventListener('abort', stop)
  if (late) throw new TranscribeError('The speech model is still downloading.')
}

function runTranscriber(helper: string, args: string[], signal: AbortSignal) {
  return new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
    const child = spawnTranscriber(helper, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let size = 0
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_OUTPUT) child.kill('SIGKILL')
      else out.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (err.reduce((total, part) => total + part.length, 0) < 4096) err.push(chunk)
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.name === 'AbortError') reject(new TranscribeError('Transcription stopped.'))
      else if (error.code === 'ENOENT') reject(new TranscribeError(TRANSCRIBER_MISSING))
      else reject(error)
    })
    child.on('close', (exitCode) =>
      resolve({
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8').trim(),
        code: exitCode,
      }),
    )
  })
}

export async function transcribe(
  file: string,
  signal: AbortSignal,
  helper = transcriberPath(),
  hints: readonly string[] = [],
): Promise<Transcript> {
  const unavailable = transcriptionUnavailable()
  if (unavailable) throw new TranscribeError(unavailable)
  // Not a second download of it, within the time that's meant for the words.
  await modelReady(signal)
  if (signal.aborted) throw new TranscribeError('Transcription stopped.')
  // Names to expect: whisper.cpp's transcriber takes them for a file; Apple's, only to listen.
  const args = [file]
  if (isScript(helper))
    for (const hint of hints) if (!hint.trimStart().startsWith('-')) args.push('--hint', hint)
  let ran = await runTranscriber(helper, args, signal)
  if (ran.code === 5 && !signal.aborted) {
    // It could only hear on the graphics card, which can't now: the processor's model comes.
    modelMissing()
    void prepareTranscription(helper)
    await modelReady(signal)
    if (!signal.aborted) ran = await runTranscriber(helper, args, signal)
  }
  const { stdout, stderr, code } = ran
  if (signal.aborted) throw new TranscribeError('Transcription stopped.')
  if (code !== 0) {
    throw new TranscribeError(
      (code !== null && EXIT_MESSAGES[code]) ||
        (stderr
          ? `Couldn’t transcribe: ${lastLine(stderr).slice(0, 200)}`
          : 'Couldn’t transcribe the recording.'),
    )
  }
  const parsed = output.safeParse(JSON.parse(stdout || 'null'))
  if (!parsed.success) throw new TranscribeError('Couldn’t read the transcript.')
  return {
    engine: IS_WINDOWS ? 'whisper' : 'apple',
    locale: parsed.data.locale,
    segments: parsed.data.segments
      .map((segment) => ({ ...segment, text: segment.text.trim() }))
      .filter((segment) => segment.text)
      .sort((a, b) => a.start - b.start),
  }
}
