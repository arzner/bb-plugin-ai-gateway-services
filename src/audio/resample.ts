// Streaming band-limited resampler: a polyphase Kaiser-windowed sinc.
//
// The output at time n / outRate is a dot product of the input around
// n * inRate / outRate with one phase of the filter. Common rate pairs are
// small ratios (48 kHz -> 16 kHz is 1:3, 44.1 kHz -> 16 kHz is 160:441), so
// every phase is computed exactly once; other pairs use the nearest of 256
// phases. Measured at 48 kHz -> 16 kHz with the defaults: flat to 6 kHz
// (-0.6 dB at 6.5 kHz, -2.2 dB at 7 kHz) and at least 48 dB down from 9 kHz,
// so nothing above 9 kHz folds back into the speech band below 7 kHz.

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  const half = x / 2;
  for (let k = 1; k < 50; k++) {
    term *= (half / k) * (half / k);
    sum += term;
    if (term < sum * 1e-12) break;
  }
  return sum;
}

export interface ResamplerOptions {
  /** Zero crossings of the sinc on each side, at the lower of the two rates. */
  zeroCrossings?: number;
  /** Cut-off as a fraction of the lower rate. */
  cutoff?: number;
  /** Kaiser window shape: larger trades a wider transition band for more stop-band attenuation. */
  beta?: number;
  maxPhases?: number;
}

export class Resampler {
  readonly inRate: number;
  readonly outRate: number;
  private readonly up: number; // L: output steps per `down` input steps
  private readonly down: number; // M
  private readonly phases: number;
  private readonly taps: number;
  private readonly half: number; // taps on each side of the centre
  private readonly table: Float32Array;
  private buffer: Float32Array;
  /** Absolute input index of buffer[0]. */
  private bufferStart: number;
  private bufferLength = 0;
  private inputCount = 0;
  private outputCount = 0;

  constructor(inRate: number, outRate: number, options: ResamplerOptions = {}) {
    if (!(inRate > 0 && outRate > 0) || !Number.isInteger(inRate) || !Number.isInteger(outRate)) {
      throw new RangeError(`Cannot resample from ${inRate} Hz to ${outRate} Hz.`);
    }
    const zeroCrossings = options.zeroCrossings ?? 8;
    const cutoff = options.cutoff ?? 0.47;
    const beta = options.beta ?? 5;
    const maxPhases = options.maxPhases ?? 256;
    this.inRate = inRate;
    this.outRate = outRate;
    const divisor = gcd(inRate, outRate);
    this.up = outRate / divisor;
    this.down = inRate / divisor;
    this.phases = Math.min(this.up, maxPhases);

    // Filter in input-sample units: cut-off frequency in cycles per input sample.
    const ratio = Math.min(1, outRate / inRate);
    const fc = cutoff * ratio;
    this.half = Math.ceil(zeroCrossings / ratio);
    this.taps = 2 * this.half;
    this.table = new Float32Array(this.phases * this.taps);
    const i0Beta = besselI0(beta);
    for (let p = 0; p < this.phases; p++) {
      const frac = p / this.phases;
      let sum = 0;
      for (let j = 0; j < this.taps; j++) {
        // Tap j covers input index floor(x) - half + 1 + j; its distance from x:
        const d = j - this.half + 1 - frac;
        const t = d / (this.half + 1);
        const window = Math.abs(t) >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - t * t)) / i0Beta;
        const arg = 2 * fc * d;
        const sinc = arg === 0 ? 1 : Math.sin(Math.PI * arg) / (Math.PI * arg);
        const value = 2 * fc * sinc * window;
        this.table[p * this.taps + j] = value;
        sum += value;
      }
      for (let j = 0; j < this.taps; j++) this.table[p * this.taps + j]! /= sum;
    }
    // Zeros before the first sample keep the first outputs centred on time 0.
    this.buffer = new Float32Array(Math.max(4096, this.taps * 4));
    this.bufferStart = -this.half;
    this.bufferLength = this.half;
  }

  /** Consumes input samples and returns every output sample that is now complete. */
  process(input: Float32Array): Float32Array {
    this.append(input);
    this.inputCount += input.length;
    return this.produce(false);
  }

  /** Returns the remaining output, as if the input were followed by silence. */
  flush(): Float32Array {
    this.append(new Float32Array(this.half + 2));
    return this.produce(true);
  }

  private append(input: Float32Array): void {
    const needed = this.bufferLength + input.length;
    if (needed > this.buffer.length) {
      const grown = new Float32Array(Math.max(needed, this.buffer.length * 2));
      grown.set(this.buffer.subarray(0, this.bufferLength));
      this.buffer = grown;
    }
    this.buffer.set(input, this.bufferLength);
    this.bufferLength += input.length;
  }

  private produce(final: boolean): Float32Array {
    const { up, down, phases, taps, half, table, buffer } = this;
    const bufferEnd = this.bufferStart + this.bufferLength;
    const exact = phases === up;
    // Output n needs input up to floor(n * down / up) + half, one more when its phase rounds up.
    const margin = exact ? 1 : 2;
    let last = Math.floor(((bufferEnd - half - margin) * up) / down);
    if (final) last = Math.min(last, Math.ceil((this.inputCount * up) / down) - 1);
    const count = Math.max(0, last - this.outputCount + 1);
    const out = new Float32Array(count);
    // Walk the input position n * down / up as an integer part and a remainder in 1/up steps.
    const start = this.outputCount * down;
    let index = Math.floor(start / up);
    let remainder = start - index * up;
    const stepIndex = Math.floor(down / up);
    const stepRemainder = down - stepIndex * up;
    const base = 1 - half - this.bufferStart;
    for (let k = 0; k < count; k++) {
      let phase = remainder;
      let centre = index;
      if (!exact) {
        phase = Math.round((remainder * phases) / up);
        if (phase === phases) {
          phase = 0;
          centre++;
        }
      }
      let t = phase * taps;
      let i = centre + base;
      const stop = i + taps;
      let a0 = 0;
      let a1 = 0;
      for (; i < stop; i += 2, t += 2) {
        a0 += buffer[i]! * table[t]!;
        a1 += buffer[i + 1]! * table[t + 1]!;
      }
      out[k] = a0 + a1;
      index += stepIndex;
      remainder += stepRemainder;
      if (remainder >= up) {
        remainder -= up;
        index++;
      }
    }
    this.outputCount += count;
    // Drop input no later output will read.
    const keepFrom = Math.floor((this.outputCount * down) / up) - half;
    const drop = keepFrom - this.bufferStart;
    if (drop > 0 && drop <= this.bufferLength) {
      this.buffer.copyWithin(0, drop, this.bufferLength);
      this.bufferLength -= drop;
      this.bufferStart += drop;
    }
    return out;
  }
}
