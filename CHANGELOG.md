# Changelog

## Unreleased
- **Talk to the agent.** With ToolBelt 0.11.0 or newer, turn on Voice in the agent settings (gear → Voice) and a microphone shows beside the box: tap it, or press ⌘⇧K, and ask out loud. Your question lands in the same chat as typed ones, and the answer is spoken as it's written. It waits through pauses mid-sentence (up to 4.5 s, or 3 or 6), answers finished sentences at once, lets "mm-hmm" and other sounds pass without an answer, and stops when you talk over it; the chat shows where you cut in. It ends by itself after 30 s of quiet (or 15, or never), and works on your phone through ToolBelt's remote access. Speech runs on your Model API server: in oMLX, add Parakeet (listening) and Kokoro (speaking). Off by default; macOS dictation works as before.
- **Only answer me.** Record three sentences and the agent answers only your voice, not other people, the TV or its own echo; anyone can still say "stop", and **That was me** answers a turn it got wrong. The voiceprint is 512 numbers on this Mac, no audio; **Forget** deletes it.
- The plugin is now for Apple silicon Macs (it ships the voice models and onnxruntime, about 48 MB), and loads them only when you start talking.
- Model API no longer pauses for half a minute in longer chats on a local model: it summarized the conversation in the background after nearly every step (an extra request on the same model, which also emptied the server's prompt cache). It now starts only once a chat fills three quarters of the context.
- Entering or changing the Model API key now takes effect for the next question; before, a session opened ahead of time kept the old key until a new chat.

## 0.5.0 — 2026-11-28
- Requires ToolBelt 0.10.0 or newer (plugin protocol 3, public SDK 0.7.0).
- **Agents can act, asking you first.** In plugins you let agents act on (Settings → Agents), the agent can now run actions and fill forms through ToolBelt's new `run_action` and `fill_form` tools, which the plugin allows like ToolBelt's other tools. ToolBelt asks you in its own dialog, drawn over the floating window, before anything changes. The agent is told so: it makes changes only when you asked for them or agreed, says what it's about to do, and doesn't retry what you refused. Elsewhere it stays read-only and says what you can do instead.
- **"Waiting for your approval in ToolBelt."** While ToolBelt waits for your answer to an agent's request, the step in the chat says so, and so does the window's title. With Model API it shows as soon as ToolBelt asks; with other agents, once an action or form step has waited about a second.
- The window declares what each of its buttons does, for ToolBelt's change journal. Agents still can't read or use the Agent window itself.

## 0.4.2 — 2026-11-28
- **Keep the model loaded.** Model API with a server on this Mac has a new switch, "Keep the model loaded". While ToolBelt runs, it asks the model for a one-word answer every minute. If the server dropped the model, that loads it again, so a chat's first answer doesn't wait 20–40 s for loading. The settings show when it last checked. If it can't keep the model loaded for two checks in a row (one is a server restarting), a notice says why, the plugin's sidebar item shows "!", and the ask bar says so. It keeps trying, waiting longer each time (1, 2, 4, 8, then every 15 minutes), and says when the model is back; **Try now** checks at once. If something else keeps unloading the model (another model, low memory), it says so and checks less often instead of reloading it every minute. Works with oMLX, llama.cpp and LM Studio (measured), and other servers that load a model on request; a server that answers with a different model than the one chosen (LM Studio does, for a model it doesn't have) counts as a failure.
- **Model API notices when another model answers.** LM Studio answers a model it doesn't have (a typo, a deleted model) with whichever model is loaded, silently. Now, for a server on this Mac, the settings point out a model name the server doesn't list, Test fails with what to do, and a chat stops such an answer before it runs any tools and says which model answered instead.
- Model API's new chats answer sooner: the model's server can reuse its cached copy of ToolBelt's instructions and tools for every new chat (the chat's start time is no longer in them; each message already says when it was sent). On a 27B model on oMLX, about 4–5 s less before a new chat's first answer.
- Model API opens the next chat's session before you ask, so the first question doesn't wait for the agent to start. Sessions that were never asked anything (including the ones Test opened) are removed from the plugin's data.

## 0.4.1 — 2026-11-27
- Every question tells the agent when it was sent, and a chat continued in a new session recaps when each message was written, so an agent picking up a chat days later knows what "today" means.
- Model API lists the server's models afresh each time you open its settings, and **Refresh models** lists them again, so a model you added or deleted shows up (or goes).
- The settings say what they are: "Agent settings", and "Model API settings" (or the agent's name) on an agent's page. The gear's tooltip says Settings.

## 0.4.0 — 2026-11-27
- Requires Toolbelt 0.8.0 (SDK 0.6.0), for secrets kept in your Mac's Keychain and collapsible cards.
- **Model API: ToolBelt's own agent, for a model of your choice.** The first entry in the agents list talks to any model server: on this Mac (oMLX, llama.cpp, Ollama, LM Studio) or hosted (OpenRouter, OpenAI, Anthropic, Gemini). Choose the server and a model from its list, and thinking; its API key is kept in your Mac's Keychain. It says where chats go ("Stays on this Mac" or "Sends chats to …") and only ever connects to that address. On a 27B model on oMLX it answers in about 10 s, twice as fast as Claude Code on the same model.
- **Test checks the model, too.** For Model API, Test asks the model one small question with a tool and says how long it took and whether the model called the tool. If something's wrong, "Before you start" opens at what to check on the server.
- **Secrets in the Keychain.** Claude Code's and custom agents' environment is now a list of variables. Ones whose names look secret (`ANTHROPIC_AUTH_TOKEN`, …) are locked: Toolbelt keeps their values in your Mac's Keychain, not in the plugin's settings. Tokens saved as plain text before are moved into the Keychain once, and the chat says so.

## 0.3.0 — 2026-11-27
- Claude Code no longer runs in your own Claude Code permission mode. If yours was Auto, a Claude Code using another endpoint (such as a local model) had every Toolbelt tool refused; now it asks the plugin, which allows Toolbelt's tools and nothing else, whatever your mode.
- **Claude Code with another model.** Claude Code's setup has an Environment field (`NAME=value` lines), so it can use a local model server such as oMLX, or another Anthropic-compatible endpoint, instead of your Claude login. It still starts without its own tools, settings and MCP servers, which keeps the prompt short for a local model. [Local models](docs/local-models.md) has the lines for a setup that stays on your Mac, server settings and measured results.

## 0.2.0 — 2026-11-27
- Requires Toolbelt 0.7.1 (SDK 0.5.1): its floating windows scroll long settings and lists, and its ask bar shows the Continue and Try asking headings.
- **Chats are saved, and you can pick them up again.** The clock button opens your chats, grouped by when you last used them, with search, Rename, Pin and Delete. Opening one continues it: Claude Code reopens its own session, so it remembers everything. An agent that can't do that (or a different agent than the chat was with) starts a new session that's given a summary of the conversation, and the chat says so.
- **Continue from the ask bar.** ⌘K shows your three most recent chats under Continue, above the questions to try. Turn them off in the agents settings (say, while you share your screen).
- Chats are kept for 30 days since you last used them by default. Choose 90 days, until you delete them, or not at all. Pinned chats stay until you delete them, and Delete all clears everything. Chats stay on this Mac, in the plugin's data folder.
- **Agents keep their own setup.** The settings list Claude Code, Codex, Gemini CLI and your own ACP agents (add as many as you like), each with whether it's installed and when it last worked, so switching back to one is a click. ToolBelt switches only once the new agent has started: if it doesn't start, you keep talking to the one you had.
- Editing a custom agent changes a draft until you save it. Saving the agent in use starts it with the changes first, and keeps the saved setup if that fails. Unsaved changes stay until you save or discard them, and custom agents can be deleted.
- Testing an agent starts a separate copy of it, so a chat in progress isn't interrupted.

## 0.1.0 — 2026-11-26
- First version: ask an AI agent about your tools from a floating ask bar (⌘K) that grows into a chat over whatever Toolbelt screen you're on, and minimizes into its item at the bottom of the sidebar. The agent reads your screens through Toolbelt's MCP server and, once you allow it, shows you what it found.
- Works with Claude Code, Codex and Gemini CLI through their ACP modes, or any other ACP agent, with your own installation and login. The settings live in the window: choose the agent, see whether it's installed (and how to install it), and test the connection.
- The agent gets only Toolbelt: it runs in an empty folder without file or terminal access from the chat, and any other tool it asks for is refused. Claude Code also starts without its own tools, settings and MCP servers.
- Requires Toolbelt 0.7.0 (SDK 0.5.0).
