// Speech made faster or slower without changing its pitch, as it streams: WSOLA (waveform-similarity
// overlap-add). Each 30 ms frame is taken from the input at the speed's pace, nudged by up to 8 ms to
// where it best continues the frame before (so periods line up and nothing warbles), and laid over
// it with a Hann window at half-frame steps. For text-to-speech models that don't take a speed.

const FRAME_S = 0.03;
const SEEK_S = 0.008;
/** Compare every fourth sample when seeking: plenty for speech, a quarter of the work. */
const STRIDE = 4;

export class TimeStretch {
	private readonly n: number;
	private readonly hop: number;
	private readonly seek: number;
	private readonly window: Float32Array;
	/** Input not yet consumed; `base` is the absolute index of its first sample. */
	private input = new Float32Array(0);
	private base = 0;
	/** Overlap-add of the frames laid so far: its first `hop` samples are complete once the next frame is laid. */
	private acc: Float32Array;
	/** Frames laid, where the last one started (absolute input index), input and output sample counts. */
	private frames = 0;
	private last = 0;
	private received = 0;
	private emitted = 0;

	constructor(
		readonly speed: number,
		readonly rate: number,
	) {
		if (!(speed > 0)) throw new Error(`speed must be positive, got ${speed}`);
		this.n = 2 * Math.round((FRAME_S * rate) / 2);
		this.hop = this.n / 2;
		this.seek = Math.round(SEEK_S * rate);
		this.window = new Float32Array(this.n);
		// Periodic Hann: frames at half-frame steps sum to exactly 1.
		for (let i = 0; i < this.n; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / this.n);
		this.acc = new Float32Array(this.n);
	}

	/** Adds input; returns the output that's complete. */
	push(chunk: Float32Array): Float32Array {
		this.append(chunk);
		this.received += chunk.length;
		return this.run(false);
	}

	/** The input has ended: returns the rest, so the whole output is the input's length over the speed. */
	flush(): Float32Array {
		// Silence past the end, enough for the frames that finish the output at any speed.
		this.append(new Float32Array(this.n + 2 * this.seek + Math.ceil(2 * this.hop * this.speed)));
		const out = this.run(true);
		const want = Math.round(this.received / this.speed) - this.emitted;
		const tail = out.subarray(0, Math.max(0, Math.min(out.length, want)));
		this.emitted += tail.length;
		return tail;
	}

	private append(chunk: Float32Array) {
		const next = new Float32Array(this.input.length + chunk.length);
		next.set(this.input);
		next.set(chunk, this.input.length);
		this.input = next;
	}

	private run(ending: boolean): Float32Array {
		const out: Float32Array[] = [];
		let size = 0;
		const want = Math.round(this.received / this.speed);
		for (;;) {
			if (ending && this.emitted + size >= want) break;
			const ideal = Math.round(this.frames * this.hop * this.speed);
			// The first frame is taken where it is; later ones need room to seek around their place.
			const from = this.frames === 0 ? ideal : Math.max(0, ideal - this.seek);
			const to = this.frames === 0 ? ideal : ideal + this.seek;
			const needed = Math.max(to + this.n, this.frames === 0 ? 0 : this.last + this.hop + this.n);
			if (needed > this.base + this.input.length) break;
			const start = this.frames === 0 ? ideal : this.bestStart(from, to);
			const at = start - this.base;
			for (let i = 0; i < this.n; i++) this.acc[i]! += this.window[i]! * this.input[at + i]!;
			const done = this.acc.slice(0, this.hop);
			this.acc.copyWithin(0, this.hop);
			this.acc.fill(0, this.n - this.hop);
			out.push(done);
			size += done.length;
			this.last = start;
			this.frames++;
			this.trim();
		}
		const joined = new Float32Array(size);
		let o = 0;
		for (const part of out) {
			joined.set(part, o);
			o += part.length;
		}
		if (!ending) this.emitted += joined.length;
		return joined;
	}

	/** Where between `from` and `to` a frame best continues the last one (its natural next frame). */
	private bestStart(from: number, to: number): number {
		const t = this.last + this.hop - this.base;
		let best = from;
		let bestScore = -Infinity;
		for (let s = from; s <= to; s++) {
			const c = s - this.base;
			let dot = 0;
			let energy = 1e-9;
			for (let i = 0; i < this.n; i += STRIDE) {
				const x = this.input[c + i]!;
				dot += x * this.input[t + i]!;
				energy += x * x;
			}
			const score = dot / Math.sqrt(energy);
			if (score > bestScore) {
				bestScore = score;
				best = s;
			}
		}
		return best;
	}

	/** Drops input no later frame or template can reach. */
	private trim() {
		const ideal = Math.round(this.frames * this.hop * this.speed);
		const keepFrom = Math.min(ideal - this.seek, this.last + this.hop);
		const drop = Math.min(keepFrom - this.base, this.input.length);
		if (drop <= 0) return;
		this.input = this.input.slice(drop);
		this.base += drop;
	}
}
