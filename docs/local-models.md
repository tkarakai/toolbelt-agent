# Local models

How to run the Assistant plugin on a model served from your own Mac, what each setup is good for,
and what to expect. This is a living document: setups and inference servers are added as they
are tried. Each section says whether it was measured or not yet tested.

## Choosing a setup

| Setup | For | Leaves your Mac? | Limits |
|---|---|---|---|
| **Direct** ([below](#model-api)), built in | The fastest answers from a model of your choice, on this Mac or hosted | Not with a local server: it only ever connects to the address you give it | About 10 s per answer on a 27B model (measured) |
| Claude Code, your Claude login | Best answers, least setup | Yes: conversations go to Anthropic | Needs a Claude subscription or API key |
| Claude Code, local server ([below](#claude-code-on-a-local-server)) | Everything local through an agent you already have | No, with the lines below (measured) | About 20 s per answer on a 27B model, against 11–13 s for a lightweight harness: Claude Code adds its own prompt, longer answers and a chat-title request |
| Codex, local server ([Other agents](other-agents.md)) | People who already use Codex | Not checked | Codex's own instructions and tools come along, so the prompt is long. Not measured |
| A custom ACP agent ([Other agents](other-agents.md)) | Any other agent or adapter | Depends on the agent | Isn't isolated: it may read your settings and offer its own tools |

Don't add `claude-agent-acp` as a custom agent for a local model. Use the built-in Claude Code
entry: only that entry starts Claude Code isolated and asks the plugin before each tool.

## What a local setup needs from the model and server

- **Tool calls.** The model must call tools reliably. Small models often answer without
  calling any tool. Qwen3.8-27B (4-bit) did well; see [Results](#results).
- **Context.** Allow at least 32k tokens. Claude Code's first request is about 4k tokens, and
  reading a busy screen can bring a conversation to 15k or more.
- **API.** Direct speaks Chat Completions, Responses and Anthropic Messages, and picks the
  best one for the server. Claude Code needs Anthropic's Messages API (`/v1/messages`). Codex
  needs OpenAI's Responses API.
- **Thinking off.** Thinking roughly doubles answer time without improving these answers (see
  [Thinking](#thinking)). Make sure the server doesn't think by default for the model you use.

## Direct

ToolBelt's own lightweight agent, built into the plugin. Open **Direct** in the agents list:

- **Server:** oMLX, llama.cpp, Ollama, LM Studio, OpenRouter, OpenAI, Anthropic, Gemini or Other.
  The preset fills in the usual address, the API to use and how to turn thinking off. Under
  the card's title it says where chats go: **Stays on this Mac**, or **Sends chats to …**.
- **API key**, when the server has one. Toolbelt keeps it in your Mac's Keychain, never in the
  plugin's settings.
- **Model:** chosen from the server's list of models, or typed.
- **Thinking:** off by default, about twice as fast on a model on this Mac.
- **Advanced:** the API (automatic by default), max answer length, context size, tool steps per
  answer, extra instructions, and extra request fields as JSON. When an answer uses its last tool
  step, the model gets one more turn without tools to say what it did and what's left, and asks
  whether to carry on; "yes" picks up from there.
- **Before you start:** what to set up on the server's side, for a model on this Mac or a hosted
  one.

- **Keep the model loaded** (a server on this Mac only): see [below](#keeping-the-model-loaded).

**Test** starts the agent, connects it to ToolBelt and asks the model one small question with a
tool. It reports how long the answer took and whether the model called the tool. If it fails, it
opens **Before you start** at the item that explains why. A model that answers without calling
tools would answer without reading ToolBelt.

It only ever connects to the address you give it, and ToolBelt's own MCP server. It doesn't name
chats with an extra request or send a long system prompt of its own, which is why it answers about
twice as fast as Claude Code on the same model.

### Long chats

A chat that outgrows the context is summarized: older messages become a short summary. Direct
does it when you're not waiting: a moment after an answer (or after a spoken answer has finished,
longer when the answer asked you something, and never while you're talking), once a chat fills
half the context. Then it sends the server one tiny request with the shortened
chat, so the next question doesn't wait for the server to read it. Screen reads the agent repeated
within one question are left out of its requests, so chats grow more slowly. If a chat outgrows
three quarters of the context within one answer, the answer waits for a summary, and the chat's
title (or the voice) says it's catching up. A ring in the title bar shows how full the context is
(amber nearing a summary, red when an answer might wait for one, circling while one is written).

A summary takes about 5–7 s with a 27B model on oMLX. **Model for summaries** (Advanced) can name
a smaller model on the same server to make it quicker; it has to be loaded, so pin it too.

The context Direct works with is **Context size** (Advanced), or else the preset's (32k for
servers on this Mac), lowered to the model's window when the server reports a smaller one
(`context_length`, `max_context_window` or `max_model_len` in `GET /v1/models`). It doesn't go
above the preset's even when the server allows more (oMLX allows 262k for Qwen3.8 27B): when the
server's cache is lost (a restart, a reload, another chat), the whole chat is read again, at about
470 tokens/s on that model, so a chat summarized at 16k takes about 35 s to read again and one at
131k about 5 minutes. Set Context size to go higher.

### Keeping the model loaded

A local server unloads a model when it runs short of memory, after it's been idle a while (Ollama's
default is 5 minutes), or when its engine stops. The next question then waits for the model to load
again: 20–40 s for a 27B model on oMLX (measured), before the answer even starts.

With **Keep the model loaded** on, while ToolBelt runs and Direct is the agent in use, the plugin
asks the model for a one-word answer every minute. That costs about 0.1 s on a loaded model, keeps
the server from treating it as idle, and makes a server that dropped it load it again. The settings
show when it last checked, and when the server had to load the model for it. ToolBelt never starts,
stops or unloads anything on the server.

You keep running the server your way, and checks adapt:

| You… | What happens |
|---|---|
| Restart or upgrade the server | One missed check is only shown in the settings. When it's back, the next check loads the model again |
| Stop, quit or uninstall it | From the second failed check, a notice says the server can't be reached, the plugin's sidebar item shows **!** and the ask bar says the model isn't loaded. Checks wait longer each time (1, 2, 4, 8, then every 15 minutes); a notice says when the model is back. **Try now** checks at once |
| Rename or delete the model, or change the key | The same, with the server's reason (unknown model, refused key) |
| Unload the model yourself | The next check (within a minute) loads it again: that's what the switch is for. Turn the switch off first when you want the memory back |
| Load other models that push it out | If every check has to load it again, a notice says something keeps unloading it, and checks slow down the same way instead of fighting the other model each minute. Pinning the model on the server (oMLX) prevents this |
| Keep the server busy with other requests | A check waits its turn (up to 3 minutes). Slow checks count like reloads, so a busy server is checked less often |

The model's memory stays in use while it's on, and the GPU doesn't idle between checks. Turn it off
when you need the memory. The server's own setting is the first line of defense (see the servers
below); this switch also covers a model engine that stopped.

It works with any local server, through the same request a chat makes. Measured on 2026-11-27,
pinging with the model unloaded, then loaded, then after unloading it by hand:

| Server | Loads a dropped model? | Measured |
|---|---|---|
| **oMLX** | Yes | 0.1 s loaded; 20–40 s to load a 27B model |
| **llama.cpp**, `llama serve` with a models preset (router mode) | Yes, and its `--sleep-idle-seconds` timer sees the use | 6 ms loaded; 3.3 s to load a 0.6B model; reloaded after an unload |
| **LM Studio**, just-in-time loading on | Yes, and its idle TTL (1 h by default) sees the use | 40 ms loaded; 14 s to load a 1.7B model the first time, 3 s after an unload |
| **Ollama** | Yes, and its `OLLAMA_KEEP_ALIVE` timer (5 minutes by default) sees the use | 22 ms loaded; 2.8 s to load a 4B model, 1.6 s after an unload |
| **llama.cpp**, `llama-server -m <model>` (one model) | No: it serves the model it was started with, so a check only tells you it's down | Not measured |

With just-in-time loading off, LM Studio can't load the model on request: load it yourself, or
turn that on.

### When the server answers with another model

LM Studio answers a request for a model it doesn't have (a typo, a deleted model) with whichever
model is loaded, and says so only in the answer's `model` field. With nothing loaded it refuses
instead. Oddly named answers are checked for every server on this Mac (oMLX, llama.cpp and Ollama
answer with the model asked for):

- **The settings** say when the model you typed isn't in the server's list.
- **Test** fails when another model answered, and "Before you start" opens at what to do.
- **A chat** stops the answer as soon as another model starts it, before any of its tool calls
  run or its text shows, and says which model answered instead.
- **Keeping the model loaded** counts it as a failure.

A variant of the chosen name counts as the chosen model (`lfm3-1.7b-mlx@8bit` for
`lfm3-1.7b-mlx`, `qwen3:latest` for `qwen3`). Hosted servers aren't checked: they answer with
longer, dated names (`gpt-5` as `gpt-5-2026-…`). Measured with LM Studio: Test and a chat with a
mistyped name both stopped with the explanation; the right name worked.

Each new chat starts with the same instructions and tools, so the server's prompt cache serves them
to it: on oMLX a new chat's first request takes about a second to start instead of 4–5 s.

After those comes the map of the plugin you're working in (ToolBelt 0.33.0's `read_map`: what its
screens offer, about 2,500 tokens for OnTrack), so the model changes things without a call to
find out how. A chat starts with the plugin you have open under the Assistant (ToolBelt 0.34.0
says which), and takes up another's map when you ask something with another plugin open. With no
plugin open (Settings, History) it starts with the plugin the Direct agent last worked in, or the
only one it may change things in. Maps stay when a long chat is summarized, and take at most a quarter of the
context.

## Claude Code on a local server

Open **Claude Code** in the agents list and fill in its **Environment**:

```
ANTHROPIC_BASE_URL=http://127.0.0.1:8000
ANTHROPIC_AUTH_TOKEN=<the server's API key, or any text if it has none>
ANTHROPIC_MODEL=<the model, as the server names it>
ANTHROPIC_DEFAULT_HAIKU_MODEL=<the same model, or a smaller one on the same server>
MAX_THINKING_TOKENS=0
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
CLAUDE_CONFIG_DIR=/Users/<you>/.claude-toolbelt-local
HTTPS_PROXY=http://127.0.0.1:9
HTTP_PROXY=http://127.0.0.1:9
NO_PROXY=127.0.0.1,localhost
```

Values aren't run through a shell, so write full paths: `~` and `$HOME` aren't expanded. A
variable whose name looks like a secret (`ANTHROPIC_AUTH_TOKEN`, anything with KEY, TOKEN,
SECRET, PASSWORD or AUTH) is locked: Toolbelt keeps its value in your Mac's Keychain, and the rest
stay in the plugin's settings. Tokens saved as plain text by an older version are moved into the
Keychain the first time the plugin starts. Remove the variables to go back to your Claude login.

What each group of lines does:

- **`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_MODEL`** send Claude Code's
  requests to your server.
- **`ANTHROPIC_DEFAULT_HAIKU_MODEL`** covers Claude Code's background requests, such as naming
  each new chat. Without it they'd ask the server for a Claude model it doesn't have.
- **`MAX_THINKING_TOKENS=0`** stops Claude Code from asking for thinking. When thinking isn't
  requested, the server's own setting for the model decides. See [Thinking](#thinking).
- **`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`** turns off telemetry, error reports and update
  checks.
- **`CLAUDE_CONFIG_DIR`** gives this Claude Code a folder of its own instead of `~/.claude`:
  - your Claude login isn't in it;
  - your settings don't apply;
  - its chats don't appear in your everyday Claude Code history.
- **The proxy lines** make leaving the Mac fail. Every connection that isn't to `127.0.0.1` or
  `localhost` goes to a port where nothing listens, so it's refused. If the server address is
  ever wrong or missing, Claude Code reports an error instead of reaching Anthropic. If your
  server isn't on this Mac, add its host to `NO_PROXY`.

### What was checked

Claude Code 2.1.331 through `claude-agent-acp` 0.112.0, with oMLX, running the evaluation cases the
way the plugin starts it:

- **The lines above.** Nothing tried to leave the Mac. A logging proxy received no requests, and
  sampling the process tree's connections found none to other hosts.
- **The server address removed on purpose.** All 14 attempts went to the proxy as
  `CONNECT api.anthropic.com:443` and were refused, and there were no direct connections.

### Does it change your everyday Claude Code?

No. The plugin starts Claude Code without your settings files, `CLAUDE.md`, hooks, plugins or MCP
servers, and without its built-in tools. Its only tools are ToolBelt's. It doesn't write your
settings. On your login, without a separate `CLAUDE_CONFIG_DIR`, it does two things in
`~/.claude`:

- it saves its chats as Claude Code sessions for the plugin's empty workspace folder;
- it updates Claude Code's usual bookkeeping in `~/.claude.json`.

Claude Code's adapter does read your default permission mode. The plugin then switches each
session to asking first, so that mode doesn't apply.

## Thinking

Measured with Qwen3.8-27B (4-bit) on oMLX, through Claude Code:

| | Typical / slow answer | Output tokens per answer |
|---|---|---|
| Thinking on (oMLX's setting for this model) | 38 s / 96 s | ~1,600 |
| Thinking off | 20 s / 44 s | ~520 |

Both passed nearly all cases, so thinking made answers slower without making them better.
`MAX_THINKING_TOKENS=0` alone doesn't turn it off on oMLX: Claude Code then leaves thinking out of
its requests, and oMLX applies the model's own setting.

## Side requests and parallel requests

Claude Code names every new chat with a separate request (on oMLX about 900 tokens in, 100–175
out, 4–17 s). There's no setting to turn it off. It runs at the same time as the first answer, so
it doesn't wait in a queue, but it shares the GPU and slows that answer.

- **oMLX** already serves requests in parallel (`scheduler.max_concurrent_requests`, 8 here).
  Raising it doesn't help: there are only two requests at once.
- **A smaller title model.** Pointing `ANTHROPIC_DEFAULT_HAIKU_MODEL` at a small model on the same
  server should make the title request lighter. It needs memory for a second model. Not measured.

## Inference servers

### oMLX (measured)

oMLX serves Anthropic's Messages API at `http://127.0.0.1:8000` (use the API key from its
settings).

1. **Thinking.** Thinking is set per model (`enable_thinking` in the model's settings). To keep
   your other uses of the model unchanged, add a profile for the model with thinking off, expose
   it as a model, and use its API name as `ANTHROPIC_MODEL` and `ANTHROPIC_DEFAULT_HAIKU_MODEL`.
   Check that the name appears in `GET /v1/models`.
2. **Context.** Keep the model's context window at 32k tokens or more (`max_context_window`).
3. **Parallel requests.** `scheduler.max_concurrent_requests` should be at least 2. The default
   setup here had 8.
4. **Prompt cache.** Leave the cache on. Each request repeats the earlier conversation, and most
   of it was served from the cache.
5. **Pin the model** you chat with (the pin in its model settings, or `is_pinned`) so oMLX doesn't
   unload it to make room for another model. Pinning doesn't cover an engine that stopped: on
   2026-11-27 oMLX kept listing the model as loaded after its engine exited and only reloaded it on
   the next request. Direct's **Keep the model loaded** makes that request every minute.

### Voice

Talking to the agent (gear → Voice) uses Direct's model server's address and key for speech, with
any agent in use:

- **Speech-to-text:** Parakeet TDT 0.6B v3 (`parakeet-tdt-0.6b-v3` in oMLX). On the voice lab's
  recordings it got 9.3% of words wrong in 34 ms, against Apple's speech recognizer's 15.8% in
  124 ms. Whisper models work too, slower.
- **Text-to-speech:** Kokoro 82M (`Kokoro-82M-bf16`), voice `af_heart` by default. oMLX streams
  it: the first sound of a sentence is ready in about 75 ms.
- **Text-to-speech, more expressive:** Microsoft's VibeVoice-Realtime-0.5B
  (`mlx-community/VibeVoice-Realtime-0.5B-fp16`, MIT; its model card says research use only)
  speaks with more feeling, read from the text itself; it takes no instructions on how to speak.
  Its checkpoint asks for 20 diffusion steps, which runs slower than real time while another model
  generates on the GPU. With 5 steps, the number Microsoft's own demo uses, the first sound is ready
  in about 45 ms at 3.8× real time, with no more transcription errors. oMLX takes the steps only
  from the model's `config.json`: copy the model folder under a new name (APFS clones cost no
  space), set `diffusion_head_config.ddpm_num_inference_steps` to 5, and let oMLX refresh its
  models. Its voices are `en-Emma_woman`, `en-Carter_man` and others; the Voice page shows them by
  name, English first, and uses Emma when none is chosen.
- **Speech speed** (0.8× to 1.5×) works with any text-to-speech model: Kokoro gets it as `speed`
  and speaks faster or slower itself; other models (VibeVoice ignores `speed`) are sped up or
  slowed down by the plugin as the audio streams, keeping the pitch (`src/voice/stretch.ts`).
- **The model:** a reply's first words come about 1.2 s after you stop talking with a 27B model
  that's loaded and has the conversation in its prompt cache (measured 2026-11-29 through the
  Direct agent); the first question after the model loads waits for loading (10 s here). Turn
  on **Keep the model loaded**, and pin the speech models too.

The Voice page lists the server's speech models (`/v1/models/status` on oMLX); **List the
server's models again** picks up ones added since. With nothing chosen it picks Parakeet and Kokoro
when the server has them, and an English voice.

### llama.cpp (not yet tested)

`llama-server` has an Anthropic Messages endpoint in recent versions. To fill in once measured:

- turning thinking off (the chat template's `enable_thinking`, or the reasoning options);
- the context size (`-c`);
- parallel slots (`-np`), so the title request doesn't wait;
- the exact Environment lines.

### Ollama (not yet tested)

Recent Ollama versions serve an Anthropic-compatible API. To fill in once measured:

- turning thinking off;
- the context size: Ollama's default is far below 32k, so raise it;
- parallel requests (`OLLAMA_NUM_PARALLEL`);
- the exact Environment lines.

## Results

Qwen3.8-27B (4-bit) on oMLX, on one Apple Silicon Mac, with the same ToolBelt workspace and
questions. Measured with the evaluation harness in the ToolBelt repository
(`evals/agent-models`).

| Setup | Passed | Typical / slow answer | Output tokens per answer | First prompt |
|---|---|---|---|---|
| **Direct** | 22/23 (96%) | 10.2 s / 25 s | ~240 | 2.5k tokens |
| Evaluation harness (pi-durable) | 65/69 (94%) | 11–13 s / 32 s | ~270 | 2.4k tokens |
| Claude Code, thinking on (run stopped early) | 29/30 | 38 s / 96 s | ~1,600 | 4.2k tokens |
| Claude Code, thinking off | 21/23 (91%) | 20 s / 44 s | ~520 | 4.2k tokens |

- **The 10-turn planning conversation** passed 10/10 through Claude Code with thinking off, in
  84 s in total.
- **The misses** were the same kinds in both setups:
  - an archived task treated as current;
  - a work task listed among personal ones.
- **The remaining gap** with the harness comes from three things:
  - Claude Code's longer prompt;
  - its longer answers;
  - the chat-title request.
