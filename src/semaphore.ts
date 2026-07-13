/** Bounds concurrent access to a resource -- here, in-flight requests to the Poster API. */
export class Semaphore {
  private available: number;
  private readonly queue: Array<() => void> = [];

  constructor(maxConcurrency: number) {
    if (maxConcurrency < 1) {
      throw new RangeError('maxConcurrency must be at least 1');
    }
    this.available = maxConcurrency;
  }

  /** Resolves once a slot is free. Call the returned function exactly once to release it. */
  async acquire(): Promise<() => void> {
    if (this.available > 0) {
      this.available -= 1;
      return this.release.bind(this);
    }
    return new Promise<() => void>((resolve) => {
      this.queue.push(() => resolve(this.release.bind(this)));
    });
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
      return;
    }
    this.available += 1;
  }
}
