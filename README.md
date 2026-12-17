# AI Gateway Services (`bb-plugin-ai-gateway-services`)

Route BB's background helper tasks — **Voice input**, **Thread titles**, and **Commit messages** — through a central AI gateway using virtual API keys, with zero host-local upstream OAuth tokens and zero external system binaries.

When coding agents (`Codex`, `Claude Code`, `Antigravity` ACP, etc.) connect through a self-hosted or managed AI gateway (`OmniRoute`, `LiteLLM`, `OpenRouter`, `New-API / One-API`, `Bifrost`) instead of storing raw subscription OAuth tokens in `~/.codex/auth.json`, BB's built-in `provider-codex` helper service reports `Run 'codex login' on the primary machine to sign in` for voice dictation, thread naming, and commit message drafting.

**AI Gateway Services** (`pluginId: "ai-gateway-services"`) bridges all three tasks natively via BB's `experimental_aiServices` contract — companion to [`bb-plugin-ai-gateway-usage`](https://github.com/arzner/bb-plugin-ai-gateway-usage).

## Highlights

- **All three BB AI tasks in one service (`ai-gateway`)**:
  - **Voice input (`voice`)**: OpenAI-compatible `POST /v1/audio/transcriptions`, including first-class support for `OmniRoute`'s OAuth-backed `codex/transcribe` (`chatgpt.com/backend-api/transcribe` upstream) as well as standard Whisper, GPT-4o Transcribe, Deepgram, and Gemini transcription models.
  - **Thread titles (`thread-title`) & Commit messages (`commit-message`)**: Ultra-fast zero-reasoning completions via `POST /v1/responses` (with automatic fallback to `POST /v1/chat/completions`), defaulting to `codex/gpt-6-luna` → `codex/gpt-5.6-luna` (`reasoning.effort: "none"`, `store: false`) within BB's strict `8 s` task budget.
- **Zero-dependency multi-minute voice dictation (no system `ffmpeg` required)**:
  - Short recordings (`<= 105 s`) stream straight through to the gateway untouched with zero CPU overhead.
  - Long voice notes (`2–10+ minutes`) that would otherwise hit upstream `120 s` (`HTTP 413`) single-clip limits are decoded in-memory via an embedded **WebAssembly (WASM)** audio decoder (`audio/webm` Opus, `audio/mp4` AAC/Opus, `audio/ogg`, `audio/wav`), split at natural silence pauses (RMS energy minima between `85 s` and `110 s`) into `16 kHz` mono `16-bit` WAV segments, transcribed with bounded concurrency (`<= 2` in-flight slots + automatic retry on `503`/`429`), and joined cleanly within BB's `70 s` voice timeout.
- **Zero duplicate secret storage**:
  - Supports BB server-side secret settings (`secret: true`) as well as automatic discovery from the BB server environment (`AI_GATEWAY_API_KEY` / `OMNIROUTE_API_KEY`, `AI_GATEWAY_BASE_URL` / `OMNIROUTE_BASE_URL`) or a mode-`0600` local runtime environment file verified with `lstat`.
- **CLI & settings diagnostics**:
  - `bb ai-gateway-services status` and `bb ai-gateway-services test` for headless verification and declarative provisioning (`bb settings ai-services set voice ai-gateway`).

## Architecture & Design Specification

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the verified BB `0.52.0` `experimental_aiServices` contract, gateway protocol quirks (`OmniRoute v3.8.55+` `codex-stt` form validation, `120 s` PCM ceiling, `2`-slot concurrency guard), embedded WASM silence-splitting pipeline, credential resolution rules, and test strategy.
