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
 * microphone, and the last words settle into the message. Sending the message ends it at once,
 * and another can't start until that message has left the message box.
 */

export type DictationState =
  | 'off'
  /** Asking main, or opening the microphone */
  | 'starting'
  | 'listening'
  /** The microphone closed: the last words are on their way. */
  | 'settling'

export const useDictation = create<{ state: DictationState }>(() => ({ state: 'off' }))

const set = (state: DictationState) => useDictation.setState({ state })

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
  const answer = await gui
    .startDictation()
    .catch(() => ({ message: 'Dictation didn’t start. Try again.' }))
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

/** Follows dictation's words from main, until the returned function is called. */
export function watchDictation() {
  const stop = gui.onDictation((update) => {
    if (isDictationUpdate(update)) applyDictation(update)
  })
  return () => {
    stop()
    stopDictation()
  }
}
