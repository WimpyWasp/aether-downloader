/** Shared by the site iterator and chunk sender for one browser collection. */
export class CollectionControl {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private paused: Promise<void> | null = null;
  private release?: () => void;

  pause(): void {
    this.paused ??= new Promise<void>((resolve) => (this.release = resolve));
  }

  resume(): void {
    this.paused = null;
    this.release?.();
    this.release = undefined;
  }

  cancel(): void {
    this.controller.abort();
    this.resume();
  }

  readonly checkpoint = async (): Promise<void> => {
    while (this.paused) await this.paused;
    this.signal.throwIfAborted();
  };
}
