import { MAX_VOICE_COMMENT_MS } from '../shared/bounded'
import type { DictationStart, DictationUpdate } from '../shared/voice'
import {
  GETTING_MODEL,
  type ListenEnd,
  type Listener,
  MICROPHONE_OFF,
  MODEL_READY,
  NO_MODEL,
  NOT_HEARD,
  type VoiceDeps,
  voiceDeps,
} from './voice'

/**
 * Dictation: the message box's microphone button. The chat page asks to start; when Gui may
 * listen, main starts the same transcriber as Voice mode (`listen`), lets that page open the
 * microphone once, and gives it an id; the page sends what it hears under that id, and the
 * words come back to it as they're heard, to write into the message. The page stops it; or
 * it stops itself after MAX_VOICE_COMMENT_MS, as a Voice mode comment does.
 *
 * Audio only passes through: it's written to the transcriber as it comes, never kept.
 */

/** The chat page dictation is for */
export interface DictationPage {
  send(update: DictationUpdate): void
  /** Lets the page open the microphone once, for `id`; returns how to take that back. */
  arm(id: number): () => void
  /** Names to expect: the preview page's (`ProjectTab.speechHints`) */
  hints(): Promise<string[]>
}

interface Session {
  id: number
  listener: Listener
  disarm(): void
  /** Cancels the stop at MAX_VOICE_COMMENT_MS */
  longest(): void
  /** The page stopped it: the last words are settling. */
  stopping: boolean
}

/** Each dictation's id, across pages, so audio for one never reaches another */
let ids = 0

/** One chat page's dictation: at most one at a time */
export class Dictation {
  private session: Session | null = null
  /** Starts since the last start that got this far: one that was overtaken gives up. */
  private starts = 0

  constructor(
    private readonly page: DictationPage,
    private readonly deps: VoiceDeps = voiceDeps,
  ) {}

  async start(): Promise<DictationStart> {
    this.cancel()
    const start = ++this.starts
    const unavailable = this.deps.unavailable()
    if (unavailable) return { message: unavailable }
    const [allowed, hints] = await Promise.all([this.deps.microphone(), this.page.hints()])
    if (!allowed) return { message: MICROPHONE_OFF }
    // Another start, or a cancel, came while it asked for the microphone.
    if (start !== this.starts) return { message: '' }
    const id = ++ids
    const session = { id, stopping: false } as Session
    session.disarm = this.page.arm(id)
    this.session = session
    session.longest = this.deps.later(MAX_VOICE_COMMENT_MS, () => this.stop(id))
    session.listener = this.deps.listen(
      {
        ready: () => {},
        heard: (text, final) => {
          if (this.session === session) this.page.send({ id, kind: 'heard', text, final })
        },
        ended: (end) => this.ended(session, end),
      },
      hints,
    )
    return { id }
  }

  /** What the microphone heard for `id` */
  audio(id: number, pcm: Uint8Array): boolean {
    if (this.session?.id !== id || this.session.stopping) return false
    this.session.listener.write(pcm)
    return true
  }

  /** The microphone closed: the last words settle, then it's done. */
  stop(id: number) {
    const session = this.session
    if (session?.id !== id || session.stopping) return
    session.stopping = true
    session.disarm()
    session.longest()
    session.listener.finish()
  }

  /** Stops it now: nothing more comes from it (the page went away). */
  cancel() {
    this.starts++
    const session = this.session
    if (!session) return
    this.session = null
    session.disarm()
    session.longest()
    session.listener.cancel()
  }

  private ended(session: Session, end: ListenEnd) {
    if (this.session !== session) return
    this.session = null
    session.disarm()
    session.longest()
    const { id } = session
    if (end.kind === 'done') {
      this.page.send({ id, kind: 'done' })
      return
    }
    if (end.kind === 'model') {
      // The words wait for the model: it downloads once, then a click starts again.
      this.page.send({ id, kind: 'stopped', message: GETTING_MODEL })
      void this.deps
        .prepare()
        .then((ready) =>
          this.page.send({ id, kind: 'stopped', message: ready ? MODEL_READY : NO_MODEL }),
        )
      return
    }
    this.page.send({
      id,
      kind: 'stopped',
      message: end.kind === 'unavailable' ? end.reason : NOT_HEARD,
    })
  }
}
