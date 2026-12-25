---
name: ai-gateway-services
description: "Configure and troubleshoot the AI Gateway Services BB plugin (ai-gateway-services): the ai-gateway AI service for thread titles, commit messages and voice input, its settings, credential sources, and the bb ai-gateway-services status/test commands."
---

# AI Gateway Services (`ai-gateway-services`)

The plugin registers one AI service, `ai-gateway` ("AI Gateway"), for BB's
helper tasks. It sends requests to an OpenAI-compatible AI gateway with a
least-privilege virtual API key.

- `thread-title` and `commit-message` use `complete`: `POST {baseUrl}/responses`
  (JSON or SSE) or `POST {baseUrl}/chat/completions`, trying `textModels` in
  order within BB's 8-second budget.
- `voice` uses `transcribe`: `POST {baseUrl}/audio/transcriptions` with
  `voiceModel`, within BB's 70-second budget. Short recordings go whole; long
  ones (or any that the gateway rejects with `413`) are decoded inside the
  plugin, split at pauses into WAV chunks of at most 110 s, sent with at most
  `maxConcurrency` requests in flight, and joined in order.

## Select the service

```sh
bb settings ai-services set thread-title ai-gateway
bb settings ai-services set commit-message ai-gateway
bb settings ai-services set voice ai-gateway
```

## Settings (`bb plugin config ai-gateway-services`)

- `baseUrl`: OpenAI-compatible API root, e.g. `https://gateway.example.com/v1`.
  A bare origin gets `/v1` appended.
- `apiKey` (secret): virtual API key. Set it in Settings → Installed plugins →
  AI Gateway Services rather than on the command line.
- `voiceModel` (default `codex/transcribe`). `codex/*` and `cx/*` transcribe
  models get only `file`, `model` and `response_format=json` (OmniRoute
  rejects anything else); other models also get BB's vocabulary hint as
  `prompt`, dropped automatically if the gateway rejects it (remembered only
  when the gateway has no `prompt` field at all).
- `textModels` (default `codex/gpt-6-luna, codex/gpt-5.6-luna`):
  comma-separated, tried in order.
- `textWireApi`: `auto` (default; `/responses`, then `/chat/completions` for the
  same model when `/responses` is rejected), `responses` or `chat-completions`.
- `maxConcurrency`: `2` (default) or `1` parallel transcription requests.

## Where `baseUrl` and `apiKey` come from

They are resolved as a pair from the first complete source; a key is never
combined with a URL from another source:

1. Plugin settings: both `baseUrl` and `apiKey`, or neither (only one is an
   error).
2. BB server environment.
3. `~/.config/bb/omniroute-runtime.env` with the same variable names. It must be
   a regular file (not a symlink) owned by the BB server's user with mode
   `0600` or `0400`. Never used on Windows.

Inside 2 and 3:

- A complete same-prefix pair wins: `AI_GATEWAY_BASE_URL` + `AI_GATEWAY_API_KEY`,
  then `OMNIROUTE_BASE_URL` + `OMNIROUTE_API_KEY`.
- A key without its own URL may only use the single gateway origin the source
  names (the other prefix's URL, `GOOGLE_GEMINI_BASE_URL` or
  `ANTHROPIC_BASE_URL` + `/v1`). Several origins: "Ambiguous gateway" error.
- No URL variable at all: `model_providers.omniroute.base_url` from
  `~/.codex/config.toml` (not a symlink, not group- or world-writable). If the
  source supplies URL variables that are all invalid, it is skipped instead.
- Unused `AI_GATEWAY_*` / `OMNIROUTE_*` variables (e.g. `AI_GATEWAY_BASE_URL`
  without `AI_GATEWAY_API_KEY`) show up as warnings in `status`; vendor URLs
  such as `ANTHROPIC_BASE_URL` are ignored silently.

On native Windows only 1 and 2 work, and 2 needs the URL in the environment:
file modes there do not show who has access, so the plugin never uses
`omniroute-runtime.env` or `~/.codex/config.toml`. Native Windows is covered by
the plugin's CI but not yet verified in a real bb; WSL2 is Linux.

## Diagnose

```sh
bb ai-gateway-services status          # resolved values and their sources; never prints the key
bb ai-gateway-services status --json
bb ai-gateway-services test --task complete [--prompt "..."] [--json]
bb ai-gateway-services test --task voice [--json]   # a 1.5 s WAV chime generated in memory
bb ai-gateway-services test --task all [--json]
```

- **Not ready / needs configuration**: no complete base URL and key pair was
  found, only one of `baseUrl` / `apiKey` is set in the settings, the
  environment is ambiguous, or a setting is invalid. `status` lists the
  problem and every ignored variable or file.
- **Ignored `~/.config/bb/omniroute-runtime.env`**: fix the mode with
  `chmod 600` or replace the symlink with the file itself. On Windows ("cannot
  be checked on Windows") nothing makes the file usable, so do not try to change
  its permissions: move the URL and key to the plugin settings or the BB
  server's environment.
- **Ignored `~/.codex/config.toml`** on Windows: set `AI_GATEWAY_BASE_URL` (or
  `OMNIROUTE_BASE_URL`) next to the key.
- **`HTTP 401` / `HTTP 403`**: the gateway rejected the key; no other model is
  tried.
- **`HTTP 404` / `408` / `429` / `5xx`, timeouts, empty, truncated, unfinished
  or interrupted replies, or a `400`/`422` about the model or a model-dependent
  parameter**: the next model in `textModels` is tried. Other errors (`413`,
  content-filtered prompts or replies, connection failures) stop at once.
  `test` prints each failed attempt.
- **Redirect errors**: set `baseUrl` to the gateway's final URL; the key is
  never sent to a redirect target.
- **Voice errors** appear in the composer banner; BB keeps the recording for
  Retry and Download. `429`, `502`, `503` (OmniRoute's "Codex transcription
  is busy") and `504` and connection failures are retried up to four times
  with backoff (honoring `Retry-After`) while time remains; `401`/`403` stop
  at once. "cannot read this recording": the plugin cannot decode the
  format, so it cannot prove the recording is under the gateway's 120 s limit
  or split it, and does not send it. "unexpected text/html reply": `baseUrl`
  points at a web page (often a sign-in page), not the gateway's API root. `test --task voice` returns an empty
  transcript for its chime; that is a pass.
