/**
 * A counting semaphore for one process: at most `limit` holders at once, the
 * rest wait in arrival order. The worker runs as a single process, so this is
 * how it caps uploads and TorBox slots without capping how many downloads run.
 */
export class Semaphore {
  private held = 0;
  private readonly queue: Array<() => void> = [];

  constructor(readonly limit: number) {
    if (!Number.isFinite(limit) || limit < 1) throw new Error(`Semaphore limit must be >= 1 (got ${limit})`);
  }

  /** Holders right now. */
  get active(): number {
    return this.held;
  }

  /** Callers waiting for a slot. */
  get waiting(): number {
    return this.queue.length;
  }

  /** Take a slot if one is free right now, else null. Never waits. */
  tryAcquire(): (() => void) | null {
    if (this.held >= this.limit) return null;
    this.held++;
    return this.releaser();
  }

  /** Wait for a slot. Resolves to a release function, safe to call more than once. */
  acquire(): Promise<() => void> {
    const now = this.tryAcquire();
    if (now) return Promise.resolve(now);
    return new Promise((resolve) => {
      this.queue.push(() => {
        this.held++;
        resolve(this.releaser());
      });
    });
  }

  /** Run `fn` while holding a slot. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private releaser(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.held--;
      const next = this.queue.shift();
      if (next) next();
    };
  }
}
