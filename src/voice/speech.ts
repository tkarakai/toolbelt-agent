// Speech on the person's model server (oMLX, or another with OpenAI's audio endpoints): speech-to-
// text from 16 kHz audio, and text-to-speech streamed as it's generated. The address and key are
// Model API's (`url` ends in /v1).
import { decodeWav, encodeWav } from "./audio.ts";
import { TimeStretch } from "./stretch.ts";

export type SpeechServer = { url: string; key: string };

const headers = (s: SpeechServer, extra: Record<string, string> = {}) => ({ ...(s.key ? { Authorization: `Bearer ${s.key}` } : {}), ...extra });

async function check(r: Response, what: string): Promise<Response> {
	if (r.ok) return r;
	let detail = await r.text().catch(() => "");
	try {
		const j = JSON.parse(detail);
		detail = j.error?.message ?? j.detail ?? detail;
	} catch {}
	if (r.status === 401 || r.status === 403) throw new Error(`The model server refused the API key (${what}).`);
	if (r.status === 404) throw new Error(`The model server doesn't know that ${what} model.`);
	throw new Error(`The model server answered ${r.status} for ${what}: ${String(detail).slice(0, 200)}`);
}

/** The words in 16 kHz speech. `prompt`: names it should expect ("ToolBelt, OnTrack"). */
export async function transcribe(s: SpeechServer, audio16k: Float32Array, model: string, opts: { prompt?: string; language?: string; signal?: AbortSignal } = {}): Promise<{ text: string; ms: number }> {
	const form = new FormData();
	form.append("file", new Blob([encodeWav(audio16k, 16000) as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "audio.wav");
	form.append("model", model);
	form.append("response_format", "json");
	if (opts.language) form.append("language", opts.language);
	if (opts.prompt) form.append("prompt", opts.prompt);
	const t0 = performance.now();
	const r = await check(await fetch(`${s.url}/audio/transcriptions`, { method: "POST", headers: headers(s), body: form, signal: opts.signal ?? AbortSignal.timeout(30_000) }), "speech-to-text");
	const j = (await r.json()) as { text?: string };
	return { text: (j.text ?? "").trim(), ms: performance.now() - t0 };
}

/**
 * Whether a text-to-speech model speaks faster or slower itself when asked (`speed`). Kokoro does;
 * others, such as VibeVoice, ignore it, so their audio is stretched here instead.
 */
export const takesSpeed = (model: string) => /kokoro/i.test(model);

/**
 * Speaks `text`, calling `onAudio` with each chunk of mono samples as the server streams it (a
 * WAV header, then PCM as it's generated). Resolves when it's all been sent. `speed` (1 is normal)
 * goes to models that take it; for the others the audio is made faster or slower here, keeping
 * its pitch, as it streams.
 */
export async function speak(s: SpeechServer, text: string, model: string, opts: { voice?: string; speed?: number; signal?: AbortSignal; onAudio: (chunk: Float32Array, rate: number) => void }): Promise<void> {
	const speed = opts.speed && opts.speed > 0 ? opts.speed : 1;
	const native = takesSpeed(model);
	let stretch: TimeStretch | null = null;
	const out = (chunk: Float32Array, rate: number) => {
		if (native || speed === 1) return opts.onAudio(chunk, rate);
		if (stretch?.rate !== rate) {
			if (stretch) send(stretch.flush(), stretch.rate);
			stretch = new TimeStretch(speed, rate);
		}
		send(stretch.push(chunk), rate);
	};
	const send = (chunk: Float32Array, rate: number) => {
		if (chunk.length) opts.onAudio(chunk, rate);
	};
	const r = await check(
		await fetch(`${s.url}/audio/speech`, {
			method: "POST",
			headers: headers(s, { "Content-Type": "application/json" }),
			body: JSON.stringify({ model, input: text, voice: opts.voice, speed: native ? speed : 1, response_format: "wav", stream: true }),
			signal: opts.signal,
		}),
		"text-to-speech",
	);
	const reader = r.body!.getReader();
	let rate = 24000;
	let channels = 1;
	let header = false;
	let pending = new Uint8Array(0);
	const all: Uint8Array[] = [];
	let streamed = false;
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		if (opts.signal?.aborted) return;
		let bytes = pending.length ? join(pending, value) : value;
		if (!header) {
			const at = dataChunk(bytes);
			if (at < 0) {
				pending = bytes;
				all.push(value);
				continue;
			}
			const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			channels = v.getUint16(22, true) || 1;
			rate = v.getUint32(24, true) || 24000;
			bytes = bytes.subarray(at);
			header = true;
		}
		const frame = 2 * channels;
		const usable = bytes.length - (bytes.length % frame);
		pending = bytes.slice(usable);
		if (!usable) continue;
		streamed = true;
		const pcm = new Int16Array(bytes.slice(0, usable).buffer);
		const mono = new Float32Array(pcm.length / channels);
		for (let i = 0; i < mono.length; i++) {
			let sum = 0;
			for (let c = 0; c < channels; c++) sum += pcm[i * channels + c]!;
			mono[i] = sum / channels / 32768;
		}
		out(mono, rate);
	}
	// A server that sent one non-streamed WAV (no data chunk found while reading, or a header-only stream).
	if (!streamed && all.length) {
		const wav = decodeWav(join(...all));
		out(wav.samples, wav.rate);
	}
	const last = stretch as TimeStretch | null;
	if (last && !opts.signal?.aborted) send(last.flush(), last.rate);
}

/** The server's speech models: speech-to-text and text-to-speech (oMLX's status, else names). */
export async function speechModels(s: SpeechServer): Promise<{ stt: string[]; tts: string[] }> {
	try {
		const r = await fetch(`${s.url}/models/status`, { headers: headers(s), signal: AbortSignal.timeout(10_000) });
		if (r.ok) {
			const j = (await r.json()) as { models?: { id: string; model_type?: string }[] };
			const of = (type: string) => (j.models ?? []).filter((m) => m.model_type === type).map((m) => m.id);
			if (j.models) return { stt: of("audio_stt"), tts: of("audio_tts") };
		}
	} catch {}
	const r = await check(await fetch(`${s.url}/models`, { headers: headers(s), signal: AbortSignal.timeout(10_000) }), "the model list");
	const ids = (((await r.json()) as { data?: { id?: string }[] }).data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string");
	return { stt: ids.filter((id) => /parakeet|whisper|asr|stt/i.test(id)), tts: ids.filter((id) => /kokoro|tts|speech|orpheus|piper/i.test(id)) };
}

/** A text-to-speech model's voices, if the server lists them. */
export async function voices(s: SpeechServer, model: string): Promise<string[]> {
	try {
		const r = await fetch(`${s.url}/audio/voices?model=${encodeURIComponent(model)}`, { headers: headers(s), signal: AbortSignal.timeout(10_000) });
		if (!r.ok) return [];
		const j = (await r.json()) as { voices?: (string | { id?: string; name?: string })[]; data?: (string | { id?: string })[] };
		return (j.voices ?? j.data ?? []).map((v) => (typeof v === "string" ? v : (v.id ?? (v as { name?: string }).name ?? ""))).filter(Boolean);
	} catch {
		return [];
	}
}

/** The best guesses when nothing's chosen: Parakeet for listening, Kokoro for speaking (and pickVoice, voices.ts). */
export const pickStt = (ids: string[]) => ids.find((id) => /parakeet/i.test(id)) ?? ids[0] ?? "";
export const pickTts = (ids: string[]) => ids.find((id) => /kokoro/i.test(id)) ?? ids[0] ?? "";
export { englishVoice, pickVoice } from "./voices.ts";
export { speakable } from "./speakable.ts";

function dataChunk(b: Uint8Array): number {
	for (let i = 12; i + 8 <= b.length; i++) if (b[i] === 0x64 && b[i + 1] === 0x61 && b[i + 2] === 0x74 && b[i + 3] === 0x61) return i + 8; // "data"
	return -1;
}

function join(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}
