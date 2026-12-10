import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { modelPath } from "../src/voice/runtime";
import { WordPiece } from "../src/voice/wordpiece";
import { haveModel } from "./voice-models";

test("splits words, punctuation and pieces the way BERT's uncased tokenizer does", () => {
	const wp = new WordPiece(["[PAD]", "[UNK]", "[CLS]", "[SEP]", "hello", "world", "!", ",", "play", "##list", "##s", "cafe", "?"].join("\n"));
	expect(wp.words("Hello, WORLD!")).toEqual(["hello", ",", "world", "!"]);
	expect(wp.words("Café?")).toEqual(["cafe", "?"]);
	expect(wp.encode("Hello playlists!")).toEqual([2, 4, 8, 9, 10, 6, 3]);
	expect(wp.encode("hello zebra")).toEqual([2, 4, 1, 3]);
	expect(wp.encode("hello hello hello hello", 4)).toEqual([2, 4, 4, 3]);
});

test.skipIf(!haveModel("intent-vocab"))("matches the real vocabulary's ids", () => {
	const wp = new WordPiece(readFileSync(modelPath("intent-vocab"), "utf8"));
	expect(wp.encode("Hello world!")).toEqual([101, 7592, 2088, 999, 102]);
});
