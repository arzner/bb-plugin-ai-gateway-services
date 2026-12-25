## What you get

Route BB's background helper tasks through your AI gateway instead of a
host-local Codex login.

- **Thread titles and commit messages** through `POST /v1/responses` (or
  `POST /v1/chat/completions`) with fast, zero-reasoning models and automatic
  failover to the next model inside BB's 8-second budget.
- **Voice input** through `POST /v1/audio/transcriptions`, including
  OmniRoute's `codex/transcribe`. Long voice notes are split at pauses inside
  the plugin (no `ffmpeg`) and transcribed in parallel within BB's 70-second
  budget.
- **One service for all tasks.** Pick **AI Gateway** in Settings → AI services
  or run `bb settings ai-services set voice ai-gateway` (likewise for
  `thread-title` and `commit-message`).

## How it works

The plugin registers an `AI Gateway` service through BB's AI services API and
talks to any OpenAI-compatible gateway — OmniRoute, LiteLLM, OpenRouter,
New-API / One-API or Bifrost — with a least-privilege virtual API key. It
never needs gateway admin or master credentials and never reads
`~/.codex/auth.json`.

## Requirements

- An OpenAI-compatible AI gateway reachable from the BB server.
- A virtual API key, set as the secret `apiKey` setting, as
  `AI_GATEWAY_API_KEY` in the BB server environment, or in an owner-only
  (`0600`) `~/.config/bb/omniroute-runtime.env` (Linux and macOS only).
- Linux or macOS. Native Windows is covered by CI, but not yet verified in a
  real bb ([#25](https://github.com/arzner/bb-plugin-ai-gateway-services/issues/25)).
  There, set the URL and key in the plugin settings or the BB server
  environment; local files are ignored.

Check the setup with `bb ai-gateway-services status` and
`bb ai-gateway-services test --task all`.

## Links

- Source and setup guide: https://github.com/arzner/bb-plugin-ai-gateway-services
- Report an issue: https://github.com/arzner/bb-plugin-ai-gateway-services/issues
