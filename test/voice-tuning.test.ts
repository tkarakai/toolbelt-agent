import { describe, expect, test } from "bun:test";
import { ENGINE_DEFAULTS } from "../src/voice/engine";
import { cleanPhrasing, cleanTuned, defaultOf, engineConfig, format, parse, PHRASE_KINDS, TUNING, tuningFor, type NumberTuning } from "../src/voice/tuning";
import { parseSettings } from "../src/settings";

const ms = (key: string) => tuningFor(key) as NumberTuning;

describe("tuning", () => {
	test("every entry names a real engine setting of the right type, with usable presets", () => {
		for (const t of TUNING) {
			expect(t.key in ENGINE_DEFAULTS).toBe(true);
			if (t.kind === "switch") expect(typeof defaultOf(t)).toBe("boolean");
			else {
				expect(typeof defaultOf(t)).toBe("number");
				for (const p of t.presets) expect(parse(t, format(t, p))).toBe(p);
				expect(defaultOf(t) as number).toBeGreaterThanOrEqual(t.min);
				expect(defaultOf(t) as number).toBeLessThanOrEqual(t.max);
			}
		}
		expect(new Set(TUNING.map((t) => t.key)).size).toBe(TUNING.length);
	});

	test("times are read with or without a unit, and a named zero", () => {
		const t = ms("ackAfterMs");
		expect(parse(t, "0.7 s")).toBe(700);
		expect(parse(t, "700 ms")).toBe(700);
		expect(parse(t, "2")).toBe(2000);
		expect(parse(t, "700")).toBe(700);
		expect(parse(t, "At once")).toBe(0);
		expect(parse(t, "soon")).toBeNull();
		expect(parse(t, "-1")).toBeNull();
		expect(parse(t, "9999 s")).toBeNull();
		expect(format(t, 0)).toBe("At once");
		expect(format(t, 700)).toBe("700 ms");
		expect(format(t, 1500)).toBe("1.5 s");
		expect(parse(tuningFor("speakerThreshold") as NumberTuning, "0.456")).toBe(0.46);
		expect(parse(tuningFor("speakerThreshold") as NumberTuning, "2")).toBeNull();
		expect(parse(tuningFor("ackTools") as NumberTuning, "1.6")).toBe(2);
	});

	test("saved values keep only valid ones that differ from the defaults", () => {
		expect(cleanTuned({ ackAfterMs: 700, ack: true, stopMs: 300, bogus: 1, bargeInMs: "x", echoMs: -5, sayHere: false })).toEqual({ stopMs: 300, sayHere: false });
		expect(cleanTuned(null)).toEqual({});
		expect(cleanPhrasing({ ack: [" Hm. ", "", 3, "Ok."], here: "no", nope: ["x"] })).toEqual({ ack: ["Hm.", "Ok."] });
		expect(PHRASE_KINDS.length).toBe(6);
	});

	test("the engine gets the defaults, then the person's changes and phrases", () => {
		expect(engineConfig({}, {})).toMatchObject({ ackAfterMs: ENGINE_DEFAULTS.ackAfterMs, ack: true, phrases: {} });
		expect(engineConfig({ ackAfterMs: 0, ack: false }, { ack: ["Hm."] })).toMatchObject({ ackAfterMs: 0, ack: false, phrases: { ack: ["Hm."] } });
	});

	test("settings keep them across a save and drop unknown ones", () => {
		const v = parseSettings({ voice: { tuned: { ackAfterMs: 0, nonsense: 5 }, phrases: { ack: ["On it."] } } }).voice;
		expect(v.tuned).toEqual({ ackAfterMs: 0 });
		expect(v.phrases).toEqual({ ack: ["On it."] });
	});
});
