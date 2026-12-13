// The plugin maps a Direct chat keeps in its system prompt. ToolBelt's `read_map` gives a plugin's
// interaction map (its screens, filters, actions, dialogs and fields); with it in the prompt the
// model acts without a call to learn what a plugin offers. A chat starts with the map of the plugin
// in view, and a map the model read itself moves here when a summary would otherwise drop it.
// Pure functions; agent.ts fetches the maps and decides when the prompt may change.

/** A plugin's map as `read_map` gave it, and when. */
export type PluginMap = { plugin: string; text: string; at: number };

/** A kept map is read again when it's this old and the person isn't waiting (`ModelApiAgent.idle`). */
export const MAP_REFRESH_MS = 5 * 60_000;
/** How long a chat's start, or a question, waits for a map before going on without it. */
export const MAP_WAIT_MS = 10_000;
/** Maps kept at most: each is some 2,500 tokens of every request. */
export const MAX_MAPS = 3;
/** The share of the context the kept maps may take together. */
export const MAPS_SHARE = 0.25;

/** What the maps' section starts with. */
export const MAPS_INTRO = "The maps below are what read_map gives for these plugins, kept up to date for you: don't call read_map for them, and read no screen to learn what it offers. For another plugin, call read_map once.";

/** A map's 8-hex id (its second line, "Map 1a2b3c4d: …"), which changes when the map does. */
export function mapId(text: string): string | null {
	return /^Map ([0-9a-f]{8})\b/m.exec(text)?.[1] ?? null;
}

/** The plugin a map is of, from its first line: `# Map of OnTrack (plugin "ontrack") 1.2.0.` */
export function mapPlugin(text: string): string | null {
	const quoted = /^# Map of [^\n]*?\(plugin ("(?:[^"\\]|\\.)*")\)/.exec(text)?.[1];
	if (!quoted) return null;
	try {
		return JSON.parse(quoted) as string;
	} catch {
		return null;
	}
}

/**
 * The plugins ToolBelt's instructions list ("Plugins now:", a line each: `- id (Name): … You can
 * read and act. Screens: …`), and whether the agent may change things in each.
 */
export function listedPlugins(instructions: string): { id: string; act: boolean }[] {
	const at = instructions.lastIndexOf("Plugins now:");
	if (at < 0) return [];
	return instructions
		.slice(at)
		.split("\n")
		.map((line) => ({ id: /^- (\S+) \(/.exec(line)?.[1], act: line.includes("You can read and act") }))
		.filter((p): p is { id: string; act: boolean } => p.id !== undefined);
}

/**
 * The plugin a new chat starts with the map of, when nothing says which plugin the person has
 * open: the one the Direct agent last worked in if it's still listed, else the only plugin the
 * agent can change things in, else the only plugin. Null leaves it to the model's `read_map`.
 */
export function startingPlugin(instructions: string, last: string | null): string | null {
	const plugins = listedPlugins(instructions);
	if (last && plugins.some((p) => p.id === last)) return last;
	const acting = plugins.filter((p) => p.act);
	if (acting.length === 1) return acting[0].id;
	return plugins.length === 1 ? plugins[0].id : null;
}

/**
 * The maps that fit: at most `MAX_MAPS` and `budget` characters together, leaving out the ones kept
 * longest first, and `current` (the plugin in view) last. A map too long on its own isn't kept.
 */
export function fitMaps(maps: readonly PluginMap[], budget: number, current: string | null): PluginMap[] {
	const kept = [...maps];
	const size = () => kept.reduce((n, m) => n + m.text.length, 0);
	while (kept.length > MAX_MAPS || (kept.length > 0 && size() > budget)) {
		const at = kept.findIndex((m) => m.plugin !== current);
		kept.splice(at < 0 ? 0 : at, 1);
	}
	return kept;
}

/** The system prompt's section of maps; undefined (no section) without any. */
export function mapsSection(maps: readonly PluginMap[]): string | undefined {
	return maps.length ? [MAPS_INTRO, ...maps.map((m) => m.text.trim())].join("\n\n") : undefined;
}

/**
 * The maps in a section as it was shown (`mapsSection`'s text, with or without its tag): what a
 * reopened chat starts from. They count as old, so the next idle moment reads them again.
 */
export function shownMaps(section: string | undefined): PluginMap[] {
	if (!section) return [];
	const maps: PluginMap[] = [];
	for (const part of section.replace(/\n<\/maps>\s*$/, "").split(/\n\n(?=# Map of )/).slice(1)) {
		const plugin = mapPlugin(part);
		if (plugin && !maps.some((m) => m.plugin === plugin)) maps.push({ plugin, text: part.trim(), at: 0 });
	}
	return maps;
}
