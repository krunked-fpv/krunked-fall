// ============================================================================
// Strict fake Web Audio graph for soundtrack tests.
// Throws wherever the real API would (non-finite values, zero exponential ramps,
// double start, connecting nothing) and tracks live sources + connected nodes so
// leaks are observable.
// ============================================================================

function finite(v: number, what: string): void {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError(`non-finite ${what}: ${v}`);
}

export class FakeParam {
  public events: Array<{ type: string; value: number; time: number; extra?: number }> = [];
  constructor(private readonly initial: number) {}

  /** Value after applying every automation event, i.e. where the parameter settles. */
  get value(): number {
    const last = [...this.events].reverse().find((e) => e.type !== 'cancel');
    return last ? last.value : this.initial;
  }
  set value(v: number) {
    this.setValueAtTime(v, 0);
  }
  private push(type: string, value: number, time: number, extra?: number): this {
    finite(value, `${type} value`);
    finite(time, `${type} time`);
    if (time < 0) throw new RangeError(`negative time ${time}`);
    this.events.push({ type, value, time, extra });
    return this;
  }
  setValueAtTime(v: number, t: number): this {
    return this.push('set', v, t);
  }
  linearRampToValueAtTime(v: number, t: number): this {
    return this.push('linear', v, t);
  }
  exponentialRampToValueAtTime(v: number, t: number): this {
    if (v === 0) throw new RangeError('exponential ramp to 0');
    return this.push('exp', v, t);
  }
  setTargetAtTime(v: number, t: number, tc: number): this {
    finite(tc, 'time constant');
    if (tc < 0) throw new RangeError('negative time constant');
    return this.push('target', v, t, tc);
  }
  cancelScheduledValues(t: number): this {
    this.events = this.events.filter((e) => e.time < t);
    return this;
  }
}

export class FakeNode {
  public outs = new Set<unknown>();
  constructor(
    public readonly ctx: FakeAudioContext,
    public readonly kind: string,
  ) {
    ctx.created.push(this);
  }
  connect<T>(dest: T): T {
    if (!dest) throw new TypeError('connect(undefined)');
    this.outs.add(dest);
    this.ctx.connected.add(this);
    return dest;
  }
  disconnect(): void {
    this.outs.clear();
    this.ctx.connected.delete(this);
  }
}

export class FakeSource extends FakeNode {
  public onended: (() => void) | null = null;
  public startedAt: number | null = null;
  public stopAt = Infinity;
  public loop = false;
  public buffer: FakeBuffer | null = null;
  public type = 'sine';
  public frequency = new FakeParam(440);
  public detune = new FakeParam(0);
  public playbackRate = new FakeParam(1);

  start(t = 0): void {
    finite(t, 'start');
    if (this.startedAt !== null) throw new Error('InvalidStateError: started twice');
    this.startedAt = Math.max(t, this.ctx.currentTime);
    this.ctx.live.add(this);
  }
  stop(t = 0): void {
    finite(t, 'stop');
    if (this.startedAt === null) throw new Error('InvalidStateError: stop before start');
    this.stopAt = Math.max(t, this.ctx.currentTime);
  }
  endTime(): number {
    if (this.startedAt === null) return Infinity;
    const natural =
      this.kind === 'buffer' && !this.loop && this.buffer
        ? this.startedAt + this.buffer.duration / this.playbackRate.value
        : Infinity;
    return Math.min(this.stopAt, natural);
  }
}

export class FakeBuffer {
  private readonly data: Float32Array[];
  constructor(
    public readonly numberOfChannels: number,
    public readonly length: number,
    public readonly sampleRate: number,
  ) {
    if (!(length > 0)) throw new RangeError('empty buffer');
    this.data = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  get duration(): number {
    return this.length / this.sampleRate;
  }
  getChannelData(c: number): Float32Array {
    return this.data[c];
  }
}

export class FakeAudioContext {
  static last: FakeAudioContext | null = null;
  public currentTime = 0;
  public state = 'running';
  // Low rate keeps synthesized buffers cheap to compute under test.
  public readonly sampleRate = 8000;
  public readonly created: FakeNode[] = [];
  public readonly connected = new Set<FakeNode>();
  public readonly live = new Set<FakeSource>();
  public readonly destination: FakeNode;

  constructor() {
    this.destination = new FakeNode(this, 'destination');
    FakeAudioContext.last = this;
  }

  private make(kind: string, props: Record<string, unknown>): any {
    return Object.assign(new FakeNode(this, kind), props);
  }
  createGain(): any {
    return this.make('gain', { gain: new FakeParam(1) });
  }
  createBiquadFilter(): any {
    return this.make('biquad', {
      type: 'lowpass',
      frequency: new FakeParam(350),
      Q: new FakeParam(1),
      gain: new FakeParam(0),
      detune: new FakeParam(0),
    });
  }
  createDynamicsCompressor(): any {
    return this.make('compressor', {
      threshold: new FakeParam(-24),
      knee: new FakeParam(30),
      ratio: new FakeParam(12),
      attack: new FakeParam(0.003),
      release: new FakeParam(0.25),
    });
  }
  createWaveShaper(): any {
    return this.make('shaper', { curve: null, oversample: 'none' });
  }
  createStereoPanner(): any {
    return this.make('panner', { pan: new FakeParam(0) });
  }
  createDelay(_max?: number): any {
    return this.make('delay', { delayTime: new FakeParam(0) });
  }
  createConvolver(): any {
    return this.make('convolver', { buffer: null, normalize: true });
  }
  createOscillator(): any {
    return new FakeSource(this, 'osc');
  }
  createBufferSource(): any {
    return new FakeSource(this, 'buffer');
  }
  createBuffer(ch: number, len: number, sr: number): any {
    return new FakeBuffer(ch, len, sr);
  }
  async decodeAudioData(_b: ArrayBuffer): Promise<any> {
    return new FakeBuffer(2, this.sampleRate * 30, this.sampleRate);
  }
  async resume(): Promise<void> {
    this.state = 'running';
  }
  async close(): Promise<void> {
    this.state = 'closed';
  }

  /** Advance the audio clock, firing `onended` on every source that finished. */
  advance(seconds: number): void {
    this.currentTime += seconds;
    for (const src of [...this.live]) {
      if (src.endTime() <= this.currentTime) {
        this.live.delete(src);
        src.onended?.();
      }
    }
  }

  nodes(kind: string): any[] {
    return this.created.filter((n) => n.kind === kind);
  }
}
