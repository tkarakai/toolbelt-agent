import { describe, expect, test } from "bun:test";
import { looksEnglish, speakable } from "../src/voice/speakable";
import { englishVoice } from "../src/voice/voices";

describe("speakable: English", () => {
	const cases: [string, string][] = [
		// The person's report, and how the phrase splitter hands it over.
		["Your King Soopers list is fine — No. 1 is settled with all five items done, and a fresh No. 2 is sitting in your Inbox.", "Your King Soopers list is fine, number 1 is settled with all five items done, and a fresh number 2 is sitting in your Inbox."],
		["Done — Greek yogurt and oatmeal are both on your Costco shopping list now,", "Done, Greek yogurt and oatmeal are both on your Costco shopping list now,"],
		["Settled the whole King Soopers list —", "Settled the whole King Soopers list,"],
		["— and a fresh one is ready.", "and a fresh one is ready."],
		// Item numbers and ToolBelt's own notation.
		["#79 Milk ↻ Dec 2026", "number 79 Milk, repeating, December 2026"],
		["#79 · ↻ Dec 2026", "number 79, repeating, December 2026"],
		['I found "Buy cookie ingredients" (#147) in the Inbox.', 'I found "Buy cookie ingredients", number 147, in the Inbox.'],
		["Nos. 3 and 4 are done.", "numbers 3 and 4 are done."],
		["List № 5 is open.", "List number 5 is open."],
		['Done: "Watch…" filled and ran "Watch".', 'Done: "Watch" filled and ran "Watch".'],
		["Next check-in Thu, Dec 17 at 9:00 AM.", "Next check-in Thursday, December 17 at 9 AM."],
		["Moved it from Settings → Agent Access.", "Moved it from Settings to Agent Access."],
		// Dashes, ellipses and asides.
		["Wait… then go.", "Wait, then go."],
		["I didn't have anything else to say…", "I didn't have anything else to say."],
		["It's done - mostly.", "It's done, mostly."],
		["The Costco list has 12 items (oatmeal,", "The Costco list has 12 items, oatmeal,"],
		["plus settled bananas and Greek yogurt),", "plus settled bananas and Greek yogurt,"],
		["Three item(s) are left.", "Three items are left."],
		["The short-lived 1918–1919 republic.", "The short-lived 1918 to 1919 republic."],
		["It takes 5–10 minutes.", "It takes 5 to 10 minutes."],
		// Numbers, money, times and dates.
		["Speech speed is 1.2× now, about 20% faster.", "Speech speed is 1.2 times now, about 20 percent faster."],
		["It's 2x faster.", "It's 2 times faster."],
		["It costs $5.50, vs. $1 before.", "It costs 5 dollars 50, versus 1 dollar before."],
		["The total ask is $412k, up 8% from Q3.", "The total ask is 412 thousand dollars, up 8 percent from Q3."],
		["Lakeside is $3,800 and €30 a head.", "Lakeside is 3,800 dollars and 30 euros a head."],
		["A meeting at 12:00 PM,", "A meeting at 12 PM,"],
		["It's about 5:23 pm in Hungary.", "It's about 5:23 PM in Hungary."],
		["See you at 9 a.m. Then lunch.", "See you at 9 AM. Then lunch."],
		["Lunch at 1:00, dinner at 19:00.", "Lunch at 1 o'clock, dinner at 19:00."],
		["Due Dec 13, and Jan. 2 after that.", "Due December 13, and January 2 after that."],
		["It's 20°C outside.", "It's 20 degrees Celsius outside."],
		// Abbreviations and symbols.
		["Some fruit, e.g. pears, i.e. the ripe ones, etc.", "Some fruit, for example pears, that is the ripe ones, and so on."],
		["Milk & eggs w/ toast, ~20 items.", "Milk and eggs with toast, about 20 items."],
		["and the workflow/due/repeats/labels fields.", "and the workflow or due or repeats or labels fields."],
		["using the Part of / Contains relationship,", "using the Part of, Contains relationship,"],
		["Press ⌘K to search 🎉", "Press Command K to search"],
		["2 + 2 = 4", "2 plus 2 equals 4"],
		// Markdown.
		["**Three** tasks:\n- `tax` filing\n- [docs](http://x.com/a)", "Three tasks: tax filing, docs"],
		["## Summary\nAll good.", "Summary. All good."],
		["1. Milk\n2. Eggs\n3. Bread", "Milk, Eggs, Bread"],
		["- [x] Milk\n- [ ] Eggs", "Milk, Eggs"],
		["Run this:\n```sh\nbun test\n```\nThen look.", "Run this: Then look."],
		["| Task | Due |\n|---|---|\n| Milk | Dec 13 |", "Task, Due. Milk, December 13."],
		["> Quoted *gently* and __firmly__.", "Quoted gently and firmly."],
		// URLs and IDs.
		["See https://github.com/tkarakai/toolbelt-agent/pull/50 for details.", "See github.com for details."],
		["It's on www.example.org.", "It's on example.org."],
		["Commit 056a393b26507bd6685957d82d99ebee0db87352 is merged.", "Commit is merged."],
		["Session vf1cdc8f0bc2d4eab ended.", "Session ended."],
		["Row 3f2a7c1e-90ab-4cde-8f01-23456789abcd moved.", "Row moved."],
		// Left alone.
		["Version 3.5 is out.", "Version 3.5 is out."],
		["Task 101 is waiting on PR review.", "Task 101 is waiting on PR review."],
		["It's 24/7, in read_screen, with C# and 2026-12-16.", "It's 24/7, in read_screen, with C# and 2026-12-16."],
		["Meet 25Revol at 10:23 AM.", "Meet 25Revol at 10:23 AM."],
		["I said no. 2 people agreed.", "I said no. 2 people agreed."],
	];
	test.each(cases)("%p", (written, said) => expect(speakable(written)).toBe(said));
});

describe("speakable: other languages", () => {
	const cases: [string, string][] = [
		// Neutral fixes only: no English words for a text that isn't English.
		["Az 1. számú lista kész — a 2. a Beérkezettben van.", "Az 1. számú lista kész, a 2. a Beérkezettben van."],
		["Die Liste Nr. 5 ist fertig, 50% erledigt (fast).", "Die Liste Nr. 5 ist fertig, 50% erledigt, fast."],
		["La lista № 3 está lista: **leche** y pan.", "La lista № 3 está lista: leche y pan."],
	];
	test.each(cases)("%p", (written, said) => expect(speakable(written)).toBe(said));

	test("a voice that isn't English gets the neutral fixes only", () => {
		expect(speakable("No. 1 is done — 50% of it.", { english: false })).toBe("No. 1 is done, 50% of it.");
		expect(speakable("Settings → Voice", { english: false })).toBe("Settings, Voice");
	});

	test("what looks English", () => {
		expect(looksEnglish("Your list is fine.")).toBe(true);
		expect(looksEnglish("Milk, Dec 13.")).toBe(true);
		expect(looksEnglish("Die Liste ist fertig und schon erledigt")).toBe(false);
		expect(looksEnglish("Az első lista kész")).toBe(false);
		expect(looksEnglish("After Mohács in 1526,")).toBe(true);
	});

	test("which voices speak English", () => {
		for (const v of ["af_heart", "bm_george", "en-Emma_woman", "in-Samuel_man", "", "alloy"]) expect([v, englishVoice(v)]).toEqual([v, true]);
		for (const v of ["ef_dora", "ff_siwis", "jf_alpha", "zf_xiaobei", "de-Spk0_man", "sp-Spk1_woman"]) expect([v, englishVoice(v)]).toEqual([v, false]);
	});
});
