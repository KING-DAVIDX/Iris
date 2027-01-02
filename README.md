<p align="center">
  <img src="assets/logo.webp" alt="Iris logo" width="320" />
</p>

<p align="center"><em>Your WhatsApp, intelligently yours.</em></p>

# Iris

**A lean AI agent — WhatsApp-native, now also Telegram + Discord.** OpenClaw/Hermes-class agent — sessions,
memory, tools, skills, multiple AI providers — without the heavy gateway.
Single Bun process, one SQLite file, WhatsApp powers exposed to the agent as
tools instead of bot commands.

> Iris, messenger of the gods. You talk naturally — text or voice note —
> Iris reasons, calls tools, executes, and reports back.

![status](https://img.shields.io/badge/status-v0.1%20early-orange)
![runtime](https://img.shields.io/badge/runtime-Bun-black)
![license](https://img.shields.io/badge/license-MIT-green)

## Why Iris

Agent frameworks got heavy: gateways, dashboards, gigabytes of RAM to answer
a chat message. Iris goes the other way:

- **Everywhere, lightweight** — WhatsApp (zapo) + raw zero-dependency
  Telegram and Discord adapters (lazy-loaded only when tokens are set),
  one core, identity linking (`/link`), native confirm buttons and
  Discord slash commands. Same agent, ~7x lighter than heavy gateways
- **Browser, vault, MCP, memory search** — launch-on-demand Chromium
  browser tool (screenshot/text/click, RAM-guarded), AES-256-GCM secure
  key vault, MCP client (stdio + HTTP), SQLite FTS5 memory/session
  search (`/search`), and self-improving skills (agent writes lessons
  into `workspace/skills/`)
- **WhatsApp-first** — built on [zapo-js](https://zapo.to), a lightweight
  TypeScript WhatsApp protocol library (zero mandatory dependencies,
  optional Rust crypto accelerator), not a browser automation hack
- **Bun + TypeScript** — fast startup, native TS, `bun:sqlite` built in
- **One process, one SQLite file** — sessions, memory, audit, schedules
- **Agent, not bot** — no `/channel-pic` feature commands; the AI uses
  tools (WhatsApp, memory, exec, skills) and decides for itself
- **Works out of the box, no API key** — default provider is
  [freellm](https://api.apisfreellm.com/v1) (`free-ai`, per-IP limits, no
  signup); bring your own provider anytime
- **Any AI provider** — OpenAI-compatible endpoints (OpenRouter, Ollama,
  local models…), Anthropic, Gemini, with fallback chain. Add several at
  once via `IRIS_PROVIDERS_JSON` and switch with `/model <id>`
- **Polite in groups** — in group chats Iris only responds to normal
  prompts when @-mentioned, called by name ("Iris"), or replied to; owner
  messages meant for other people are ignored. Owner `/commands` are the
  exception and work in groups without a mention. DMs always work
- **Yours** — persona files (`SOUL.md`, `USER.md`, `AGENTS.md`, `MEMORY.md`)
  you edit; owner identity is config, nothing hardcoded

**Performance target:** <150 MB idle RAM, <2 s cold start.
*(Target, not yet benchmarked — measured numbers will replace this line
when the bench suite lands. Reproduce it yourself: `bun run bench`.)*

## Quickstart

Requires [Bun](https://bun.sh) ≥ 1.2.

```bash
git clone https://github.com/KING-DAVIDX/Iris
cd Iris
bun install
cp .env.example .env   # fill in owner only — AI works keyless by default
bun start
```

### Pairing — QR code

On first start Iris prints a QR code in the terminal (and saves `qr.png`).
On your phone: **WhatsApp → Settings → Linked devices → Link a device**,
scan it. Session persists in SQLite; you won't scan again on restart.

### Pairing — phone number code

Prefer a code? Set your number in `.env` before starting:

```bash
IRIS_PAIRING_NUMBER=2348012345678   # country code, digits only
```

Iris prints an 8-character pairing code. On your phone:
**WhatsApp → Linked devices → Link with phone number instead**, enter it.

> Use a spare number if you can — see the disclaimer below.

## Configuration

Minimum `.env`:

```bash
OWNER_NUMBER=2348012345678        # your WhatsApp number, digits only
OWNER_NAME=Your Name
# That's it — default AI is freellm (free-ai), no API key needed.
# Optional, your own provider (takes priority; freellm stays as fallback
# via /model freellm:free-ai):
# AI_PROVIDER=openai              # freellm | openai | anthropic | gemini
# AI_BASE_URL=https://openrouter.ai/api/v1
# AI_API_KEY=sk-...
# AI_MODEL=your-model-id
# Several providers at once (each switchable via /model <id>):
# IRIS_PROVIDERS_JSON=[{"id":"subq","baseUrl":"https://…/v1","apiKey":"…","model":"…"}]
# AI_ACTIVE_MODEL=subq:your-model-id
```

> Keyless note: freellm access is per-IP with daily limits and can be
> unavailable from some IPs. Pollinations Classic
> (`https://text.pollinations.ai/openai`, model `openai-fast`) is another
> keyless per-IP fallback — point `AI_BASE_URL`/`AI_MODEL` at it, or add
> your own provider key for reliability.
>
> ⚠️ The keyless `free-ai` model is small: fine for chatting, **unreliable
> at tool calling**. For real agent work (WhatsApp tools, skills, exec)
> configure a tool-capable provider via `AI_*` or `IRIS_PROVIDERS_JSON` —
> a configured provider automatically becomes the active default. For
> privacy, once a real provider is configured your conversation is **not**
> silently sent to the keyless freellm service as a fallback unless you
> opt in with `IRIS_FREELLM_FALLBACK=on`. `/model` switches per chat, so
> one chat can run a different model from the default.

WhatsApp delivers messages under a privacy **LID** as well as your phone
number — Iris allowlists both. If Iris ignores you, check the logs for your
LID and set `OWNER_LID=...@lid`. Optional: `DELEGATE_TOKEN` lets a trusted
second agent talk to Iris by including `token:<value>` in a message.
Delegates are **not** near-owners: they can chat and use web/skill tools
only. Schedule, memory, model switching, WhatsApp tools, voice and
sub-agents are owner-only, and a scheduled job always fires as whoever
created it — never with borrowed owner powers.

Persona: copy the templates and make them yours —

```bash
cp workspace/SOUL.example.md workspace/SOUL.md
cp workspace/USER.example.md workspace/USER.md
cp workspace/AGENTS.example.md workspace/AGENTS.md
cp workspace/MEMORY.example.md workspace/MEMORY.md
```

## Commands

Basic agent commands only — everything else is natural language.

| Command | What it does |
|---|---|
| `/new` | Start a fresh session (this chat only) |
| `/clearall` | Owner only — clear **all** chat sessions (asks to confirm; long-term memory and schedules are kept) |
| `/model [name]` | List / switch AI model (per chat — DM and each group separate) |
| `/status` | Agent status, uptime |
| `/skills` | List installed skills |
| `/schedule` | Cron jobs: list, `add <cron> \| <prompt>`, `delete <id>` |
| `/memory` | Show long-term memory |
| `/stop` | Owner only — shut down Iris (asks to confirm) |
| `/help` | Command help |
| `/welcome` | Welcome guide (also sent once to your own chat on first connect) |
| `/logout` | Owner only — wipe session (asks to confirm) |
| `/yolo` | Owner only — explains + confirms, then no permission asks for exec/fs/WhatsApp destructive actions (persisted, default off); `/yolo off` disables. `/stop`, `/logout`, enabling YOLO always ask |

## Tools & skills

The agent acts through permission-gated, audit-logged tools:

- **memory** — save / recall / forget long-term facts (SQLite)
- **whatsapp_message** — send, reply, react, poll, revoke, pin/unpin
- **whatsapp_channel** — info, list, post text/poll, update
  name/description/picture, create, follow/unfollow, mute, delete
- **whatsapp_status** — post text status, revoke, privacy, mute contacts
- **whatsapp_group** — info, list, create, subject/description,
  add/remove/promote/demote, leave, invite link, settings
- **whatsapp_profile** — picture, About, display name, text status
- **whatsapp_media** — send image/video/audio/document/sticker,
  download inbound media; local files locked to workspace/data dirs,
  remote URLs SSRF-guarded with timeout + 25MB cap, sensitive files and
  sends outside the current chat ask the owner first

Posting, member changes and other externally visible actions ask the
owner to confirm in chat first.

- **exec** — shell commands, owner-only, cwd locked to the workspace,
  secrets stripped from the child environment, timeout + output cap, audit
  logged; destructive, secret-touching (`.env`, db, auth, keys) or
  non-allowlisted commands (`IRIS_EXEC_APPROVED`) ask the owner first
- **fs** — read/write/edit/list/delete inside the workspace (plus
  `IRIS_FS_ALLOWED_DIRS`); traversal/symlink escapes denied,
  overwrite/delete confirm first
- **web** — fetch a public URL as text or search (keyless DuckDuckGo);
  private/local addresses blocked (SSRF guard, redirects re-checked)

- **skill** — list/load `SKILL.md` skills on demand
- **schedule** — recurring cron jobs (SQLite-persisted, fire as agent turns)
- **voice** — speak a WhatsApp voice note via `TTS_CMD`, only when the user asks for one
- **subagent** — spawn 1–5 parallel sub-agents for independent tasks

**Skills** live in `skills/<name>/SKILL.md` and `workspace/skills/`
(frontmatter: name, description, permissions — denied by default, granted
in `iris.config.ts`). Samples included: `sysinfo`, `channel`. `/skills`
lists them; the agent loads one on demand, keeping context lean.

**Voice:** voice notes are transcribed when `WHISPER_CMD` is set (audio
path as last arg, transcript on stdout — see `scripts/whisper-faster.py`
for faster-whisper); without it Iris says so gracefully. Iris replies in **text by default** — a voice note is sent only when the
user asks for one (the `voice` tool). Owners can opt into automatic voice
replies via `TTS_CMD` (text on stdin, audio path as last arg) and
`IRIS_VOICE_REPLY=voice|always`; the default is `off`.

**Vision + media (Hermes-style):** images and stickers are downloaded and
resized. Default `AI_VISION_MODE=aux`: an auxiliary vision model
(auto-detected, or pin `AI_VISION_MODEL=<id>:<model>`) describes it once;
the description + file are cached (`data/media/`, SQLite, 30 days) and
injected as text into the main model, so text-only mains work and
follow-ups remember it. Quoting/replying to an earlier image or sticker
recovers the cached description (or re-describes the cached/recent file).
`AI_VISION_MODE=direct` sends image bytes straight to a vision-capable
main model; `auto` = direct when the active model can see, else aux.
Vision tries every configured provider/model in turn (vision-capable first, dead/unsupported circuit-broken) until one describes it; if none can, Iris replies with one short error. Captions included, stickers get a natural reaction; with no vision
provider Iris says so honestly. Videos are seen via their thumbnail
frame, text/PDF documents are extracted, and location/contact cards arrive
as text. Voice notes use the whisper hook below.

**Scheduler + heartbeat:** cron jobs via `/schedule` or the `schedule`
tool (5-field cron or `@daily`/`@hourly`/`@weekly`, local time).
Heartbeat reads `workspace/HEARTBEAT.md` every `IRIS_HEARTBEAT_MS` and
stays silent unless something needs action (`HEARTBEAT_OK` = silent).
Health: `GET http://127.0.0.1:8088/` JSON.

**Run anywhere:** `./install.sh`, or `docker compose up -d` (see
Dockerfile). CI runs typecheck + tests on every push.

## Architecture

```
src/transport/   WhatsAppPort interface + zapo adapter (swappable)
src/agent/       loop, sessions + compaction, persona, commands
src/providers/   OpenAI-compatible, Anthropic, Gemini, fallback chain
src/tools/       one file per tool, zod schemas, permission gate
src/security/    allowlist (phone + LID + delegate token), audit log
src/ops/         outgoing pacing (human-like, ban-risk aware)
workspace/       your persona files + skills
```

Security defaults: allowlist only (everyone else ignored and logged),
destructive actions ask for confirmation in chat, every tool call is
audit-logged, secrets live in `.env` only, outgoing messages are paced.

## Development

```bash
bun run dev        # watch mode
bun test           # tests
bun run typecheck  # tsc --noEmit
```

## Disclaimer

Iris uses an **unofficial** WhatsApp protocol implementation. It is not
affiliated with or endorsed by WhatsApp or Meta. Automating a WhatsApp
account can violate WhatsApp's Terms of Service and may get the number
restricted or banned. Use a spare number, pace your messages, and use at
your own risk.

## Author

Built by **King David** (Nexus Tech) — a developer in Nigeria who wanted an
agent that lives where people already are (WhatsApp), runs on a tiny box,
and doesn't need a gateway the size of a small country to answer a message.
Iris is that agent: clean, lean, and open for anyone to run, fork, and
improve.

*Your WhatsApp, intelligently yours.*

## License

MIT © King David
