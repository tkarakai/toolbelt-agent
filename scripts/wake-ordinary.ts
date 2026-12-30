// Makes src/voice/wake-ordinary.json: how each of the numbers the call word is matched on usually is
// (its average and spread) in ordinary speech, so only what's unusual about a phrase counts. Two
// sentences each by 24 Mac voices in 20 languages, with noise and some echo. None of the voices or
// sentences were used to test the call word. Mac only (`say`); needs the models
// (`bun run voice:models`). Run with `bun run voice:wake`; the noise is seeded, but
// the voices vary a little from run to run, so the numbers do in the third decimal. A new file moves
// every score slightly: check the call word again before keeping one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWav } from "../src/voice/audio";
import { loadRuntime } from "../src/voice/runtime";
import { SpeakerEncoder } from "../src/voice/speaker";
import { MODELS_DIR } from "./voice-models";

const SPEECH: [voice: string, sentences: string[]][] = [
	["Aman", ["The meeting moved to Thursday, so we can finish the report first.", "Could you pass me the salt, please?"]],
	["Tara", ["My sister lives near the river and walks there every evening.", "Which bus goes to the airport?"]],
	["Kathy", ["We should paint the fence before winter comes.", "I forgot where I parked the car again."]],
	["Eddy (English (US))", ["The new kitchen looks great, but the drawers don't close.", "Turn left after the bridge."]],
	["Flo (English (UK))", ["He usually has toast and jam for breakfast.", "What time does the shop open?"]],
	["Amélie", ["Nous avons mangé une soupe délicieuse hier soir.", "Où est la gare la plus proche?"]],
	["Ioana", ["Mâine mergem la munte cu prietenii noștri.", "Cât costă pâinea aceasta?"]],
	["Joana", ["Ontem choveu muito e ficámos em casa.", "Quanto custa este livro?"]],
	["Paulina", ["El doctor llegó tarde porque había mucho tráfico.", "¿Dónde dejaste el periódico?"]],
	["Ellen", ["We hebben gisteren een nieuwe fiets gekocht.", "Waar ligt mijn jas?"]],
	["Sara", ["Vi skal på ferie i næste uge.", "Hvor er mine briller?"]],
	["Nora", ["Hun leste en lang bok i går kveld.", "Kan du hjelpe meg med dette?"]],
	["Satu", ["Huomenna menemme mökille järven rannalle.", "Missä minun puhelimeni on?"]],
	["Daria", ["Вчера времето беше много хубаво.", "Къде е най-близката аптека?"]],
	["Lana", ["Sutra idemo na more s djecom.", "Gdje je moj kišobran?"]],
	["Lekha", ["कल हम बाज़ार से सब्ज़ियाँ लाएँगे।", "यह किताब कितने की है?"]],
	["Damayanti", ["Besok pagi kami pergi ke pasar.", "Di mana kamu menaruh payung itu?"]],
	["Carmit", ["מחר בבוקר ניסע לירושלים.", "איפה שמת את המפתחות?"]],
	["Majed", ["سنذهب غدا إلى السوق في الصباح.", "أين وضعت الكتاب؟"]],
	["Linh", ["Ngày mai chúng tôi sẽ đi biển.", "Cái này bao nhiêu tiền?"]],
	["Meijia", ["昨天我們去看了一場電影。", "請問車站在哪裡？"]],
	["Eddy (Japanese (Japan))", ["昨日は友達と映画を見ました。", "駅はどこですか。"]],
	["Flo (Korean (South Korea))", ["어제 친구하고 영화를 봤어요.", "이거 얼마예요?"]],
	["Eddy (German (Germany))", ["Gestern haben wir einen schönen Film gesehen.", "Wo ist der nächste Bahnhof?"]],
];
const RATE = 16000;
const DIM = 512;

let seed = 7;
const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
const gauss = () => Math.sqrt(-2 * Math.log(random() + 1e-12)) * Math.cos(2 * Math.PI * random());

async function say(text: string, voice: string, rate: number, file: string): Promise<Float32Array> {
	const p = Bun.spawn(["say", "-v", voice, "-r", String(rate), "-o", file, "--data-format=LEI16@16000", text], { timeout: 20_000 });
	if ((await p.exited) !== 0) throw new Error(`say failed for ${voice}`);
	const a = (await readWav(file)).samples;
	const loud = (x: number) => Math.abs(x) > 0.01;
	const from = a.findIndex(loud);
	if (from < 0) throw new Error(`${voice} said nothing: is the voice installed?`);
	let to = a.length - 1;
	while (to > from && !loud(a[to]!)) to--;
	return a.slice(from, to);
}

/** A room: echo (seconds of it), pink noise at `snr` dB, and quiet before and after. */
function room(a: Float32Array, snr: number, echo: number): Float32Array {
	let x = a.slice(0, a.length - 1);
	if (echo) {
		const h = new Float32Array(echo * RATE);
		let e = 0;
		for (let i = 0; i < h.length; i++) e += (h[i] = gauss() * Math.exp((-6.9 * i) / h.length)) ** 2;
		for (let i = 0; i < h.length; i++) h[i]! *= 0.7 / Math.sqrt(e);
		h[0]! += 1;
		const y = new Float32Array(x.length + 3000);
		for (let i = 0; i < x.length; i++) for (let j = 0; j < h.length && i + j < y.length; j++) y[i + j]! += x[i]! * h[j]!;
		x = y;
	}
	const level = Math.sqrt(x.reduce((n, v) => n + v * v, 0) / x.length);
	const out = new Float32Array(9600 + x.length + 6400);
	out.set(x, 9600);
	let [a0, a1, a2, e] = [0, 0, 0, 0];
	const noise = out.map(() => {
		const w = gauss();
		a0 = 0.99765 * a0 + w * 0.099;
		a1 = 0.963 * a1 + w * 0.2965;
		a2 = 0.57 * a2 + w * 1.0527;
		return a0 + a1 + a2 + w * 0.1848;
	});
	for (const v of noise) e += v * v;
	const gain = (level * 10 ** (-snr / 20)) / Math.sqrt(e / noise.length);
	return out.map((v, i) => ((v + noise[i]! * gain) * 0.1) / level);
}

await loadRuntime({ models: MODELS_DIR });
const encoder = await SpeakerEncoder.load();
const dir = mkdtempSync(join(tmpdir(), "wake-ordinary-"));
const sum = new Float64Array(DIM);
const squares = new Float64Array(DIM);
let count = 0;
try {
	for (const [voice, sentences] of SPEECH)
		for (const [i, text] of sentences.entries())
			for (const [snr, echo] of [[18, 0], [10, 0.25]] as const) {
				const audio = room(await say(text, voice, 170 + i * 30, join(dir, "say.wav")), snr, echo);
				for (let end = 2 * RATE; end <= audio.length; end += RATE) {
					const f = await encoder.sounds(audio.slice(end - 2 * RATE, end));
					for (let t = 0; t < f.count; t++)
						for (let d = 0; d < DIM; d++) {
							const x = f.data[t * DIM + d]!;
							sum[d]! += x;
							squares[d]! += x * x;
						}
					count += f.count;
				}
			}
} finally {
	rmSync(dir, { recursive: true, force: true });
}
const mean = [...sum].map((x) => +(x / count).toFixed(4));
const std = [...squares].map((x, d) => +Math.max(1e-3, Math.sqrt(x / count - (sum[d]! / count) ** 2)).toFixed(4));
await Bun.write("src/voice/wake-ordinary.json", `${JSON.stringify({ mean, std })}
`);
console.log(`src/voice/wake-ordinary.json: averages over ${count} moments of speech`);
