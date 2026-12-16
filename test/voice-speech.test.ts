import { afterAll, expect, test } from "bun:test";
import { speak, takesSpeed } from "../src/voice/speech";

const RATE = 24000;
/** One second of a 200 Hz tone as 16-bit PCM. */
const tone = new Int16Array(RATE).map((_, i) => Math.round(8000 * Math.sin((2 * Math.PI * 200 * i) / RATE)));

/** A WAV header for a stream (sizes unknown), then the PCM, sent in pieces like a streaming server. */
function wavStream(pcm: Int16Array): ReadableStream<Uint8Array> {
	const header = new Uint8Array(44);
	const v = new DataView(header.buffer);
	header.set(new TextEncoder().encode("RIFF"), 0);
	v.setUint32(4, 0xffffffff, true);
	header.set(new TextEncoder().encode("WAVEfmt "), 8);
	v.setUint32(16, 16, true);
	v.setUint16(20, 1, true);
	v.setUint16(22, 1, true);
	v.setUint32(24, RATE, true);
	v.setUint32(28, RATE * 2, true);
	v.setUint16(32, 2, true);
	v.setUint16(34, 16, true);
	header.set(new TextEncoder().encode("data"), 36);
	v.setUint32(40, 0xffffffff, true);
	const bytes = new Uint8Array(pcm.buffer);
	const pieces = [header];
	for (let i = 0; i < bytes.length; i += 4801) pieces.push(bytes.slice(i, i + 4801)); // odd sizes split samples
	return new ReadableStream({
		async pull(c) {
			await Bun.sleep(2); // a piece at a time, as audio is generated
			const next = pieces.shift();
			if (next) c.enqueue(next);
			else c.close();
		},
	});
}

const asked: Record<string, unknown>[] = [];
const server = Bun.serve({
	port: 0,
	async fetch(req) {
		asked.push((await req.json()) as Record<string, unknown>);
		return new Response(wavStream(tone), { headers: { "Content-Type": "audio/wav" } });
	},
});
afterAll(() => server.stop(true));
const at = { url: `http://localhost:${server.port}/v1`, key: "" };

async function heard(model: string, speed?: number) {
	const chunks: Float32Array[] = [];
	await speak(at, "Hello there.", model, { voice: "v", speed, onAudio: (c, rate) => (expect(rate).toBe(RATE), chunks.push(c)) });
	const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
	let o = 0;
	for (const c of chunks) (out.set(c, o), (o += c.length));
	return { out, chunks: chunks.length, body: asked.at(-1)! };
}

/** Zero crossings per second: twice the tone's frequency. */
const crossings = (x: Float32Array) => {
	let n = 0;
	for (let i = 1; i < x.length; i++) if (x[i - 1]! < 0 !== x[i]! < 0) n++;
	return n / (x.length / RATE);
};

test("Kokoro takes the speed itself: it's sent, and its audio passes as it is", async () => {
	expect(takesSpeed("Kokoro-82M-bf16")).toBe(true);
	const { out, body } = await heard("Kokoro-82M-bf16", 1.2);
	expect(body).toMatchObject({ model: "Kokoro-82M-bf16", speed: 1.2, stream: true, response_format: "wav" });
	expect(out.length).toBe(RATE);
});

test("another model gets speed 1, and its audio is made faster here, keeping the pitch, as it streams", async () => {
	expect(takesSpeed("VibeVoice-Realtime-0.5B-fp16-5steps")).toBe(false);
	const { out, chunks, body } = await heard("VibeVoice-Realtime-0.5B-fp16-5steps", 1.25);
	expect(body).toMatchObject({ speed: 1 });
	expect(out.length).toBe(Math.round(RATE / 1.25));
	expect(chunks).toBeGreaterThan(2);
	expect(Math.abs(crossings(out.subarray(2400, -2400)) - 400)).toBeLessThan(8);
});

test("at normal speed nothing is changed or sent differently", async () => {
	for (const speed of [undefined, 1]) {
		const { out, body } = await heard("VibeVoice-Realtime-0.5B-fp16", speed);
		expect(body).toMatchObject({ speed: 1 });
		expect(out.length).toBe(RATE);
	}
});
