# Toolbelt Assistant

The Assistant plugin (id `agent`; this repository keeps the name `toolbelt-agent`). Ask an AI
assistant about your tools from inside [Toolbelt](https://github.com/tkarakai/toolbelt): a
floating ask bar that grows into a chat over whatever screen you're on. The agent reads your
Toolbelt screens through Toolbelt's own MCP server and, when you allow it, shows you what it found
and acts in the plugins you let agents act on.

It's a *floating plugin*: it has no screen of its own, only a window you move, resize and
minimize into its item at the bottom of Toolbelt's sidebar. The window doesn't block the screen
behind it, so you keep working while you talk to the agent.

## Use

1. In Toolbelt's plugin manager, enter `tkarakai/toolbelt-agent`, review the release and publisher,
   and approve execution. Plugin code runs with your user privileges; process isolation is not a
   security sandbox. Requires Toolbelt 0.34.0 or later on an Apple silicon Mac.
2. Turn on **Settings → Agent Access → Let agents use ToolBelt**, and choose there which plugins agents
   may read and which they may act on.
3. Press **⌘K** (or click **Assistant** at the bottom of the sidebar). The first time, the window opens
   on its list of agents: pick one and **Use** it:

   | Agent | Install its ACP mode | Log in |
   | --- | --- | --- |
   | Direct | built in: choose a server (oMLX, Ollama, OpenRouter, OpenAI…) and a model | the server's API key, if it has one (kept in your Mac's Keychain) |
   | Claude Code | `npm install -g @agentclientprotocol/claude-agent-acp` | run `claude` once and log in |
   | Codex | `npm install -g @agentclientprotocol/codex-acp` | `codex login` |
   | Gemini CLI | `npm install -g @google/gemini-cli` (ACP mode is `gemini --acp`) | run `gemini` once |
   | Another ACP agent | its own instructions | — |

   Each agent keeps its own setup, so you can switch between them from the gear button. Toolbelt
   switches only once the new agent has started; if it doesn't, you keep the one you had. **Test**
   starts an agent and connects it to Toolbelt (Direct also asks the model one small question
   with a tool). Claude Code's setup takes environment variables, to use a local model instead of
   your login; secret ones are kept in the Keychain. [docs/local-models.md](docs/local-models.md)
   covers Direct and local models: setups, server settings and what to expect; other agents
   (add as many custom ACP agents as you like): [docs/other-agents.md](docs/other-agents.md).
4. Ask. The bar grows into a chat. The agent reads screens on its own; the first time it wants to
   change what you see (say, filter OnTrack to overdue tasks), Toolbelt asks you, and its "Shown by"
   note offers Restore. When you ask it to change something in a plugin you let agents act on (mark
   a task done, say), Toolbelt asks you in its own dialog, over this window; the chat shows
   "Waiting for your approval in ToolBelt" on that step until you answer.

In the window: **↵** asks, **esc** minimizes it into the sidebar, the title bar's buttons start a
new chat, open your saved chats, fold it back into the ask bar, stop an answer and open the
settings. Chats are saved on this Mac (for 30 days since last used, unless you choose otherwise or
pin them); open one to continue it, or pick a recent one under **Continue** in the ask bar. Click its sidebar
item or press ⌘K to bring it back where it was; when it's in front, the same minimizes it. The
item spins while the agent works and shows a dot when it answers while minimized.

**Experimental: one ongoing conversation.** Turn on "One ongoing conversation" under Chats in the
settings to keep talking in one conversation instead of starting new chats. After two hours of
quiet, the agent picks up from its notes on what came before and your last messages (the
conversation shows the date there), so it stays quick however long the conversation gets. The
Direct agent writes those notes on your model server; other agents get more of your last messages.
**Notes** in the title bar shows them for you to correct or trim; the agent goes by your version.
The window shows the latest parts of the conversation, and **Load previous parts…** brings back
earlier ones; parts older than **Keep chats** are deleted.

### Talking to it

With ToolBelt 0.13.0 or newer, the gear's **Voice** page turns on talking: a microphone shows
beside the box (and ⌘⇧K starts a conversation from anywhere in ToolBelt). Speak; the box becomes a
strip that shows what it heard and what it's doing, your question lands in the chat, and the answer
is spoken as it streams, in words as you'd say them ("number 2", "9 AM", no symbols or Markdown read
out) while the chat shows it as written. Talk over it to interrupt, **Mute** to pause the microphone, tap **End** or
press Esc to stop. **Voice only** keeps the window small while you talk, so you watch your screens
change instead of the chat. Speech runs on
the Direct's model server (oMLX with Parakeet and Kokoro, or the more expressive VibeVoice; see
[docs/local-models.md](docs/local-models.md#voice)), at the **Speech speed** you set,
with any agent in use. **Only answer me** records three sentences so it answers only your voice. A
small model on this Mac tells what you mean: "shut up" stops it, "thank you" gets a "you're
welcome", "say that again" repeats the answer, "that's all" ends the conversation, and something
said to someone else isn't answered. **Call word** (experimental) records a name you'd call the
assistant by, in any language. With **Listen for it** on, saying it at the Mac, or near a phone with
ToolBelt open and its ear button on, starts a conversation without touching anything ("hey Marlowe,
what's due today?"), which goes back to sleep after a minute of quiet. That needs ToolBelt 0.56.0,
which owns the microphone, asks you once and has a Pause. Voice is off by default and loads nothing
until you start talking.

## What the agent can do

Only what Toolbelt's agent interface allows: read the screens of the plugins you let agents read,
search them, show you a screen once you approve, and in the plugins you let agents act on, run
their actions and fill their forms, asking you in Toolbelt first. It runs in an empty folder, gets no file or
terminal access from the chat, and any request to use another tool is refused (the chat says so).
For Claude Code, the session also starts without Claude Code's own tools, settings and MCP servers.

## Develop

See [AGENTS.md](AGENTS.md), [docs/architecture.md](docs/architecture.md) and
[docs/releases.md](docs/releases.md). Run `bun install --frozen-lockfile`, `bun run typecheck`,
`bun test`, `bun run package` and `bun scripts/verify-package.ts`, and try archives in Toolbelt's
plugin development mode.
