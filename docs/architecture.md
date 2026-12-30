# Assistant architecture

The Assistant plugin (id `agent`, repository `toolbelt-agent`) owns the chat, the ACP client and its settings. Toolbelt owns the floating
window (frame, moving, resizing, minimizing, the sidebar item and ⌘K), the rendering, the agent
interface the agent talks to (MCP over Toolbelt's agent socket), its access levels, grants,
approvals and audit log.

## Runtime and UI

Toolbelt launches the bundled `index.js` with Bun. The plugin uses the public `@toolbelt/sdk`
package over JSON lines on stdin/stdout; stderr is diagnostic output (agent stderr is relayed to it
prefixed `[agent]`). The manifest declares protocol 3 and requires ToolBelt 0.34.0 (SDK 0.44.0 is
pinned). What agents are told (`PREAMBLE`, the Direct agent's `ROLE` and its maps) is written for
the agent interface ToolBelt has had since 0.33.0 (`read_map`, `change`), and the plugin in view
comes from 0.34.0's `in-view` capability, declared optional: without it the Direct agent guesses
(below). The SDK's packager refuses a manifest that asks for a newer ToolBelt than the pinned SDK
was released with, so `requires.host` is raised together with the SDK pin. The manifest also declares `floating`
(shortcut K), no screens, capabilities `ui.floating`, `ui.collapsible-cards` and `secrets`
(required), and `ui.voice`, `ui.conversation-more`, `ui.floating-meter` and
`ui.conversation-steps` and `in-view` (optional), platform `darwin-arm64` (voice ships
onnxruntime's native binding), and `agent.access: "none"`: agents never read the chat itself.

`src/index.ts` exports the plugin `definition` and runs it when it's the entry (`import.meta.main`),
so tests run it through the SDK's `fakeHost`. Every action id the window uses is declared with its
effect (`actions()` and `FORMS` in `src/ui.ts`): asking (`ask`, `suggest:*`), `stop`, `test`,
`use`, `refresh-models` and `keep-retry` reach outside the plugin (`external`); `rename`, `pin`,
`unpin` and `save` are `write`; `delete-thread`, `clear-threads` and `delete` are `destructive`;
the rest move around the window (`view`). The ask bar's recent chats are actions of their own
(`thread:<id>`): the render re-declares them (`ctx.declare()`) before a tree that offers a
different set. Forms: `conversations` saves as it changes (`write`); `history`, `agent`,
`model-api` and `model-api-advanced` are drafts (`view`). The window is the person's: `onEvent`
answers events from any other instance, unknown events, and events whose chat or agent has gone
as not handled (`false`).

The only surface is `floating`. `src/ui.ts` renders it as a pure function of the state:

- **Agents** (`mode: "panel"`, subtitle "Assistant settings") on first run and from the gear (`settings`): a
  `list` (`agents`) of every agent (`connections.ts`: the built-in ones, then custom ones), each
  with its install state or last start, "In use" on the active one, an inline `use` and, for
  inactive custom agents, `delete` (confirmed); its `open-agent` opens an agent's page, and the
  last row (`add`) a new custom agent. Done (`done`) once an agent is in use.
- **An agent's page** (subtitle "<name> settings", `back`), then a card (`connection`) with `test`,
  `discard`, `save` and `use` ("Use X", or Save for the agent in use):
  - **Direct:** a card (`server`, titled with the preset, its description where chats go:
    "Stays on this Mac" or "Sends chats to <host>") with the form `model-api`: `preset`, `url`,
    `key` (a Keychain secret field, `model-api/key`; absent for presets without keys), `model`
    (a combobox of the server's models, freeform) and `thinking`, and the action
    `refresh-models`. The models are listed afresh whenever the page opens; a typed model the list
    doesn't have (`sameModel`) is pointed out under the field. Then two collapsible cards:
    `advanced` (form `model-api-advanced`: `api`, `maxOutput`, `context`, `maxSteps`,
    `instructions`, `extra`) and `guide` ("Before you start": the checklist for a local or hosted
    server, the preset's own item first). A failed Test that says what went wrong (`guide`)
    puts that item at the top and opens the card (`open: true`; left out otherwise).
  - **Another built-in agent:** its install state and login note, and for Claude Code a form
    `agent` with its `env` field.
  - **A custom agent:** the form `agent`: `name`, `command` and `env`.

  `env` is an `environment` field with `secretPrefix` `agents/<id>/env` (`custom:1` becomes
  `custom-1`): Toolbelt keeps a secret variable's value in the Keychain and the plugin gets the
  entry without it.
- **Chats** (`mode: "panel"`, subtitle `Chats · N`, from `history`): a search form (`history`,
  field `search`, matched against titles when committed), then one `list` per period (Pinned,
  Today, Yesterday, Earlier this week, This month, Older) under a muted heading. A row's
  `open-thread` continues it; its actions are `rename` (with text input), `pin`/`unpin` and
  `delete-thread` (confirmed). Title bar: `chat` (back) and `new-chat`.
- **Ask bar** (`mode: "bar"`) while the chat is empty or folded back (`collapsed`): suggestions
  (`suggest:*` under "Try asking", sent as questions; above them, unless `Settings.recent` is off,
  the three most recent chats as `thread:<id>` under "Continue" with their time, and `history`
  when there are more), the composer (`ask`), and when folded back the last answer's first line
  and `expand`. Suggestion groups and times need ToolBelt 0.7.1; older hosts show a flat list.
- **Chat** (`mode: "panel"`): the `conversation` (`chat`), a problem card when something needs the
  person (with the install command and an Open settings action), and the composer. Title bar:
  `new-chat`, `collapse`, `settings`; while working `stop` and `settings`, `busy` set and the
  composer disabled.
- **One ongoing conversation** (`Settings.ongoing`, below): the chat and the ask bar offer no
  `new-chat`, `history` or recent chats (`thread:<id>` isn't declared), and those events, with
  `open-thread`, aren't handled. In `history`'s place the title bar has `notes` (also while
  working), which opens the Notes page: a `notes` form with one Markdown `textarea` (`text`), saved
  as it's sent (on blur and ⌘↵), and `chat` back. The conversation's `more` reads "Load previous
  parts…" (`earlier`). The settings' `conversations` form has the `ongoing` switch and, while it's
  on, no `recent`.

Renders are coalesced to at most one per 100 ms while an answer streams, and the conversation
sends the last 40 of the person's messages and the agent's answers (`VISIBLE_TURNS`, with the steps
between them) and offers the rest 40 at a time (the conversation's `more`, action `earlier`; the
ongoing conversation reads older parts from its archive for it, below), so long chats stay
far inside Toolbelt's 30 renders/s and 4 MiB limits. The conversation lives in plugin memory and
resets on restart, except the ongoing conversation, which is opened again at start.

## Agents

`src/agents.ts` lists the agents (the bundled Direct agent, Claude Code's adapter
`claude-agent-acp`, Codex's `codex-acp`, `gemini --acp`) and resolves the chosen one to a
command, or to why it can't start (with its install command). The Direct agent
(`AgentKind.bundled`) is always there: ToolBelt's Bun (`process.execPath`) running `model-api.js`
beside `index.js` (`modelApiCommand`). A custom agent is a command line (split like a shell would,
without running one) plus environment variables; Claude Code (`AgentKind.env`) takes variables
too, to use another model or server, and keeps its isolation (below) with them.
`connections.ts` reads an agent's environment when it starts (`resolveConnection`): its selected
variables, secret ones from the Keychain (`ctx.secrets.get`), or for the Direct agent its
`TOOLBELT_MODEL_API_*` variables with the key from `model-api/key` and `STATE` in the plugin's
`model-api/` data folder. A secret variable without a saved value keeps the agent from starting
and says which. Commands are looked up in the person's login-shell PATH
(read once, by asking `$SHELL -ilc` to print it, 5 s limit) followed by the usual install folders
(`~/.local/bin`, `~/.bun/bin`, Homebrew, `/usr/local/bin`, …), because Toolbelt starts plugins with
the app's minimal PATH. Agents run with that PATH and only `HOME`, `USER`, `LANG`, `LC_ALL`,
`TMPDIR`, `SHELL` from the plugin's environment, plus the agent's own variables from its setup.

Nothing is downloaded. The other agents are the person's own installation and login. (Claude
Code's adapter depends on the Claude Agent SDK, whose license doesn't allow redistributing it in
this archive, and on Claude Code's native binary, larger than Toolbelt's archive limits.) The one
bundled agent is the plugin's own Direct agent (below; it was called Model API, and its code, id
`model-api` and settings keys keep that name).

## Direct agent

`src/model-api/` is ToolBelt's own lightweight agent for any model server, local (oMLX,
llama.cpp, Ollama, LM Studio) or hosted (OpenRouter, OpenAI, Anthropic, Gemini). It's built to
`model-api.js` in the archive (minified, about 1.2 MB; about 300 KB of the archive) and runs as its
own Bun process that speaks ACP like any other agent. It's the agents list's **Direct** entry.

- **Settings** (`config.ts`) arrive as `TOOLBELT_MODEL_API_*` variables:
  - `PRESET` and `URL`: the server;
  - `API`: `auto`, `chat`, `responses` or `messages`;
  - `MODEL` and `KEY`;
  - `THINKING`: `off`, `low`, `medium` or `high`;
  - `MAX_OUTPUT`, `CONTEXT` and `MAX_STEPS`;
  - `INSTRUCTIONS`: appended to the system prompt;
  - `EXTRA`: a JSON object added to request bodies, which can't set the model, messages or tools;
  - `SUMMARY_MODEL`: the model that writes long chats' summaries ("" for the chat's own);
  - `STATE`: where chats are kept.

  `modelApi.keepLoaded` (below) stays in the plugin and isn't passed to the agent.

  A preset supplies the address, the best API (`auto`), how thinking is switched over Chat
  Completions (`chat_template_kwargs.enable_thinking`, `reasoning_effort` or OpenRouter's
  `reasoning`) and a default context size. A settings problem is reported as the error of
  `session/new`, so **Test** shows it.
- **Requests** go through pi-ai (`models.ts`): one provider with one model, over Chat
  Completions, Responses or Anthropic Messages. The three API modules are imported up front: a
  bundled lazy import left pi-ai's telemetry uninitialized. The process replaces `fetch` with one
  that refuses every address but the configured server's origin and adds the extra fields
  (`serverFetch`). Before those it adds the agent's own (`requestDefaults`): `temperature: 0`
  for a server on this Mac with thinking off, where a model's chat temperature made it call
  tools less reliably (`LOCAL_TEMPERATURE` has the measurements). The person's extra fields
  replace it.
- **Chats** (`agent.ts`) are pi-durable conversations:
  - Each is stored as JSONL in `STATE/<session id>/`, or in memory without `STATE`, which also
    turns off `loadSession`.
  - The only tools are ToolBelt's MCP tools, through a small stdio MCP client (`mcp.ts`) started
    from the command in `session/new`. The MCP server gets the plugin's environment without the
    `TOOLBELT_MODEL_API_*` variables. Each call asks for progress (`_meta.progressToken`);
    ToolBelt's progress while the call waits for the person's approval is reported as a
    `tool_call_update` with `_meta.toolbelt.progress`.
  - The system prompt is the plugin's `ROLE`, ToolBelt's MCP instructions (which end with the
    plugins the agent may use, "Plugins now:") and the person's instructions, the same for
    every chat so the server's prompt cache serves it (and the tools after it) to each new chat,
    and then the chat's plugin maps (below), the only part that differs between chats.
    Nothing time-dependent goes in it: each message carries when it was sent (`sentAt`). It
    starts with `ROLE` (`prompt.ts`): who the assistant is, how to work (no words before or
    between tool calls, as few calls as it takes, one read with several filter values rather than a
    read per value, `rows` to `change` for the same action on several rows, a create made at once with its
    values rather than after studying other rows, independent calls together in one step, no read
    to check a change, a row named by the
    person's words and not by a remembered id, ask when words fit several rows; what else the
    tools do in one call is ToolBelt's to say, in its instructions. A ToolBelt that doesn't take
    a row by its title refuses the words with the row's ids, which costs one call), what it can't
    do and what to say then (nothing outside ToolBelt: no web, files, mail or texts, so it says so
    and what would work, and does the nearest thing ToolBelt has, named as what it is; nothing the
    person didn't say or a screen didn't show, and nothing about a row it hasn't read; more than
    it can record surely in one message is recorded in part, with what is left asked for one
    piece at a time; a name or number it didn't catch is asked for again) and how to answer (one to three sentences,
    the result first; a question at the end only when it needs the answer or ToolBelt's
    instructions or a plugin's map call for one; "added" or "changed" only once the call came back done). ToolBelt's instructions follow. The first message carries no preamble
    (`introFor`). The wording is for a local model, which reads some 350 tokens a second and
    writes some 30: an answer's time is the words it writes and the number of its requests.
  - The model's tools are ToolBelt's without the parameters it has no use for (`toolsForModel`:
    `format`).
  - Partial answers and thinking are streamed from pi-durable's live state as
    `agent_message_chunk` and `agent_thought_chunk`. Tool calls are reported by the tools
    themselves (`tool_call` titled `toolbelt.<tool>`, then `tool_call_update`).
  - **Out of steps.** An answer gets `MAX_STEPS` tool rounds (pi-durable's `maxTurns`). When the
    last round ends without an answer, `wrapUp` continues the run for one more round: the request
    ends with a note from ToolBelt (`outOfSteps`, sent with that request only and not kept), asking
    the model to say what it did or found and what's left, and to ask whether to carry on. Its tools
    stay offered, so the server's cached prompt still serves the request, but every call is refused
    (`NO_STEPS_LEFT`). If it calls a tool anyway or the request fails, the agent says it instead
    (`ranOut`: how many changes it made, and the question). The answer ends normally, so voice
    speaks it, and the question lets "yes" pick up from there with all its steps again.
  - A cancel aborts the run.
  - A run that fails is answered with an error worded for the person: the server is unreachable,
    the key was refused, the model is unknown, or the conversation is too long.
  - Another model answering (`substitution`, servers on this Mac only: an answer's
    `responseModel` that isn't `sameModel` as the chosen one) stops the run: seen in the live
    generation or a settled entry, the run is aborted, the rest of that answer isn't streamed, tool
    calls refuse to run, and the prompt fails with the explanation. LM Studio answers a model it
    doesn't have with whichever one is loaded. Hosted servers answer with dated names and aren't
    checked.
- **ACP** (`server.ts`) offers `initialize`, `session/new`, `session/load` (which replays the user
  and agent messages), `session/prompt`, `session/cancel` and the extension methods
  `_toolbelt/probe`, `_toolbelt/idle` and `_toolbelt/notes`. It never asks the client anything.
- **A failed call isn't repeated** (`agent.ts`, `Chat.failed`): while one prompt is answered, a
  call ToolBelt refused is remembered by tool and arguments (`stable`: key order doesn't matter).
  The same call again isn't sent: it fails at once with the first message and `REPEATED`, which
  tells the model to change what the message names or say what's in the way. Small models repeat
  a refused call word for word, and each one is a wait. The next prompt starts over, and so does
  a change that went through or a batch that stopped part-way (`PARTLY_DONE`, ToolBelt's "ran and
  stays done"): what was refused for naming something that wasn't there may go through now.
- **A read isn't repeated** (`Chat.read`, `ALREADY_READ`): a read-only call made again with the
  same arguments, while one prompt is answered and nothing was changed since, isn't sent: it
  fails with `ALREADY_READ`, which tells the model to use the result it has. A change
  (`CHANGING`: `change`, and `run_action`, `fill_form` and `run_batch`, which ToolBelt no longer
  lists but still runs) and the next prompt start over.
- **An answer that keeps repeating is stopped** (`repeated`, `MAX_REPEATS`): past two calls that
  weren't sent (a failed call again, or a read again), the model isn't going to change course: it
  repeats to its step limit, each call a wait, and then answers nothing. The run is aborted and
  the model answers once more without tools (`wrapUp` with `STUCK`, as when the steps run out):
  what it did, what ToolBelt refused and what the person can say or do instead, in words for
  them. When it can't, the person gets one sentence (`Chat.gaveUp`): what ToolBelt refused, in
  its words, or that the answer got stuck. The prompt ends as `end_turn`.
- **What it writes beside a tool call is working talk** (`entry`): after its first call of a
  prompt, text in a message that also calls a tool ("the role takes a name, let me correct
  that") is reported as a thought, so it is shown as such and not read aloud. What it says before
  its first call ("I'll set that up") is part of the answer. One exception: when that text is the
  question the answer stops at (the change beside it waits for the person's answer, `Chat.asked`),
  it is the answer, and is said (`Chat.aside`).
- **An answer that says it changed something, and didn't, is sent back once** (`recheck`,
  `claimsChange`, `CLAIMED`): a small model says "I've added the card" for what it meant to do.
  When an answer claims a change and none was made while answering, the model gets `CLAIMED` as
  a message of ToolBelt's and goes on with its tools. What it writes then is kept back
  (`Chat.held`, shown as a thought) until the outcome is known: if it made the change, or says
  it didn't and asks for what it needs (`ownsUp`), that is the rest of the answer; if it only
  meant what an earlier message of the chat changed (`Chat.changed`, `looksBack`), the answer
  stands as it was; if it claims again, says nothing, or the chat never changed anything, the
  person is told `NOT_CHANGED`.
- **An answer stops at its question** (`ask.ts`; `asks` and `written` in `agent.ts`). A small
  model with thinking off writes a question ("Should its subtasks go too, or stay?") and then makes
  the change anyway in the same answer. Before a change call (`CHANGING`) runs, the text the answer
  wrote is judged: its messages since the person's, from after the last change that ran (a refused
  or unsent one made none), through the message that makes the call (`writtenBefore`). Nothing
  written means nothing to judge. The judge is the decision model on the model server (d3-mini,
  `pickDecisionModel`, found once per agent): one choice question on `/v1/systemone`, given what
  the person said and what the answer wrote: asks, offers or tells. It stops the change only when
  "asks" scores at least `ASKS_AT` (0.8): questions that waited for an answer scored 0.84 and more,
  an offer made before the change asked for up to 0.76, narration up to 0.37. Without a decision
  model, or when it fails or takes over 2.5 s, a rule decides: the text ends with a question. A
  stopped change isn't sent: it fails with `ASKED_FIRST`, the run is aborted, and the question is
  the answer (`Chat.asked`; the prompt ends as `end_turn`). The model tells a question that waits
  from one it answers itself and from an offer, and catches one with no question mark ("Let me know
  whether they should go too"). Change the wording or `ASKS_AT` only with the agent-model
  evaluation (toolbelt's `evals/agent-models`) at hand.
- **Plugin maps** (`maps.ts`; `view`, `keep`, `learn`, `show` and `restore` in `agent.ts`).
  ToolBelt's `read_map` gives a plugin's interaction map: its screens and filters, each action
  and which rows offer it, the dialogs actions open with their fields, and a row's fields (about
  10 KB for OnTrack). With the map in the system prompt the model changes things without a call to
  learn what a plugin offers: on ToolBelt's 24 action cases, three runs each with Qwen 3.8 27B,
  69 of 72 passed at 1.9 calls a conversation with the map in the prompt, and 64 of 72 at 3.0
  calls when the model read it itself.
  - *The section.* The maps are the system prompt's last section (`maps`: `MAPS_INTRO`, then
    each map whole), after everything that is the same for every chat. Requests carry
    `Chat.shown`, which is set from the kept maps (`Chat.maps`) only where the prompt may change:
    when the chat opens, before a question and when a summary is written.
    Never in the middle of an answer: a changed system prompt makes the server read the whole
    conversation again.
  - *The plugin in view.* A new chat reads the map of one plugin before its first question
    (`MAP_WAIT_MS`, 10 s, then it goes on without). Which one: the plugin the client names in
    `_meta.toolbelt.plugin` of `session/new`, else `startingPlugin`: the plugin a chat last named
    in a call (`STATE/last-plugin`, written by `remember`) if ToolBelt's instructions still list
    it, else the only plugin the agent can act in, else the only plugin. Otherwise none: the
    model has `read_map`. `session/prompt` takes `_meta.toolbelt.plugin` too: another plugin than
    the chat's has its map read before the question is asked, and both are kept. The plugin
    sends both: ToolBelt says which plugin's screen the person has open under the floating window
    (`ctx.inView`, capability `in-view`; with a paired phone, the screen used last), and
    `AgentSession` passes its id (`SessionOptions.inView`, `inViewMeta`) with `session/new` and
    with every `session/prompt`, to the agents in `IN_VIEW_AGENTS` (the Direct agent only; Claude
    Code's `session/new` keeps its own `_meta`). While no plugin's screen is in view (Settings,
    History, a closed window) or ToolBelt doesn't say, nothing is sent: a new chat then starts from
    `startingPlugin`, and an open one keeps the plugin it has. A session opened ahead of the first
    question (`prepare`) gets the plugin in view at that moment, and the question the one at its.
  - *Through summaries.* The system prompt isn't part of what a summary replaces: pi-durable
    renders the sections again before each request and writes them whole after a compaction, so a
    kept map stays as it is. A map the model read itself (`read_map` with a plugin) is a tool
    result, which a summary would cut to nothing: the `beforeCompact` hook finds the maps in the
    messages the summary replaces (`mapsRead`) and keeps them (`keep`), so they're in the prompt
    from the request after the summary, which reads the whole prompt anyway. The summarizer's
    transcript gets `MAP_LEFT_OUT` in a map's place.
  - *Room.* At most `MAX_MAPS` (3) and `MAPS_SHARE` (a quarter) of the context together, counted
    as four characters a token (`fitMaps`): the map kept longest goes first, the plugin in view's
    last, and a map too long on its own isn't kept.
  - *Staying right.* A map's second line carries an id that changes when the plugin's labels,
    settings or version change what it says (`mapId`). A kept map is read once and not again, per
    question or on a timer: it is replaced when the plugin comes into view again after another
    (`view`), and when the model reads the map of that plugin itself: the kept one follows it
    (`learn`), from the next question on.
  - *Reopened chats* take up the maps their prompt had (`restore`, from the sections pi-durable
    replays; `shownMaps` splits them by their first lines), as they were.
  - A ToolBelt without `read_map` in its tool list gets no maps (`Chat.mapped`).
- **Long chats** (`context.ts`, hooks installed with the tools). The aim is that a summary never
  happens while the person waits, and costs little when it does:
  - *Superseded screen reads* (`pruneStaleReads`, a `beforeRequest` hook): a request leaves out a
    `read_screen` result that a later read of the same thing (plugin, screen, copy, and the same
    row, table, page and view) replaced within the same turn. A read of another row or page
    replaces nothing: leaving out one row's read when the next row is read made a model read the
    two in turns until its steps ran out. A failed read replaces nothing either. Only within a turn, because the choice never changes afterwards: leaving a read out
    changes the prompt from there on, and the server would work through everything after it again.
    The stored history keeps every read.
  - *Idle summaries* (`_toolbelt/idle`, an ACP extension method; `ModelApiAgent.idle`): the plugin
    calls it a moment after an answer (and, while talking, 2 s after the voice has finished
    speaking), 8 s after an answer that asked something, and never while the person is talking
    (the engine's state says `hearing`).
    When the last request's size (its usage) is past `IDLE_SUMMARY_SHARE` (half the context), the
    agent asks pi-durable for a manual compaction, waits for it to be placed, then warms the cache.
    Automatic compaction runs only at the blocking threshold (`compactionSettings`: `reserveTokens` a
    quarter of the context, no background compaction), a safety net for a chat that grows within one
    answer. A summary keeps an eighth of the context verbatim (`keepRecentTokens`). A cancelled turn
    aborts a compaction in progress, and its summary request with it.
  - *Short summaries* (a `beforeCompact` hook, `summarize`): at most `SUMMARY_TOKENS` (600) from a
    plain transcript of the leaner context (`transcript`: tool results cut to 600 characters, a plugin's map
    left out, thinking left out) with `SUMMARY_PROMPT`, by `SUMMARY_MODEL` when set. The prompt asks first
    for what the person said, decided or was told, with figures exactly as given, then for the
    changes made, and for rows by their titles, never an id alone: after a summary that kept ids,
    a model changed the wrong row from an id it remembered. A failure lets pi-durable
    write its own. About 5–7 s with Qwen 3.8 27B, against about 30 s before.
  - *Warming the cache* (`warm`, local servers): a throwaway fork of the chat at its newest entry
    submits one input; a `beforeProviderRequest` hook (`warmUp`) asks for a single token and, over
    Chat Completions, leaves that input out, so the request ends with the last answer and the next
    question extends it. oMLX reuses the cache of a prompt a later one extends (measured 11 of 11),
    and only sometimes of one that merely shares a beginning. The fork is never shown.
  - *Saying so* (`live`): while a compaction the answer waits for runs (`pi.live.compactions` with
    `blocking`), the agent reports `agent_thought_chunk` with `_meta.toolbelt.compacting` true, and
    false after. The plugin shows "catching up on the conversation…" and the voice says so.
  - *Notes* (`_toolbelt/notes`, an ACP extension method; `ModelApiAgent.notes`): the ongoing
    conversation's running summary, for the session after this one. Written like a short summary
    (`summarize`, by `SUMMARY_MODEL` when set, at most `NOTES_TOKENS`) from the model's context as it
    stands (`Conversation.context`: an earlier summary or the notes the session started with, then
    what followed) with `NOTES_PROMPT`, which puts what lasts first (the person, their facts and
    decisions, changes made, what's open) and asks for dates as dates, since notes are read hours or
    days later. With `notes` (and `edited`) in the params, the notes as they are follow the
    transcript (`currentNotes`): the new ones build on them, and when the person edited them, what
    they changed or removed stays so. Answers `{ text, ms }`, `text` null when nothing was asked;
    changes nothing in the chat, and waits for an idle summary in progress. The summarizer's transcript marks an earlier
    summary at the start of the context as one (`transcript`), not as the person's words.
- **Probe** (`_toolbelt/probe`, an ACP extension method): one request with a single `ping` tool,
  answering `{ ok, text }` or `{ ok: false, reason, text }` with `reason` `server` (unreachable,
  refused key, unknown model), `tools` (answered without calling it), `model` or `substituted`
  (another model answered). The settings'
  Test calls it after opening a session (`AgentSession.check`) and shows its `text`; a failure's
  `reason` opens "Before you start".
- **Keeping the model loaded** (`src/keeper.ts`, in the plugin's process, active mode only): with
  `modelApi.keepLoaded` `"on"`, while Direct is the agent in use and its address is on this Mac
  (`isLocal`), `ModelKeeper` sends `pingModel` (a one-token request: `max_tokens: 1` over Chat
  Completions or Messages, `max_output_tokens: 16` over Responses, 180 s limit) at once and then
  every 60 s, skipping a round while a chat is answered. A real request, not a server's list of
  loaded models: oMLX kept listing a model whose engine had exited until a request came, and that
  request reloads it. An answer whose `model` isn't the one asked for (`sameModel`, allowing
  `@variant` and `:latest`) is a failure: LM Studio answers an unknown model with whichever one is
  loaded. A check slower than 5 s means the server loaded the model, or was busy
  (logged, and said under the switch).

  The person runs the server too (stops, upgrades, quits or uninstalls it, loads other models,
  unloads this one, keeps it busy), so checks back off exponentially (`backoff`: 1, 2, 4, 8, then
  15 minutes) in two cases: while they fail, and while every check has to load the model again
  (`reloads`: something else keeps unloading it, and loading it each minute would fight that). A
  quick successful check returns to every 60 s; so does **Try now** (`keep-retry`), a chat that
  was answered while checks were failing, and any settings change (a new target starts over).
  Every failure is logged and shown under the switch with the next try's time. From the second
  failure in a row (`NOTIFY_AFTER`; a server restarting for an upgrade misses one check) the
  plugin toasts the reason, sets the badge `!` and shows it above the composer; the next success
  toasts that the model is loaded again and clears the badge (start clears a badge left from
  before a restart). The first check in a row that had to reload the model again toasts once.
  Saving settings or switching agents starts, retargets or stops it. Hosted servers aren't
  offered it. ToolBelt never starts, stops or unloads anything on the server.
- **Models**: the settings list the server's models (`listModels`, `GET <url>/models` with the
  key) when the page opens and when the server, address, API or key changes, for the model field.

## ACP client and session

`src/acp.ts` is a minimal ACP v1 client over the agent's stdio: `initialize` (client capabilities:
no file system, no terminal), `session/new`, `session/load`, `session/prompt`, `session/cancel`, `session/update`
notifications and `session/request_permission` requests. Any other request from the agent
(`fs/*`, `terminal/*`, …) is answered with JSON-RPC error -32601. Lines that aren't JSON are
ignored (agents that log to stdout).

`src/session.ts` (`AgentSession`) owns one conversation:

- For the Direct agent (`PREPARED_AGENT`), `prepare()` starts the agent and opens a session
  before the question: on start (active mode), after a new chat, and after the agent in use or its
  setup changed (`unprepare()` first closes a prepared session that wasn't asked anything). The
  question then reuses it, waiting for a prepare still in progress. A prepare fails quietly (the
  question reports the problem) and gives up when a new or saved chat overtakes it. A session
  closed without being asked anything is `discarded`: the plugin removes its
  `model-api/<session id>/` folder (also after Test). Since a reload or crash can skip `stop`,
  start (active mode) also removes `model-api/` chats whose `main.jsonl` has no `pi.user` entry
  (`sweepUnusedSessions`): never asked anything, so nothing could reopen them. Other agents aren't prepared: they'd keep a
  process running and might record an empty session for a gain of a fraction of a second.
- The first question starts the agent in `<data>/workspace` (an empty folder) and opens a session
  whose only MCP server is Toolbelt's: `TOOLBELT_AGENT_COMMAND` (the SDK's `agentCommand()`) plus
  `mcp --client "Assistant via <agent name>"`, so Toolbelt's grants and audit log name it. When the
  socket in that command doesn't exist, the chat says to turn on Settings → Agent Access instead.
- For Claude Code the session's `_meta.claudeCode.options` (`CLAUDE_ISOLATION`) sets `tools: []`
  (no built-in tools), `settingSources: []` (none of the person's Claude settings, hooks or
  permission rules), `strictMcpConfig: true` (none of their MCP servers) and
  `allowDangerouslySkipPermissions: false`. Its adapter still starts the session in the person's
  `permissions.defaultMode` (it reads their settings itself), often Auto, which decides without
  asking and, through another endpoint such as a local model, refuses every tool. So after
  `session/new` or `session/load`, when the reported modes aren't already `default`, the session
  asks for `session/set_mode` `default` (`CLAUDE_MODE`), where every tool call becomes a
  permission request (below).
- The first prompt carries `PREAMBLE` (`introFor`), which tells the agent where it is and which
  Toolbelt tools it has; follow-ups reuse the session. Direct gets none: its system prompt says
  it (`model-api/prompt.ts`). Every question starts with when it was sent (`sentAt`:
  "(Sent Friday, November 27, 2026 at 2:03 PM, Europe/Budapest.)"), since a chat can be picked up
  again days later.
- Permission requests are allowed (`allow_once`) only for Toolbelt's MCP tools
  (`mcp__toolbelt__<tool>` or `toolbelt.<tool>`, any tool name: `change`
  included) and refused otherwise, with a line in the chat. Toolbelt's own access levels, grants
  and approvals still apply to the allowed ones.
- `PREAMBLE` agrees with ToolBelt's MCP server instructions: it lists the reading tools with
  `read_map` (the plugins, and a plugin's map, read once before the first change in it) and
  `change`, says that changes ask the person in ToolBelt and wait up to a
  minute, to make them only when the person asked or agreed and never to retry a refusal, and that
  other plugins are read-only.
- **Waiting for an approval.** ToolBelt draws its approval dialog over the floating window; the
  plugin never draws one. While a ToolBelt call waits for the person, its tool row says "Waiting
  for your approval in ToolBelt…" and the panel's subtitle "<agent> · waiting for your
  approval…" (`Chat.waiting`). An agent that relays ToolBelt's MCP progress sets it at once
  (`_meta.toolbelt.progress` on a tool call update: the Direct agent does). For other agents
  (ACP has no progress update for a tool call), a `change` or `show_screen` call (`APPROVAL_TOOLS`, which also has the three tools
  `change` replaced: ToolBelt still runs them when an agent calls them by name)
  still running after `WAIT_MS` (1 s) is marked waiting. It clears when the call settles or the
  answer ends.
- A new chat, another agent or another custom command closes the agent; the next question starts
  it again. An agent that exits mid-answer leaves the reason in the chat.
- **Renewing** (`renew`, for the ongoing conversation): the agent's session closes but the
  conversation stays; the next question opens a new session (opened ahead by `prepare` for Direct)
  whose first prompt carries a recap of everything but that question (`SessionOptions.recap`, by
  default `carryOver` without notes; the same recap a continued chat gets when its agent can't
  reopen its session). `ask`'s `before` runs once the question shows and before the agent is
  reached, reported as catching up (`compacting`, and `_meta.toolbelt.compacting` to listeners, so
  the voice says so): the ongoing conversation's break. `notes(ms, current)` asks `NOTES_AGENT`
  (Direct) for `_toolbelt/notes` with the notes as they are, reopening its saved session with
  `session/load` when it isn't open (another agent's saved session isn't started for it); null for
  other agents, a session not asked anything, a failure or no answer within `ms`. `tell(text)` adds
  a text before the next question in this session (the person edited the notes), unless that
  question opens a new session with a recap, which says it anyway.

`src/chat.ts` turns session updates into messages: answer chunks into one assistant message per
turn, thought chunks into one `thought` message until something else arrives, and tool calls into
tool rows that update in place (named without the `mcp__toolbelt__` prefix, their line saying what
the call was about from its input's `plugin`, `screen`, `query`, `action` or `form`, with their
input and output as details, capped at 4,000 characters, a `status`, and when they started). Plans
aren't shown. With `ui.conversation-steps` the conversation gets them all and `working`, and
ToolBelt folds each question's work under "Worked for …"; an older ToolBelt gets the messages
without thoughts or tool status (`withoutSteps`). ACP's `usage_update` (`used` tokens of a `size`-token context) is kept by the session
(`AgentSession.usage`, cleared by a new chat, marked `summarized` by an idle summary) and shown
as the floating window's `meter` (with `ui.floating-meter`; `meterOf`): a ring filled to the
share used, amber from `IDLE_SUMMARY_SHARE` less 10 points and red from the blocking threshold
(the context less `reserveTokens`) less 10 for Direct (60% and 80% for other agents), and
busy while a summary is written (`compacting`, or `AgentSession.summarizing` during an idle call
made past half). Older hosts get "Direct · context 38%" in the title instead. The Direct
agent reports usage after each request (its usage against the context it works within).

## Saved chats

`src/threads.ts` keeps chats in `<data>/threads/`: `index.json` (id, title, created, updated,
pinned, agent, agentName, count) and `<id>.json` (messages as shown, the agent's session id),
written atomically. A chat is saved when its first question is asked and again when the answer
ends (`persist()` in index.ts); its title is the first question, shortened to 60 characters.
`Settings.keep` (`off`, `30`, `90`, `forever`; default 30) prunes unpinned chats by last use at
start, when a new chat is saved and when it changes; at most 200 unpinned chats are kept. The
ongoing conversation (`ongoing: true` in the index, `notes` in its file) isn't pruned: its older
parts move to `<id>.parts.jsonl` and are deleted by age instead (below). With
`off`, new chats aren't saved. `Delete all` removes the folder. Ids are checked against
`/^[a-z0-9]{6,24}$/` before touching files; a damaged index loads as no chats.

Opening a chat (`thread:<id>` or `open-thread`) shows its messages and remembers its session.
The next question continues it (`AgentSession.restore`): when the agent in use is the chat's agent
and offers `loadSession`, the session reopens with `session/load` (its replayed updates are
ignored, since the messages are already shown) and the question goes as a follow-up. Otherwise a
new session starts, and the first prompt carries the preamble and a recap of the conversation
(`Chat.transcript`: questions and answers with when they were written, newest kept within 8,000
characters, no tool output),
with a note in the chat. Deleting a chat removes only ToolBelt's copy; agents may keep their own
session records.

## One ongoing conversation (experimental)

`Settings.ongoing` (off by default; "One ongoing conversation" in the settings' Chats form) keeps
one conversation instead of separate chats (`src/ongoing.ts`). Turning it on puts the ongoing
conversation on screen (`enterOngoing`): the saved one (`Threads.ongoing`), else the chat on screen
becomes it (renamed `ONGOING_TITLE`), or the next chat saved. Turned on while an answer streams, it
switches when the answer ends. It's opened at start. Turned off, it stays a saved chat among the
others (still marked, so turning it on again continues it).

The agent's context can't grow with it, so the conversation is made of agent sessions (`Ongoing`):

- **Breaks.** After `BREAK_AFTER_MS` (2 hours) without a message from the person or the agent
  (`breakDue`), the agent's session ends, not the conversation (`takeBreak`): notes first, unless
  they cover the last message (they're retried once here), then `AgentSession.renew`, then the old
  Direct session's folder is removed (`retire`: nothing reopens it). A check once a minute (`tick`,
  active mode; not while answering or while the voice talks or hears) takes the break in the
  background and then prepares Direct's next session. A question that finds the break due
  (`before`, computed before the question is added) waits for it, catching up, then a separator
  (`separator`: a `system` message with the date and time the person came back, a note in the
  conversation) goes above the question. A break taken in the background isn't taken again.
- **Notes.** After `NOTES_AFTER_MS` (10 minutes) of quiet, `tick` brings the agent's notes up to
  date (`writeNotes`, once per last message, `NOTES_WAIT_MS` at most), so a break rarely waits for
  them; each time from the notes as they are. They're `{ text, at, edited? }`, `at` the last message
  they cover, kept with the conversation.
- **The person's notes** (the Notes page, `Ongoing.edit`): an edit replaces the notes (`edited`, the
  time; `at` stays, or 0 for notes written from nothing, so the agent folds the conversation in at
  the next refresh), and the next refresh may run for messages tried before. An agent session that's open is told the new notes
  with the next question (`AgentSession.tell`); a new one gets them in its recap. Notes the agent
  was writing during the edit are dropped. Cleared, there are no notes until the agent writes new
  ones. Notes the person writes are carried over with any agent, not only Direct.
- **What a new session is told** (`recap`, `carryOver`): the notes, then the last messages word for
  word (`Chat.transcript`: questions and answers with their times, no steps), newest kept within
  `WINDOW_WITH_NOTES` (3,000 characters), or `WINDOW` (8,000) when there are no notes or they miss
  the last messages. Agents that don't write notes (Claude Code, Codex, custom ones) always get the
  longer window. Within a session each agent's own summaries keep its context in bounds (Direct's
  idle summaries above). A server's prompt cache is cold after two quiet hours anyway, so starting
  from the smallest context is also the cheapest restart, which matters most on a local model.
- **Another agent** (`use`) renews instead of closing: the new agent is told the conversation so far.
- **Parts and the archive.** The conversation's parts are its sessions, each after the first
  starting with its separator (`partsOf`; a `system` message with a time is a separator). At every
  save (`persist`), whole parts beyond the last `RECENT_PARTS` (3), or while there are more than
  `RECENT_TURNS` (200) questions and answers, move to `threads/<id>.parts.jsonl` (`splitOff`,
  `Threads.archive`: one line per part, `{"end":…,"messages":[…]}`, oldest first); the last part
  always stays. Only the conversation's file (its recent parts) is loaded and rewritten. "Load
  previous parts…" (`earlier`, `loadPrevious` in index.ts) shows 40 more questions and answers,
  reading whole parts from the archive, newest first, once those on hand are all shown; only the
  parts' ends stay in memory (`Archive`: its count and the Keep chats cut). Parts moved while
  earlier ones are on screen stay on screen. The same works for the ongoing conversation opened from
  Chats once the setting is off.
- **What's kept.** Everything, until the Keep chats period deletes it: archived parts that ended
  before it (`Archive.prune`, at start and every save), and in the recent parts the messages before
  it, a question with its answer at a time (`trimConversation`). Tool calls before the last
  `DETAIL_TURNS` (100) questions and answers keep their line but not their input and output. With
  "Don't save chats" it lives in memory only, and nothing is archived. Delete all empties it,
  archive and notes included.

## Settings and switching

`src/settings.ts` keeps every agent's setup: `active` (a built-in id or `custom:<id>`), `custom`
(`id`, `name`, `command`, `vars`), `vars` (environment variables of built-in agents that take
them, by id: `key`, `value`, `selected`, `secret`), `modelApi` (the Direct agent's settings, as
strings, "" for the default) and `tested` (each agent's last start from the settings: `ok`,
`at`, `text`). A secret variable's value is in the Keychain, not here. The agent in use is always one that worked: `use` first starts the agent as it's
set up (a custom agent's draft) in a separate `AgentSession` whose `check()` opens a session
without prompting, then saves the draft, makes it active and closes the conversation's agent so
the next question starts the new one. If the start fails, nothing is saved and the active agent
stays. `test` does the same start without switching. Starting from the settings never touches the
conversation's own agent process.

Edits to a custom agent, a built-in agent's variables or the Direct settings go to an
in-memory draft (`drafts`) until `save`, `use` or `discard`, except a secret value, which Toolbelt
writes to the Keychain as it's typed (discarding the draft doesn't undo that); the
list says "Unsaved changes" meanwhile. A draft's failed start isn't remembered as the saved
setup's result. New custom agents exist only as drafts until saved. The agent in use can't be
deleted.

## Voice

Talking to the agent (capability `ui.voice`, ToolBelt's docs/plugins.md "Voice"). ToolBelt owns the
microphone and the speaker on each screen; the plugin owns the conversation.

- **The engine** (`src/voice/`) is detachable: it imports nothing of the chat, session or UI, takes
  16 kHz PCM16 and playback reports in, and talks back only through `EngineOut` messages (the strip's
  state and words, audio clips to play, flush, what was heard of a cut answer, an ignored
  turn, the end after quiet) and an `answer(text)` stream it's given. Moving it into a separate
  plugin or process means carrying those messages over stdio. Its parts, from the voice lab:
  - `turn.ts`: Silero VAD and Smart Turn v3.2 (onnxruntime). At each 200 ms pause Smart Turn and
    speech-to-text run side by side; `text.ts`'s `textCompleteness` (trailing "the", "and", a comma)
    and Smart Turn's confidence choose the wait (0, 0.6, 1.5, 2.5 or `longWait`), and the pause's
    words are the turn's transcript when nothing more is said.
  - `text.ts`'s `heardAs`: fillers, backchannels, lone words and fragments get no answer; "stop"
    stops; check-ins ("Are you still there?", "Hello?", `isCheckIn`) are answered by the voice.
  - `intent.ts`, `wordpiece.ts` and `decide.ts`: the turn classifier. bge-micro-v2 (a 3-layer
    sentence model, int8, about 0.5 ms a turn on the CPU) turns the words into a vector (BERT's
    word pieces in TypeScript, mean pooling); a softmax layer (`intent-head.json`) gives one of 11
    kinds (`INTENTS`: request, stop, attention, affirm, deny, backchannel, thanks, closing, repeat,
    aside, filler). The layer is trained by `scripts/intent-train.ts` (`bun run voice:intents`,
    deterministic) from the invented examples in `scripts/intent-examples.ts`, each also bare and
    after "um"/"okay"; the head records the examples' hash, and a test fails when they change
    without retraining. `decide` turns the rules' verdict, the kind and the moment (`Moment`: the
    voice talking, the agent working, a question heard, an answer to repeat, the word count) into
    what's done. The classifier is trusted only when sure, more so before it drops what the rules
    take for a request (`OVERRULE`, aside 0.65: no request in the test turns scores above 0.31 as said to someone else); the stop words and silence stay the rules'. Over
    its voice, pushing back (stop, closing, a "no" to no question) stops it: a short turn at 0.4,
    a long one only at 0.75, else it's answered as a request (which stops it too). Yes or no to a
    question heard is an answer; "thanks" and "that's all" while it works let it go on; once
    done, "thanks" gets "You're welcome." (`WELCOME`), "that's all" says goodbye and ends, and
    "say that again" replays the last answer without asking the agent. Said to someone else: not
    answered, with the note. `classify: false` (Advanced) leaves the rules alone. Only the stop
    words skip the echo and voiceprint checks, so the voice's own words heard as "stop" are still
    its echo. Each turn logs the kind, its probability and the time taken (`intent`).
  - `controller.ts`: the conversation controller (experimental, `controller` in Advanced, off by
    default). A Jev-style decision model on the person's model server (`/v1/systemone`; d3-mini in
    oMLX, picked by `pickDecisionModel`) judges the words at each pause by the conversation: its
    last four lines, what the voice is doing (listening, working, speaking and what it said), and
    the words so far. One choice question, ten options: act, wait, amend, hold, stop, ignore,
    repeat, thanks, bye, checkin. The wording asks what the person said, not what the assistant should
    do; that scored far better and is part of the model's input, so change it only with an
    evaluation. The model rereads its whole input on each call (about 1 ms a token, 0.2–0.35 s
    here), hence the short history.
    - The turn detector's `judge` runs it while audio goes on: `wait` keeps listening for
      `longWaitMs` (then the turn goes to the agent, which asks for the rest); anything else ends
      the turn at once (`endReason: "judge"`). An answer that arrives after the person spoke
      again is dropped; without an answer the turn ends after `judgeWaitMs` of
      silence. Smart Turn and the word rules (`waitAfterPause`) aren't consulted.
    - `heardFrom` maps the decision to the engine's outcomes. A choice that would leave the
      words unanswered (stop, ignore, hold, repeat, thanks, bye, checkin) needs `SURE` (0.75);
      below it the agent gets the words (the turn's `why` says so). In real conversations a wrong
      "thanks" or "goodbye" came with 0.26–0.72 nearly every time. While the controller is on, the word rules (`heardAs`) and the turn classifier
      aren't run: a turn it didn't judge goes to the agent as a request. What stays are the checks
      of who is speaking (echo, voiceprint, a few words over the voice's first moments) and the
      timing that joins speech carried on right after a turn's end. Its "stop" is checked for
      echo, then stops the voice whoever said it. `amend`
      joins the request in progress however often (until the agent acts: then it is queued, and
      several queued pieces are one request). `hold` while it talks stops it with "I'm listening."
    - Without a decision model on the server the switch does nothing: the rules stand. Each turn
      logs `controller` (label, probability, ms); the session logs the
      model picked (`e: "controller"`).
  - `speaker.ts` and `fbank.ts`: the CAM++ voiceprint (Kaldi fbank in TypeScript), cosine against
    the enrolled one, threshold 0.5 (0.2 under 1.5 s of speech, a short continuation scored with
    the turn it continues; 0.4 for speech that began over the voice, `speakerOver`, since its echo
    pulls the person's score down); "stop" works for anyone.
    `SpeakerEncoder.sounds` reads one of the model's inner layers, a 512-number vector per 20 ms
    that still follows the sounds being said. The shipped file has no such output: `extraOutput`
    adds it as the model loads, by the 44 bytes after the file's own that name the layer (an ONNX
    file is a protobuf message, and two in a row read as one merged), so the pinned hash and the
    voiceprint stay as they were.
  - `wake.ts`: the call word, matched by its sounds in the person's own recordings, never by
    spelling. It uses no model of its own: the speaker model's `sounds`, weighed against how they
    usually are in ordinary speech (`wake-ordinary.json`: averages over 24 Mac voices in 20
    languages, made by `scripts/wake-ordinary.ts`, `bun run voice:wake`).
    - `fit` lines a recording up with the audio by dynamic time warping, up to twice as fast. The
      score is the mean distance over the worst-matching 0.2 s, not over the whole phrase: one wrong
      syllable is enough to refuse. Of the three recordings that fit best the middle one counts.
    - `WakeRecorder` takes four recordings, each a stretch of speech ended by 0.5 s of quiet,
      0.4–1.5 s long and like the ones before (`samePhrase`); when the second and third agree
      and the first doesn't, the first goes.
    - `WakeWord.cutoff` is `REACH` for the sensitivity (0.35, 0.4 or 0.45) plus half the
      recordings' average distance from each other (at most 0.17).
    - `WakeDetector` runs Silero on everything and, only while someone speaks, compares the last
      2 s every 240 ms (about a tenth of a core then, next to nothing in quiet; the model runs on one thread,
      since a second one doubles the work for a third less time). It tells of a `call`, of the
      phrase in another voice (`not-me`, with `onlyMe`), and of each stretch of speech that wasn't
      it (`other`, with the closest it came).
    - The voice check compares the phrase with the four recordings' own voiceprints (average
      likeness at least `WakeWord.voiceNeeds`: four fifths of how alike the recordings are to each
      other, between 0.3 and `WAKE_VOICE`, 0.4, since a real room makes one person's recordings
      far less alike than synthetic ones). The voiceprint of the read sentences isn't used: 0.6 s
      of speech is too little to compare with other words, but not with the same ones.
    - On synthetic speech (24 phrases and voices in 17 languages, echo, noise down to 10 dB,
      streamed through these classes) normal caught 93% of 576 calls; none of 288 clips of ordinary
      speech woke it, and one of 175 of other people saying the phrase passed the voice check, which refused
      3% of the person's own calls. Names that sound alike are its weak spot: "hey bunny", "hey
      daddy" and the like woke "hey buddy" in 36 of 48, other phrases' lookalikes in 2 of 80. In
      one person's first try with a phone in a real room, all 10 calls were caught (at 0.36–0.56, cutoff
      0.57) and none of 41 other things said (three came within 0.05); their voice likeness was
      0.38–0.52. No other person has been measured there.
  - `speech.ts`: speech-to-text (`/audio/transcriptions`) and streamed text-to-speech
    (`/audio/speech`, a WAV header then PCM) on Direct's model server's address and key. The
    speed setting goes to models that take `speed` (`takesSpeed`: Kokoro); for others `speak`
    sends 1 and runs the audio through `stretch.ts` before `onAudio`, so playback, the echo
    reference and the voice log all get the same, stretched audio. `talk.ts` reads the speed for
    each phrase, so a change is heard at the next one.
  - `speakable.ts`: an answer's phrase as the voice should say it. For any language: Markdown to
    its words (a list's items one after another, a heading as a sentence), dashes and ellipses to
    commas and stops, brackets to commas, URLs to their site, long IDs (hashes, UUIDs) and emoji
    dropped. With an English voice (`englishVoice`) and text that looks English (`looksEnglish`:
    no foreign letters in a third of its words, and a common English word in six or more), also
    words for what's written: "No. 1", "#79" and "№" as "number", ranges, money, "%", "×",
    times ("9:00 AM" → "9 AM"; VibeVoice garbles "a.m."), month and day abbreviations (Kokoro reads
    "Dec" as "deck"), "e.g.", "vs.", "&", "→", "↻", "/" between words and ⌘-style keys. Unsure
    means left alone. The agents are asked for speakable answers in the first place (`SPOKEN`).
  - `stretch.ts`: streaming WSOLA time-stretch: 30 ms Hann frames at half-frame steps, each taken
    at the speed's pace and nudged by up to 8 ms to where it best continues the last, so the pitch
    stays and frames join in phase. Output starts after about 40 ms of input; `flush` makes the
    total exactly the input's length over the speed.
  - `engine.ts`: replies run beside turn detection. Talking over the spoken answer leaves it at
    full volume until 1.2 s of the person's voice stops it (`bargeInMs`, the full voiceprint bar);
    a check that doesn't stop it is made again every 0.5 s while they keep talking
    (`bargeInAgainMs`), as the echo can blur the first second. Speech that began in the voice's
    first moments is checked by length only once those are over, and only with a voiceprint.
    Shorter speech is decided once heard, so "yeah" lets the answer go on and a request stops it. "Yeah" or "sure"
    counts as answering only a question the person has heard play (`lastHeard`). While the agent works silently
    nothing is stopped until the turn is heard: a check-in gets "Still on it." (`STILL`) and the work
    goes on; a request replaces the turn while the agent is only thinking, but once it acts (a tool
    call or an approval wait) it's queued and asked when the turn ends ("Got it, I'll do that
    next.", `QUEUED`); "stop" stops either way. Picking up again before the reply could be heard,
    and before the agent acts, joins both parts. Answers are split into phrases
    (`PhraseSplitter`; "No." before a number never ends one) and spoken as they stream. Each phrase
    is its own text-to-speech request, and the voice model starts it as a new sentence (its pitch
    restarts and it may pause; VibeVoice sometimes adds words after a trailing comma), so a phrase
    is a whole sentence where it can be: it ends at a comma, colon or semicolon only in a hurry,
    for the first phrase (the voice starts sooner) and when the audio already made would run out
    within `HURRY_MS` (1 s; checked as text arrives and every 100 ms), at the last clause then. The
    first phrase waits up to `FIRST_SENTENCE_WAIT_MS` (0.4 s) for its sentence to end before it
    breaks at its first clause, counted from when that clause could have been said (a timer says it
    then), so the voice starts at most 0.4 s later than breaking at once; in the voice log 49 of
    84 first sentences that broke there ended within that. A
    sentence past 400 characters ends at its last clause. Agents write far faster than the voice
    speaks (logged: a median 185 characters a second against 12–15), so this rarely leaves the
    voice waiting. Each phrase goes
    through `speakable` first (`Speech.speakable`, bound by `talk.ts` to the voice's language):
    the voice model gets it in words, while `cut` and the chat keep what was written. The voice's own phrases (`local`; never part of
    what `cut` reports): a short acknowledgement when the work will take a while and nothing was said
    yet, after 0.7 s of quiet or as the second tool call starts (`ACKS`, `ackAfterMs`, `ackTools`, 14 variations, never the
    same twice running; an answer that is ready sooner skips it), "I need
    your OK on the screen" once per approval wait (`WAITING`, at most every 20 s), "Still on it."
    after 15 s of quiet while it works and every 30 s after (`stillFirstMs`, `stillAgainMs`), and
    "I'm here." for a check-in while idle (`HERE`); a check-in while it talks ("Hello? Listen!")
    stops it, and it says it's listening (`LISTENING`). A check-in in the person's voice within 20 s of
    a turn the voice check refused answers that turn instead (`refusedRecentMs`, as **That was
    me** would). Speech that ends while the voice plays, or within 2.5 s of it (`echoMs`), and is
    mostly its own recent words in order (`echoes`: at least four words, 85% of them) is its echo,
    unless it's at least 1.5 s long and the voiceprint scores it 0.6 or more (`echoOverrule`): the
    person repeating its words
    (a phone's speaker reaching the microphone): ignored without a note, and never answered by a
    check-in. Speech that began while the voice played (`over`, or within `overMs` of a clip
    ending) is held to less, since a phone's echo comes back short and garbled: two or three words
    that are all the voice's, or 60% of four or more, numbers compared digit by digit ("22" heard
    as "two"). The voice also learns its own sound: the speaker model's print of its first 6 s of
    speech (`hearOwn`), against which speech over it is scored (`own`, logged); 0.6 or more
    (`ownVoice`) is its echo whatever the words, unless the voice check says it's the person. The
    bar is set from measurements with a synthetic voice (a clear echo 0.65–0.9, a faint or very
    short one 0.2–0.5, another voice 0.1–0.3, a person over a loud echo up to 0.57), so it takes
    only clear echoes. In the first 2 s after the voice starts playing (`firstPhraseMs`, when a
    phone's echo cancelling hasn't settled) talking over it doesn't stop it by length, only once
    heard, and up to `firstPhraseWords` (three) words that aren't "stop" get no answer, with the "Not answered" note
    (not over the goodbye). After the quiet spell it says "I'll stop listening for now." (`BYE`) and ends once
    that has played; the person talking meanwhile keeps it going. Speech that starts over the
    goodbye doesn't by itself: the end is held (`byeDue`) until that turn is heard, and stands
    when it was the goodbye's own echo, another voice or nothing. Muting (`voice.mute`) drops a turn being
    heard and stops the quiet spell counting until unmuted. The spell runs on the wall clock, not on
    audio: when no microphone audio has arrived for the quiet spell (a hidden window), it ends without a
    goodbye, whatever was half-heard; with an answer or an approval still in progress it waits four
    spells (`DEAF_BUSY_FACTOR`). Muted, it ends after ten spells (`MUTED_FACTOR`), and a goodbye the
    device doesn't report played within 10 s (`BYE_WAIT_MS`) ends it anyway.
  - `tuning.ts`: the table behind **Advanced** in the voice settings: every timing and spoken extra
    of the engine (filler delay and count, reminders, turn-taking waits, barge-in length, the echo
    and own-voice limits), each with its label, usual values and range, and a switch for each
    thing the voice says by itself (`say*`, `ack`) and the person's own phrases per kind
    (`PhraseKind`). The settings keep only what differs from `ENGINE_DEFAULTS`
    (`voice.tuned`, `voice.phrases`), so an improved default reaches whoever hasn't changed it;
    `engineConfig` merges them, at a conversation's start and live on any change. A new engine
    setting that people may want to try goes in `TUNING`: its field, parsing and tests follow from
    the table. The screen (`advancedCard` in `ui.ts`) is a collapsible card per group; a time is a
    combobox taking a usual value or a typed one (“0.7 s”, “700 ms”).
  - `runtime.ts`: loads onnxruntime from the payload (or the dependency when developing) and finds
    the models. Nothing is downloaded at runtime.
- **The controller** (`src/talk.ts`) starts an engine per voice session (the models load on the
  first one), feeds it the session's audio, plays its clips with `ctx.voice`, and answers a turn by
  asking it in the chat (`AgentSession.ask(text, { spoken: true })`, which adds `SPOKEN`, asking for
  a short answer written as it's heard: short sentences, each item in a sentence of its own (a
  list joined with commas is one long sentence to listen to), no Markdown, symbols or dashes,
  numbers as they're said, no abbreviations, URLs or IDs) while listening to the session's updates (`AgentSession.listen`): message
  chunks, tool calls and approval waits (`Chat.waiting`, shown as `waiting`; `show_screen` counts
  as an approval tool, since it asks when there's no grant). A barge-in stops the agent (`session/cancel`) and marks where it was cut
  (`Chat.cut`: what was heard as written, a ⏸, then the unsaid rest in italics); a joined turn takes back the question it continues (`Chat.retract`). Spoken
  questions show as "You · spoken". Notes: "Not your voice" with **That was me** (`voice-heard`,
  which answers the refused turn) and "Not answered: “…”", for 5 s. A spoken question the agent
  couldn't answer (it didn't start, ToolBelt is out of reach) gets the problem said aloud
  (`spokenProblem`). Each turn is logged with the voice check's score against its threshold.
  As a conversation starts it asks speech-to-text, text-to-speech and (through `warm`, for Direct
  on this Mac) the answering model for something small, so the server has loaded them by the time
  the first question ends.
- **Its own phrases are made ahead** (`src/voice/phrases.ts`, `OwnPhrases`): "One sec." is said just
  as the answering model starts reading the question, and a model server on the same GPU then makes
  speech slower than it plays (measured: 4 to 11 breaks in a phrase of a second). So once a conversation is on, every phrase it
  may say (`ownPhrases()`) is made one at a time while nobody speaks or waits (`quiet`), and kept in
  memory for the server, model, voice and speed, across conversations. A phrase that isn't ready is
  made whole before it plays: later, never in pieces. Answers stream as before.
- **The voice log** (`src/voicelog.ts`, `voice/log.jsonl` in the data folder, mode 600): one JSON
  line per event, kept 14 days (pruned when the plugin first writes in a run; a file over 20 MB
  loses its older half). It is for reconstructing a conversation afterwards: what was heard, what
  was decided and why. It holds the person's words and what the voice said, stays on this
  computer and is never sent anywhere. The audio is kept apart, and only when asked (below). When a decision is added to the voice,
  its inputs and outcome go to this log (the engine's `trace`). The events:
  - `start` (the models, the changed settings as `tuned`, the whole engine `config`), `warm`
    (what, ms), `controller` (the decision model picked), `state` (each change of what the strip
    shows), `mute` and `unmute` (the person pressed Mute or Unmute), `error`, `end`.
  - `speech`: `start` (was the voice playing, was the agent busy, ms since it last played),
    `confirmed` (does it carry on the last turn, with the voice check's score), `cancelled`.
  - `pause`: Smart Turn's probability, the words so far, the rules' verdict, the wait chosen and
    why, whether the controller is being asked. `judge`: what the controller was shown (`history`,
    `doing`, `said`) and its answer (label, every option's probability, ms), or its `error`.
  - `barge`: each check before stopping the voice: the voice check's score and what it needs,
    the own-voice score, `early`, and the `outcome` in words. `interrupt`: why the voice stopped
    (barge-in, resumed, stop, attention, closed) and what was playing or queued.
  - `turn` (the engine's `TurnSummary`): the words (`text`), what it was heard as and `why`, its
    `pauses`, seconds of speech, speech-to-text ms, the voice check's score, `over`, `own`,
    `echoBy`, `echoOverruled`, `bargeChecks`, `intent` or `controller` (with every option's
    probability), first phrase and first sound ms, why it was cut short, and for an answered turn
    its `tools`, `waitedMs`, `stills` and `longestQuietMs`; plus `mic`: chunks since the last
    turn, how many arrived more than 250 ms late and the longest gap.
  - `asked` (the text sent to the agent, and the turn it continues), `joins` (by the controller
    or by timing), `queued` (said while the agent acts), `ignored` (the words and the reason),
    `bye` (saying it, held while something is heard, cancelled because the person spoke, ended).
  - `say` (each phrase the voice speaks: clip, text as spoken, `written` when the answer had it
    otherwise, `local` for its own phrases), `phrase` (one of its own: `ready` when it was made
    ahead, and the ms until it could be sent), `phrases` (how many were made ahead, how many failed),
    `played` (a clip's length, `lateMs`, the delay of the network and the device's buffer, and
    `brokeMs`, how long it broke up because its audio came slower than it plays), `cut` (what
    was heard of an answer that was stopped), `step` (during an answer: a tool call and its
    plugin, an approval wait, catching up).
  - **Recordings** (`VoiceAudio`, `recordAudio` in Advanced, off by default): the microphone's
    audio as the plugin received it, one 16 kHz mono WAV per conversation in `voice/audio/` (mode
    600), kept 14 days and at most 2 GB (the oldest go first). The `start` line names the file,
    and every line of that conversation carries `audioMs`: how much audio had arrived when it was
    written, so a moment can be listened to or the conversation fed to the engine again.
    Enrollment audio is never kept.
- **Enrollment** uses the `enroll` composer (`voice.only`) on the "Only answer me" page: three
  sentences of at least 1.5 s each (`ENROLL_SENTENCES`), then the centroid is saved as
  `voice/voiceprint.json` (mode 600) and `onlyMe` is turned on.
- **The call word's page** (`src/callword.ts`, `voice-wake`; experimental) has the `wake` composer.
  Its microphone goes to `wake.ts` and nowhere else: no speech-to-text, no agent. Without a saved
  phrase, or after Record again (`voice-wake-again`), it records; then the same open microphone
  tries it, listing the last four verdicts with their scores, and form `voice-wake` (`wake`:
  `strict`, `normal`, `relaxed`) counts from the next check. The saved phrase stays until its replacement is
  complete. The microphone closes after two minutes without speech, or on leaving the page. The
  recordings are saved as `voice/wake.json`. A phrase and sentences that don't sound like one
  person (likeness under 0.3) are pointed out after recording either; Forget on "Only answer me"
  removes the phrase's voiceprints and keeps its sounds. Logged: `wake-start` (what for, the cutoff and what it's made of),
  `wake-record`, `wake-heard` (each verdict and its scores), `wake-voice`, `wake-forget`, `wake-end`.
- **Asleep** (`src/standby.ts`, `voice.standby`; experimental, capability `ui.voice-standby`). With voice
  and the switch on and a call word saved, each start of the plugin asks ToolBelt to listen while no
  conversation is on; ToolBelt owns the microphone, the person's permission, Pause and when it may
  listen, on the Mac or on a paired phone in its place (the same sessions, `via: "remote"`). Its audio goes to `wake.ts` alone; the last 6 s are held in memory. A call
  (`ctx.voice.call`) first puts the chat with its composer on screen: the ongoing conversation, the
  chat on screen when it was used within two hours, or a new one. What was said from the end of the
  call word (`WakeEvent.endMs`) goes to the conversation as its first audio, and so does the standby
  audio until the conversation's own microphone arrives. A call that opens nothing within 20 s of
  audio is given up. The phrase has to stand a little apart from what follows: run straight into the
  next word it sounds different and is mostly missed.
- **A called conversation** (`CALLED` in `talk.ts`) ends after 60 s in which nothing was said to it,
  whatever "End after quiet" says, or 8 s if nothing was said to it at all (`firstCloseMs`). With
  `idleBySpoken` only turns taken for it and its own answers restart the quiet; speech that began in
  time is waited for, later speech isn't. The last 15 s show in the strip's hint, and it ends with
  ToolBelt's falling tone, no spoken goodbye. Until its second question the strip has "Wasn't for
  you" (`voice-not-called`): it ends the conversation, takes its question and answer out of the chat
  and gives the next question a new session, so the agent doesn't know them either. Changes the
  person allowed stay.
- **What the log has of it**: `standby` (each state), `standby-start` (the cutoff, and `via`: the Mac or a phone), `wake` and
  `wake-near` (every call, the phrase in another voice, and misses within 15% of the cutoff, with
  their scores), `standby-end` (how much other speech there was and the closest it came), `called`
  (how much was handed over), `wake-missed`, and `wake-wrong` with the call's scores.
- **The window**: the chat composer gets `voice` when voice is on and ToolBelt offers `ui.voice`;
  the agents list gets a Voice row (`voice-settings`) opening the Voice settings page (form `voice`:
  `on`, `stt`, `tts`, `voice`, `speed`, `longWait`, `idle`, `show`; the "Only answer me" card with `voice-enroll`,
  `voice-forget` and form `voice-only`; the "Call word" card with `voice-wake`, `voice-wake-forget` and, in form `voice-wake`, `standby`). The server's speech models are listed when the page opens
  (`/models/status` on oMLX, else names) and with `voice-models`. For Kokoro the Voice choice lists
  only the voices graded C+ or better, best first, each with accent, gender, grade and what stands
  out (`src/voice/voices.ts`); for VibeVoice (`en-Emma_woman`) each voice by name with its
  language and gender, English first. With no voice chosen, `pickVoice` takes an English one
  (Heart, Emma, else the first `en-…`), and the "Best available" choice names it. With `show: "voice"` (Voice only) the window stays a bar while
  talking, even while the agent works, showing its current step; Show the chat opens the panel.
- **Packaging**: `scripts/voice-models.ts` fetches the four models and the classifier's vocabulary
  from pinned sources (a Silero commit, a Smart Turn revision, a sherpa-onnx release, a
  bge-micro-v2 revision) and checks their SHA-256;
  `scripts/build.ts` copies them, onnxruntime-node's JavaScript with its darwin-arm64 binding and
  `libonnxruntime.1.dylib`, onnxruntime-common and `licenses/` into `payload/voice` (about 59 MB of
  the archive, under ToolBelt's 64 MB archive limit: a bigger classifier needs that raised in the
  host first; GTE-small scored no better in its tests and didn't fit). `index.js` keeps `onnxruntime-node` external.

## Data

The stable plugin id is `agent`. Data schema 1: `settings.json` in the data folder, written
atomically: `active`, `custom`, `vars`, `modelApi`, `tested`, `keep` and `recent`, plus for older
versions `env` (Claude Code's variables as `NAME=value` lines), each custom agent's `env` lines
(both without secret variables) and the first version's `agent`, `customName`, `customCommand` and
`customEnv` mirrored from the agent in use. Saved `vars` win over lines; an older version's lines
load as variables, names that look secret (KEY, TOKEN, SECRET, PASSWORD, PASS, AUTH) marked
secret. On start (active mode) `toKeychain` moves any such variable that still has a value here
into the Keychain, once, and says so in the chat and a toast; a value it couldn't move stays and is
tried again next start. The first version's file loads as one active agent (a custom one becomes
`custom:1`). Unknown agents, malformed ids and results for missing agents are dropped.
`threads/` holds saved chats (above); `workspace/` is the agents' working folder; `model-api/`
holds the Direct agent's chats; `voice/voiceprint.json` the voiceprint (512 numbers, no audio);
`voice/wake.json` the call word (its four recordings as the model's numbers and voiceprints, no audio);
`voice/log.jsonl` the voice log (the last 14 days of spoken conversations: words, decisions and timings) and, when switched on, `voice/audio/` (their microphone audio).
`modelApi.keepLoaded` (`"on"` or `""`), `voice` (`on`, `stt`, `tts`, `voice`, `longWait`, `idle`,
`onlyMe`, `wake`, `standby`) and `ongoing`, and a saved chat's `ongoing` and `notes` (and its `<id>.parts.jsonl`
archive), were added within schema 1;
older versions ignore them (and show the ongoing conversation as a saved chat). Keychain items (Toolbelt's, per plugin): `model-api/key` and
`agents/<id>/env/<NAME>`; removing the plugin with its data deletes them.

## Tests

`test/fake-agent.ts` is an in-memory ACP agent with scripted turns. Tests cover the client
(capabilities offered, refused methods, permission answers, errors, a vanishing agent), the chat
model, agent lookup and command parsing, the session (MCP server and isolation, the preamble,
refused tools and allowed acting tools, the preamble, the approval wait, problems, stop, test
starts) and every view, validated against the SDK's tree schema, and settings loading (the first
version's file, bad values, the mirrored fields). `test/protocol.test.ts` runs the plugin in probe
mode through the SDK's `fakeHost`: every page renders with declared ids only, recent chats are
declared before they show, and events return results. `test/voice-engine.test.ts` runs the voice
engine with stand-in models (answering, fillers, barge-in with what was heard, joined turns, the
tool acknowledgement, approval waits, the voice check and "That was me", the end after quiet);
`test/voice-wake.test.ts` and `test/callword.test.ts` check the call word on made-up sounds, and once with
the real models on a Hungarian phrase spoken by a Mac voice (`voice-fixtures/wake-*.wav`);
`test/standby.test.ts` checks calls, the hand-over and called conversations with the real engine;
`test/voice-decide.test.ts` checks the turn policy with stand-in classifier results, and
`test/voice-intent.test.ts` runs the real classifier on held-out turns (`voice-intent-eval.ts`:
`EVAL`, and `CONFIRM`, written after the thresholds were set), each with its moment and what the
voice should do, against the word rules alone; it requires every shape from real conversations
right, no request the rules answered dropped, and a clear margin. `test/voice-text.test.ts`,
`voice-wordpiece.test.ts`, `voice-mel.test.ts` and `voice-fbank.test.ts` check the text rules, the tokenizer and
the features and models against Python references (the model checks need `bun run voice:models`).
`scripts/verify-package.ts` runs the built archive like Toolbelt does: the first-run agents list,
adding a custom agent and switching to it (a tiny stdio ACP agent that only opens sessions), the
ask bar, a question whose chat is saved, the bundled Direct agent answering `initialize` and
reporting a missing model, voice's runtime and models loading from the payload alone (on Apple
silicon; elsewhere its files are checked), then prepare and shutdown. `test/model-api.test.ts` covers the Direct
agent's settings, the server-only `fetch`, a conversation over each API against a fake server
(`test/model-api-fakes.ts`), errors, cancelling, reopening a kept chat in a new process, and the
agent process, from source and from a fresh bundle, with a real MCP server process.
`test/model-api-maps.test.ts` covers the maps against a fake ToolBelt with `read_map`
(`fakeMapMcp`): which plugin a chat starts with, the map read once and carried by every request,
going on without one, the client naming the plugin in view, a map the model read moving to the
system prompt when a real pi-durable summary replaces its read, the starting map unchanged by a
summary, no map read again while idle, the kept map following one the model read, and a reopened
chat's maps. `test/session.test.ts` covers the plugin in view sent with `session/new` and each
`session/prompt` to the Direct agent only, and renewing (the recap, a prepared renewed session,
notes from a reopened Direct session and from no other agent, catching up before a question).
`test/ongoing.test.ts` covers the ongoing conversation's breaks, notes and the person's edits to
them, separators, parts and what moves to the archive, what a new session is told and what's kept,
with a stand-in session; `test/threads.test.ts` the archive; `test/model-api-maps.test.ts` the
Direct agent's notes, also after a summary and built on the current notes; `test/session.test.ts`
what a session is told before its next question; `test/protocol.test.ts` turning it on and off,
the Notes page and loading an archived part.
