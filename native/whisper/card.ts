// Whether whisper.cpp can hear on this computer's graphics card (main.ts's `gpu` kit).

/** CUDA 12.4 needs an NVIDIA driver from 551.61 on, on Windows. */
const CUDA_DRIVER = [551, 61]
/** Less memory than this on the card, and the processor hears instead. */
const GPU_MIN_MIB = 3072

/**
 * Whether there's an NVIDIA card to hear on, from nvidia-smi (which comes with the driver):
 * the first card, with a new enough driver and the memory. `smi` is its answer to
 * `--query-gpu=driver_version,memory.total --format=csv,noheader,nounits`, or null.
 */
export function cardFits(smi: string | null): boolean {
  const first = smi?.trim().split(/\r?\n/)[0]
  if (!first) return false
  const [driver, memory] = first.split(',').map((part) => part.trim())
  const [major, minor] = driver.split('.').map(Number)
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !(Number(memory) >= GPU_MIN_MIB))
    return false
  return major > CUDA_DRIVER[0] || (major === CUDA_DRIVER[0] && minor >= CUDA_DRIVER[1])
}

export type Device = 'cpu' | 'gpu'

/**
 * What hears now, from what's on this computer, or null when nothing is: the card, unless it
 * last failed (`last`) and the processor can. A kit that works is never set aside for one
 * that's still to come; --prepare gets that, and tries the card again.
 */
export function deviceNow(here: Record<Device, boolean>, last: Device | null): Device | null {
  if (here.gpu && last !== 'cpu') return 'gpu'
  return here.cpu ? 'cpu' : null
}

/**
 * Whether whisper.cpp heard on the card, from what it wrote to stderr: without a card it can
 * use, it hears on the processor and says nothing is wrong.
 */
export const heardOnCard = (stderr: string) => /using CUDA\d+ backend/.test(stderr)
/** Whether it already said there's none */
export const noCard = (stderr: string) => stderr.includes('no GPU found')
