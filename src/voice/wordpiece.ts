// BERT's uncased word-piece tokenizer (what bge-micro-v2 was trained with): lower-case, strip
// accents, split on whitespace and punctuation, then each word into the longest pieces the
// vocabulary has ("playlists" → "play", "##list", "##s"). Pure: the vocabulary is passed in.

const PUNCT = /[\p{P}\p{S}]/u;
const CJK = /[一-鿿㐀-䶿豈-﫿\u{20000}-\u{2FA1F}]/u;
const CONTROL = /[\p{Cc}\p{Cf}]/u;

export class WordPiece {
	readonly ids: Map<string, number>;
	readonly cls: number;
	readonly sep: number;
	readonly unk: number;

	/** `vocab`: the vocabulary file's text, one piece per line (its line number is its id). */
	constructor(vocab: string) {
		this.ids = new Map(vocab.split("\n").map((w, i) => [w.replace(/\r$/, ""), i] as [string, number]));
		const id = (t: string) => {
			const i = this.ids.get(t);
			if (i === undefined) throw new Error(`the vocabulary has no ${t}`);
			return i;
		};
		this.cls = id("[CLS]");
		this.sep = id("[SEP]");
		this.unk = id("[UNK]");
	}

	/** The words, as BERT's basic tokenizer splits them. */
	words(text: string): string[] {
		let clean = "";
		for (const ch of text) {
			if (ch === "�" || ch === "\0" || (CONTROL.test(ch) && !/\s/.test(ch))) continue;
			clean += CJK.test(ch) ? ` ${ch} ` : /\s/.test(ch) ? " " : ch;
		}
		const out: string[] = [];
		for (const raw of clean.split(" ")) {
			if (!raw) continue;
			const w = raw.toLowerCase().normalize("NFD").replace(/\p{Mn}/gu, "");
			let cur = "";
			for (const ch of w) {
				if (PUNCT.test(ch)) {
					if (cur) out.push(cur);
					out.push(ch);
					cur = "";
				} else cur += ch;
			}
			if (cur) out.push(cur);
		}
		return out;
	}

	/** Token ids with [CLS] and [SEP], at most `max` of them. */
	encode(text: string, max = 128): number[] {
		const out = [this.cls];
		for (const word of this.words(text)) {
			if (out.length >= max - 1) break;
			out.push(...this.pieces(word));
		}
		return [...out.slice(0, max - 1), this.sep];
	}

	private pieces(word: string): number[] {
		const chars = [...word];
		if (chars.length > 100) return [this.unk];
		const out: number[] = [];
		let start = 0;
		while (start < chars.length) {
			let end = chars.length;
			let found: number | undefined;
			while (start < end) {
				const piece = (start > 0 ? "##" : "") + chars.slice(start, end).join("");
				found = this.ids.get(piece);
				if (found !== undefined) break;
				end--;
			}
			if (found === undefined) return [this.unk];
			out.push(found);
			start = end;
		}
		return out;
	}
}
