// One requestAnimationFrame per frame for overlay geometry: every queued read
// runs before every queued write, so layout is measured once per frame.
export class RafScheduler {
  private reads: Array<() => void> = [];
  private writes: Array<() => void> = [];
  private frame: number | null = null;
  /** The frame was requested with the setTimeout fallback (no rAF). */
  private viaTimeout = false;

  /** Queue a read (layout measurement) and an optional write for the next frame. */
  schedule(read: () => void, write?: () => void): void {
    this.reads.push(read);
    if (write) this.writes.push(write);
    if (this.frame !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      this.viaTimeout = false;
      this.frame = requestAnimationFrame(() => this.run());
    } else {
      this.viaTimeout = true;
      this.frame = setTimeout(() => this.run(), 16) as unknown as number;
    }
  }

  private run(): void {
    this.frame = null;
    const reads = this.reads;
    const writes = this.writes;
    this.reads = [];
    this.writes = [];
    for (const r of reads) r();
    for (const w of writes) w();
  }

  cancel(): void {
    if (this.frame !== null) {
      if (this.viaTimeout) clearTimeout(this.frame as unknown as ReturnType<typeof setTimeout>);
      else if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.frame);
    }
    this.frame = null;
    this.reads = [];
    this.writes = [];
  }
}
