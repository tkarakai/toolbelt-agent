import { expect, test } from "bun:test";
import { OwnPhrases, type Synthesize } from "../src/voice/phrases";

/** A voice model that sends three chunks per phrase, slowly. */
function model() {
	const asked: string[] = [];
	const make: Synthesize = async (text, { onAudio }) => {
		asked.push(text);
		for (let i = 0; i < 3; i++) {
			await Bun.sleep(2);
			onAudio(new Float32Array(10).fill(i), 24000);
		}
	};
	return { asked, make };
}
const listen = () => {
	const chunks: number[] = [];
	return { chunks, o: { signal: new AbortController().signal, onAudio: (c: Float32Array) => void chunks.push(c.length) } };
};
const always = { free: () => true, wanted: () => true };

test("a phrase made ahead is said at once, in one piece, without the voice model", async () => {
	const p = new OwnPhrases();
	const m = model();
	expect(await p.prepare("v", ["On it.", "One sec."], m.make, always)).toEqual({ made: 2, failed: 0 });
	const l = listen();
	expect(await p.say("v", "On it.", m.make, l.o)).toEqual({ ready: true });
	expect(l.chunks).toEqual([30]);
	expect(m.asked).toEqual(["On it.", "One sec."]);
	expect(await p.prepare("v", ["On it.", "One sec."], m.make, always)).toEqual({ made: 0, failed: 0 });
});

test("one that isn't ready still comes in one piece, and is kept; one being made isn't made twice", async () => {
	const p = new OwnPhrases();
	const m = model();
	const preparing = p.prepare("v", ["On it."], m.make, always);
	const l = listen();
	expect(await p.say("v", "On it.", m.make, l.o)).toEqual({ ready: false });
	await preparing;
	expect(l.chunks).toEqual([30]);
	expect(m.asked).toEqual(["On it."]);
});

test("another voice or speed makes them again", async () => {
	const p = new OwnPhrases();
	const m = model();
	await p.prepare("v", ["On it."], m.make, always);
	expect(await p.say("v at 1.2", "On it.", m.make, listen().o)).toEqual({ ready: false });
	expect(m.asked).toHaveLength(2);
});

test("stopped while it's being made, nothing is said", async () => {
	const p = new OwnPhrases();
	const abort = new AbortController();
	const chunks: number[] = [];
	const said = p.say("v", "On it.", model().make, { signal: abort.signal, onAudio: (c) => void chunks.push(c.length) });
	abort.abort();
	expect(await said).toBeNull();
	await Bun.sleep(20);
	expect(chunks).toEqual([]);
});

test("a phrase that failed is made again the next time", async () => {
	const p = new OwnPhrases();
	const m = model();
	const fails: Synthesize = async () => {
		throw new Error("busy");
	};
	expect(p.say("v", "On it.", fails, listen().o)).rejects.toThrow("busy");
	await Bun.sleep(1);
	expect(await p.say("v", "On it.", m.make, listen().o)).toEqual({ ready: false });
});

test("phrases wait until nobody is waiting, and stop with the conversation", async () => {
	const p = new OwnPhrases();
	const m = model();
	let on = true;
	const preparing = p.prepare("v", ["On it."], m.make, { free: () => false, wanted: () => on });
	await Bun.sleep(20);
	expect(m.asked).toEqual([]);
	on = false;
	expect(await preparing).toEqual({ made: 0, failed: 0 });
});
