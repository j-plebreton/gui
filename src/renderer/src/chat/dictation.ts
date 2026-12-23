import { create } from 'zustand'
import {
  type DictationUpdate,
  isDictationUpdate,
  MICROPHONE_FAILED,
  MICROPHONE_OFF,
  NO_MICROPHONE,
} from '../../../shared/voice'
import { failure, Microphone } from '../app/voice-capture'
import { gui } from '../lib/api'
import { type Place, placeAt, placeWords } from './dictation-place'
import { caretOffset, draftText } from './draft'
import { messageLeaving, replaceDraftText, setNotice, useChat } from './store'

/**
 * Dictation: the message box's microphone button (main/dictation.ts). A click asks main to
 * start; with an id back, the microphone opens here and what it hears goes to main. The words
 * come back as they're heard and are written where the caret was, each time over the words
 * written before, so a guess that firms up replaces itself. Another click closes the
 * microphone, and the last words settle into the message. So does the message box going out of
 * sight: the chat shrinking to its bubble, or hidden. Sending the message ends it at once, and
 * another can't start until that message has left the message box.
 */

export type DictationState =
  | 'off'
  /** Asking main, or opening the microphone */
  | 'starting'
  | 'listening'
  /** The microphone closed: the last words are on their way. */
  | 'settling'

export const useDictation = create<{ state: DictationState }>(() => ({ state: 'off' }))

/**
 * How long the button may spin before it gives up, so it never spins for good. Once the
 * microphone closes, main gives a transcriber that's still loading 60 s, and then 5 s for the
 * last words (START_MS and SETTLE_MS in main/voice.ts), and says when it's over: this is only
 * for when it never says so. Starting may wait for the user to allow the microphone.
 */
const LONGEST_SPIN_MS = { starting: 60_000, settling: 75_000 }
const NOT_STARTED = 'Dictation didn’t start. Try again.'
const NOT_SETTLED = 'Gui didn’t get the last words. Try again.'

let spin: ReturnType<typeof setTimeout> | undefined

function set(state: DictationState) {
  clearTimeout(spin)
  useDictation.setState({ state })
  if (state === 'starting' || state === 'settling')
    spin = setTimeout(() => {
      starts++
      end()
      setNotice(state === 'starting' ? NOT_STARTED : NOT_SETTLED)
    }, LONGEST_SPIN_MS[state])
}

interface Writing extends Place {
  id: number
  microphone: Microphone
  /** The message as it was when the place was found */
  text: string
}

let writing: Writing | null = null
/** Starts so far: one that's overtaken by another, or by a stop, gives up. */
let starts = 0

const FAILED: Record<ReturnType<typeof failure>, string> = {
  denied: MICROPHONE_OFF,
  missing: NO_MICROPHONE,
  failed: MICROPHONE_FAILED,
}

/** The microphone button: starts dictating, or stops. */
export function toggleDictation() {
  const { state } = useDictation.getState()
  if (state === 'listening') stopDictation()
  else if (state === 'off' && !messageLeaving()) void start()
}

async function start() {
  const attempt = ++starts
  set('starting')
  const answer = await gui.startDictation().catch(() => ({ message: NOT_STARTED }))
  if (attempt !== starts) {
    // Stopped while main was starting it: main stops listening too.
    if ('id' in answer) gui.stopDictation(answer.id)
    return
  }
  if ('message' in answer) {
    if (answer.message) setNotice(answer.message)
    set('off')
    return
  }
  const { id } = answer
  const { draft } = useChat.getState()
  const microphone = new Microphone(id, (pcm) => gui.dictationAudio(id, pcm))
  const text = draftText(draft.doc)
  const mine: Writing = {
    id,
    microphone,
    text,
    ...placeAt(text, caretOffset(draft)),
  }
  writing = mine
  set('listening')
  try {
    await microphone.open()
  } catch (cause) {
    if (writing !== mine || microphone.stopped) return
    end()
    gui.stopDictation(id)
    setNotice(FAILED[failure(cause)])
  }
}

/** Closes the microphone: the last words settle into the message. */
export function stopDictation() {
  starts++
  if (!writing) {
    set('off')
    return
  }
  // The last words are already on their way.
  if (useDictation.getState().state === 'settling') return
  writing.microphone.stop()
  gui.stopDictation(writing.id)
  set('settling')
}

/** The message is being sent: dictation is over, and words still on their way are dropped. */
export function endDictation() {
  starts++
  const id = writing?.id
  end()
  if (id !== undefined) gui.stopDictation(id)
}

function end() {
  writing?.microphone.stop()
  writing = null
  set('off')
}

/** Writes `heard` where the words go; stops dictating when the message changed there. */
function write(heard: string) {
  if (!writing) return
  const { draft } = useChat.getState()
  const text = draftText(draft.doc)
  const caret = caretOffset(draft)
  // Nothing's written yet, so the place is only a promise: the user may have typed since.
  const place = writing.written || text === writing.text ? writing : placeAt(text, caret)
  const placed = placeWords(text, place, heard, caret)
  if (!placed) {
    const { id } = writing
    end()
    gui.stopDictation(id)
    return
  }
  if (placed.written === writing.written) return
  replaceDraftText(placed.text, placed.caret)
  Object.assign(writing, place, { text: placed.text, written: placed.written })
}

export function applyDictation(update: DictationUpdate) {
  // Why it stopped, or that the speech model is ready, even after it's over.
  if (update.kind === 'stopped' && update.message) setNotice(update.message)
  if (writing?.id !== update.id) return
  if (update.kind === 'heard') write(update.text)
  else end()
}

/**
 * Follows dictation's words from main, until the returned function is called. For as long as
 * the page is there, not the message box: that isn't mounted while the panel is a bubble, and
 * the last words, or that it's over, may come then.
 */
export function watchDictation() {
  const stops = [
    gui.onDictation((update) => {
      if (isDictationUpdate(update)) applyDictation(update)
    }),
    // Nobody can see the chat: it's hidden, or its tab or window is.
    useChat.subscribe((state, previous) => {
      if (previous.seen && !state.seen) stopDictation()
    }),
  ]
  return () => {
    for (const stop of stops) stop()
    stopDictation()
  }
}
