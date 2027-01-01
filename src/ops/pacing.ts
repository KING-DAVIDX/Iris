/** Human-like pacing and jitter for outgoing WhatsApp messages. */
export class OutgoingPacer {
  private lastSentAt = 0
  private tail: Promise<void> = Promise.resolve()

  constructor(
    private readonly minDelayMs: number,
    private readonly jitterMs: number
  ) {}

  schedule<T>(send: () => Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      const now = Date.now()
      const delay =
        this.minDelayMs + Math.floor(Math.random() * Math.max(0, this.jitterMs))
      const wait = this.lastSentAt === 0 ? 0 : Math.max(0, this.lastSentAt + delay - now)
      if (wait > 0) await sleep(wait)
      try {
        return await send()
      } finally {
        this.lastSentAt = Date.now()
      }
    })
    // Keep the queue alive even if one send fails.
    this.tail = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
