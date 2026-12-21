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
