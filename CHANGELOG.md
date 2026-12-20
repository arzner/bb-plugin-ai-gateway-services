# Changelog

Each release notes the bb version it was checked against.

## 0.1.0 (bb 0.52.0)

First release: one AI service, `ai-gateway`, for bb's voice input, thread
titles and commit messages, through an OpenAI-compatible AI gateway with a
least-privilege virtual API key.

- **Thread titles and commit messages** through `POST /v1/responses` (JSON or
  SSE) or `POST /v1/chat/completions`, with `reasoning.effort: "none"` and
  `store: false`, trying `codex/gpt-6-luna` then `codex/gpt-5.6-luna` (setting
  `textModels`) within bb's 8-second budget. The next model is tried after a
  timeout, `404`, `429`, `5xx`, an empty, truncated or unfinished reply, or a
  model-specific `400`; authentication errors and redirects stop at once.
- **Voice input** through `POST /v1/audio/transcriptions` with
  `codex/transcribe` (setting `voiceModel`), following OmniRoute's codex-stt
  rules (only `file`, `model`, `response_format` for `codex/*` and `cx/*`).
  Recordings of at most 105 s go whole and untouched. Longer ones, and any
  the gateway rejects with `413`, are decoded inside the plugin (libopus as
  WebAssembly, AAC and MP3 in TypeScript; no ffmpeg), split in pauses into WAV
  chunks of at most 110 s, transcribed with at most two requests in flight and
  joined in order, within bb's 70-second budget. `429`, `502`, `503`, `504` are
  retried with backoff, honoring `Retry-After`. A WAV file whose header
  undercounts its samples (a writer that was killed) is read to its end and
  sent as fresh WAV chunks instead of losing the tail (#8). On a gateway host
  without FFmpeg, where OmniRoute answers compressed recordings with
  `503 Codex transcription requires FFmpeg`, the plugin sends WAV it decoded
  itself instead of retrying (#11).
- **Credentials** from the secret settings `baseUrl` + `apiKey`, the bb server
  environment (`AI_GATEWAY_*`, `OMNIROUTE_*`), or an owner-only
  `~/.config/bb/omniroute-runtime.env` (checked with `lstat` and on the open
  descriptor), always as a URL and key pair from one source. A refused runtime
  env file (mode `0644`, a symlink) is named in the error bb shows for a failed
  task, not only in `status`.
- **CLI**: `bb ai-gateway-services status [--json]` and
  `bb ai-gateway-services test --task complete|voice|all [--json]`.
- **Live check** (`npm run livecheck`, [docs/LIVECHECK.md](docs/LIVECHECK.md)):
  the plugin in a throwaway bb 0.52.0 against an OmniRoute mock, with bb's own
  CLI paths for all three tasks, 5-minute recordings in seven formats, gateway
  errors (including a gateway without FFmpeg), budgets and a key-leak scan.
  Runs in CI as a gate and keeps a pull-request comment; a live mode checks a
  real gateway through a local recording proxy.
- Releases are tagged `vX.Y.Z` on merge to `main` ([docs/RELEASE.md](docs/RELEASE.md)).
