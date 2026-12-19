# Architecture & Specification — `bb-plugin-ai-gateway-services`

## 1. Problem Statement

BB delegates three auxiliary background helper tasks (`AI_TASKS`) through its internal `experimental_aiServices` registry (`Settings → AI services`):

1. `voice` — speech-to-text transcription for the composer microphone and `bb voice transcribe <file>`.
2. `thread-title` — automatic short conversation titles (and derived Git branch names) from the opening prompt.
3. `commit-message` — automatic Git commit message drafting from staged diffs.

In BB `0.52.0`, the built-in `provider-codex` plugin implements `codex.ai.transcribe` and `codex.ai.complete` inside `provider-codex/dist/host.js` by reading `~/.codex/auth.json` directly in Node.js and issuing hardcoded requests to `https://chatgpt.com/backend-api/transcribe` and `https://chatgpt.com/backend-api/codex/responses` (or `https://api.openai.com/v1/...` when `OPENAI_API_KEY` is present in `auth.json`). It ignores `~/.codex/config.toml` (`model_provider` / `base_url`).

Consequently, on self-hosted or team BB machines where upstream OAuth tokens are centralized inside an AI gateway (`OmniRoute`, `LiteLLM`, `OpenRouter`, `New-API / One-API`, `Bifrost`) and `~/.codex/auth.json` is intentionally absent on client hosts:

- Coding threads work normally through the gateway (`codex app-server` honors `~/.codex/config.toml`).
- All three BB helper tasks fail immediately with `Codex: Run 'codex login' on the primary machine to sign in`.

Moreover, the official BB Community Marketplace already reserves `pluginId: "ai-gateway"` for Vercel's single-vendor `Vercel AI Gateway` plugin. **`bb-plugin-ai-gateway-services`** (`pluginId: "ai-gateway-services"`, display name **`AI Gateway Services`**) provides a vendor-neutral, self-hosted-friendly AI service plugin that pairs cleanly with **`bb-plugin-ai-gateway-usage`**.

---

## 2. Verified BB `0.52.0` `experimental_aiServices` Contract

Verified against `bb-app/server/dist/start-server.js` (`validatePluginAiServiceDeclaration`, `runAiTask`, `transcribeVoiceInput`, `AI_TASK_TIMEOUT_MS`).

### 2.1 Registration Shape

```ts
// Registered inside the server plugin entrypoint:
const disposable = bb.experimental_aiServices.register({
  id: "ai-gateway", // 2-64 chars matching /^[a-z0-9][a-z0-9-]{1,63}$/, not "automatic" or "off"
  displayName: "AI Gateway", // 1-64 chars, rendered in Settings -> AI services
  async complete(prompt: string, options: { signal: AbortSignal }): Promise<string> {
    // Invoked for "thread-title" and "commit-message"
  },
  async transcribe(
    file: File,
    options: { signal: AbortSignal; hint: string | null },
  ): Promise<string> {
    // Invoked for "voice" (composer microphone and `bb voice transcribe`)
  },
  async status(): Promise<{ ready: true } | { ready: false; message: string }> {
    // Cached by BB with STATUS_TTL_MS; controls microphone visibility and readiness badges
  },
});
```

### 2.2 Hard Runtime Constraints Imposed by BB Core

| Parameter | BB `0.52.0` Value | Source & Design Impact |
| --- | --- | --- |
| `AI_TASK_TIMEOUT_MS["thread-title"]` | `8000 ms` (`8 s`) | `link.signal` aborts at `8 s`. Text models must run with `reasoning.effort = "none"` (or zero thinking budget) and fast fallback. |
| `AI_TASK_TIMEOUT_MS["commit-message"]` | `8000 ms` (`8 s`) | Same `8 s` hard abort budget; avoid heavy thinking models. |
| `AI_TASK_TIMEOUT_MS["voice"]` | `70000 ms` (`70 s`) | Multi-chunk transcription of long voice notes (`5+ min`) must complete well below `70 s`. |
| `VOICE_TRANSCRIPTION_MAX_BYTES` | `25 MiB` (`26,214,400 B`) | Enforced by BB before calling `service.transcribe`. |
| Browser `MediaRecorder` MIME order | `audio/webm` → `audio/mp4` → `audio/ogg` | Verified in `thread-and-compose`: Chrome/Desktop/Android emit `audio/webm` (Opus); iOS Safari emits `audio/mp4` (AAC/Opus); Firefox fallback emits `audio/ogg`; CLI `bb voice transcribe` may pass `audio/wav` or `audio/mpeg`. |
| UI failure recovery | Preserves recorded `Blob` in browser | On `502` / `504`, BB's composer retains the audio in memory with **Retry** and **Download** actions. Error messages thrown by `transcribe()` surface directly in the composer banner. |
| Selection CLI | `bb settings ai-services set <task> ai-gateway` | Stores `{ mode: "service", pluginId: "ai-gateway-services", serviceId: "ai-gateway" }` for `thread-title`, `commit-message`, and `voice`. |

---

## 3. Verified Upstream Gateway Behavior (`OmniRoute v3.8.55+` & OpenAI-Compatible Gateways)

### 3.1 Voice Transcription (`POST /v1/audio/transcriptions`)

Verified directly against `OmniRoute v3.8.55` (`app/api/v1/audio/transcriptions/route.js` and `codex-stt` adapter module):

1. **Same OAuth upstream as built-in BB Codex**:
   When called with `model = "codex/transcribe"` (or `"cx/transcribe"`), OmniRoute authenticates with its centrally stored Codex OAuth credentials (`Authorization: Bearer <accessToken>`, `ChatGPT-Account-ID: <workspaceOrAccountId>`), refreshes expired tokens automatically on `401`, rotates across configured Codex accounts (`runCodexAccounts`), and posts to `https://chatgpt.com/backend-api/transcribe` — the exact same upstream endpoint used by BB's built-in `provider-codex`.
2. **Strict `FormData` key whitelist on `codex/transcribe` (`HTTP 400` trap)**:
   OmniRoute's `codex-stt` validator explicitly rejects any multipart field outside `{"file", "model", "response_format"}`:
   - Sending `prompt` (BB's `hint`) or `language` to `codex/transcribe` causes an immediate `HTTP 400` (`"Codex transcription accepts only file, model and response_format (json or text)"`).
   - **Rule**: When the target transcription model is `codex/transcribe` or `cx/transcribe` (or ends with `/transcribe` under the `codex`/`cx` prefix), send **only** `file`, `model`, and `response_format="json"`. For standard OpenAI-compatible STT models (`whisper-1`, `gpt-4o-transcribe`, `openrouter/...`, `deepgram/...`), include `prompt` when `hint` is non-null, and retry once without `prompt` if an unfamiliar gateway returns `HTTP 400` mentioning `prompt`.
3. **Hard `120-second` PCM ceiling per request (`HTTP 413` trap)**:
   OmniRoute decodes each incoming audio clip to `16 kHz` mono `16-bit` PCM with `maxPcmBytes = 3,840,000` (`16000 * 2 * 120 = 120.0 s`) and throws `HTTP 413 "Codex audio exceeds 120 seconds"` on longer clips.
4. **Hard `2`-slot in-flight concurrency limit on `codex-stt` (`HTTP 503` trap)**:
   OmniRoute guards `codex-stt` with an in-process counter (`if (inFlight >= 2) return 503 "Codex transcription is busy"`).
   - **Rule**: Cap per-plugin transcription concurrency to `2` via an internal semaphore (default chunk concurrency `2`, configurable `1..2`), and retry `HTTP 503` / `HTTP 429` / transient network errors up to `4` times with exponential backoff + jitter (`750 ms`, `1500 ms`, `3000 ms`, respecting `options.signal`).

### 3.2 Fast Text Completions (`thread-title` & `commit-message`)

To match built-in `provider-codex` quality and stay well inside BB's `8000 ms` timeout:

1. **Default model fallback chain**:
   `["codex/gpt-6-luna", "codex/gpt-5.6-luna"]` (configurable primary + fallback model list in plugin settings, e.g. `agy/gemini-3.1-flash-lite` or `openai/gpt-4.1-mini` on non-Codex gateways).
2. **Protocol selection (`responses` vs `chat/completions`)**:
   - Primary (`responses` mode, default for `codex/*` and OpenAI Responses gateways): `POST {baseUrl}/responses` with:
     ```json
     {
       "model": "codex/gpt-6-luna",
       "instructions": "Follow the user prompt. Reply with only the requested text, without quotes or commentary.",
       "reasoning": { "effort": "none" },
       "store": false,
       "stream": false,
       "input": [
         {
           "role": "user",
           "content": [{ "type": "input_text", "text": "<prompt>" }]
         }
       ]
     }
     ```
     (Supports both non-streaming JSON `output[].content[].text` and SSE `response.output_text.delta` / `response.completed` fallback if a gateway forces SSE on `/v1/responses`.)
   - Fallback / configurable `chat-completions` mode (for `OpenRouter`, `LiteLLM`, or non-Responses models): `POST {baseUrl}/chat/completions` with `temperature: 0.2`, `max_tokens: 256`, and system instruction `"Follow the user prompt. Reply with only the requested text, without quotes or commentary."`.
3. **Retryable model failover**:
   If model `#1` returns `404`, `429`, `500..504`, or an invalid empty payload while time remains on `options.signal`, immediately fail over to model `#2`.

---

## 4. Zero-Dependency Multi-Minute Voice Pipeline (Embedded WASM, Zero `ffmpeg`)

To ensure a 5-minute (`300 s`) or 10-minute (`600 s`) voice note succeeds reliably on every OS and architecture (`Linux x86_64/arm64`, `macOS`, `Windows`) **without** installing system `ffmpeg` or native `.node` addons:

### 4.1 Fast-Path vs Chunked-Path Decision

1. **Fast path (`0 ms` decoding overhead for normal dictation)**:
   - Typical `MediaRecorder` Opus/AAC bitrates in browsers are `24–64 kbps` (`~180–480 KB` per minute). A file under the conservative fast-path byte threshold (e.g. `<= 380 KB` for compressed `webm`/`ogg`/`mp4`, or `<= 105 s` calculated directly from WAV header bytes for `audio/wav`) cannot exceed `120 s` and is sent directly in a single request without invoking WASM decoding.
   - Even if a low-bitrate recording above `120 s` slips under the byte heuristic and the gateway returns `HTTP 413` (`exceeds 120 seconds`), the plugin automatically catches `413` and falls through to the **WASM Silence-Splitting Pipeline** on the same in-memory `ArrayBuffer`!

2. **WASM Silence-Splitting Pipeline (for recordings `> ~105 s` or on `413` fallback)**:
   - **Embedded WASM Decoder**:
     Implemented either as a tiny self-contained Rust → `wasm32-unknown-unknown` module (or pure-JS container demuxers + embedded WASM `libopus` / AAC decoders) bundled directly inside `dist/` with zero external runtime downloads and zero host binaries.
     Supported inputs cover 100% of BB `MediaRecorder` and CLI formats:
     - `audio/webm` / Matroska (`Opus`, `PCM`)
     - `audio/mp4` / `audio/x-m4a` (`AAC`, `Opus`)
     - `audio/ogg` (`Opus`, `Vorbis`)
     - `audio/wav` / `audio/wave` (`PCM` 16/24/32-bit float/int)
     - `audio/mpeg` (`MP3`)
   - **Downmix & Resample in Memory**:
     Mix channels to mono and downsample to `16,000 Hz` (`Float32Array` -> `Int16Array`). A 5-minute (`300 s`) mono `16 kHz` `Int16Array` occupies only **`9.15 MiB` of RAM**!
   - **Silence-Aware Split Point Search (No Mid-Word Cuts)**:
     Target chunk duration: `95 s`, hard maximum chunk duration: `110 s` (safely below OmniRoute's `120 s` PCM ceiling).
     For each cut boundary, scan `[cursor + 75 s, min(total, cursor + 110 s)]` in `50 ms` (`800`-sample) windows, compute RMS energy, and pick the midpoint of the lowest-energy silence run (`>= 250 ms` below adaptive noise floor, or global RMS minimum in `[85 s, 108 s]` if the speaker never paused).
   - **44-Byte Standard RIFF/WAVE Wrapping**:
     Wrap each `16 kHz` mono `Int16Array` slice in a 44-byte RIFF `audio/wav` header (`chunk-001.wav`, `chunk-002.wav`, …) — `<= 3.52 MB` per chunk.
   - **Bounded-Concurrency Dispatch & Stitch**:
     Transcribe chunks with max concurrency `2` (respecting the semaphore and `503` backoff), preserve chunk order, trim and join non-empty segment transcripts with a single space.
     - *Timing budget*: A 5-minute (`300 s`) recording produces `3` WAV chunks (`~100 s` each). At `2` concurrent slots (`~2.5 s` per batch), total wall-clock time is **`~5–7 s`**, leaving `> 60 s` of headroom inside BB's `70 s` `voice` timeout.

---

## 5. Credential & Configuration Resolution (Least Privilege)

No admin/master credentials are ever used. The base URL and the API key are resolved **as a pair from the first complete source**, so a key is only ever sent to the URL that came with it (observable in `bb ai-gateway-services status`):

1. **BB Plugin Settings** (`Settings → Installed plugins → AI Gateway Services`):
   - `baseUrl` (`string`, e.g. `https://gateway.example.com/v1`)
   - `apiKey` (`secret: true` server-side encrypted/0600 setting in BB)
   - `voiceModel` (default: `"codex/transcribe"`)
   - `textModels` (default: `"codex/gpt-6-luna, codex/gpt-5.6-luna"`)
   - `textWireApi` (`"auto" | "responses" | "chat-completions"`, default: `"auto"`)
   - `maxConcurrency` (`1 | 2`, default: `2`)

   `baseUrl` and `apiKey` are set together or not at all. Only one of them is a configuration error; it is never completed from another source.
2. **Process Environment Variables** (inherited by `bb.service` via `EnvironmentFile=`).
3. **Optional Mode-`0600` Runtime Env File** (`~/.config/bb/omniroute-runtime.env`), same variable names as 2:
   - Verified with `fs.lstat` and again with `fstat` on the descriptor opened with `O_NOFOLLOW`: must be a regular file (never a symlink), owned by the current UID, with mode `(st.mode & 0o077) === 0`, at most 64 KiB.

### 5.1 Variable Precedence Inside One Source (2 and 3)

| Step | Rule |
| --- | --- |
| 1 | A complete same-prefix pair wins: `AI_GATEWAY_BASE_URL` + `AI_GATEWAY_API_KEY`, then `OMNIROUTE_BASE_URL` + `OMNIROUTE_API_KEY`. |
| 2 | Otherwise the first key (`AI_GATEWAY_API_KEY`, then `OMNIROUTE_API_KEY`) may only go to the single gateway origin the source names: the other prefix's `*_BASE_URL`, `GOOGLE_GEMINI_BASE_URL` (+ `/v1`, after stripping `/v1beta`), or `ANTHROPIC_BASE_URL` (+ `/v1`), in this order. |
| 3 | If those URLs point at more than one origin, the key's destination is ambiguous: a configuration error, and no later source is tried. |
| 4 | If the source sets no URL variable at all, the URL comes from `model_providers.omniroute.base_url` in `~/.codex/config.toml` (parsed as TOML; not a symlink, owned by the current UID, not group- or world-writable). Only the `omniroute` provider is read. |
| 5 | A source with a key but no usable URL is skipped with a warning: an invalid dedicated URL, or URL variables that are all invalid (for example `ANTHROPIC_BASE_URL` without a scheme). The Codex URL of step 4 is never used for a source that supplies a URL variable, valid or not. |

Dedicated gateway variables (`AI_GATEWAY_*`, `OMNIROUTE_*`) that end up unused (for example `AI_GATEWAY_BASE_URL` without `AI_GATEWAY_API_KEY`) produce a warning shown in `status` and the plugin log. Ambient vendor variables (`ANTHROPIC_BASE_URL`, `GOOGLE_GEMINI_BASE_URL`) set for other tools are ignored silently.

---

## 6. Repository Layout & Planned Milestones

```text
bb-plugin-ai-gateway-services/
├── package.json              # Headless server-only BB plugin (`bb.server`, zero frontend bundle bloat)
├── tsconfig.json
├── src/
│   ├── server.ts             # `defineServerPlugin`: settings, `experimental_aiServices.register`, CLI
│   ├── config.ts             # Env / `0600` file / plugin-settings resolver + URL & model normalization
│   ├── complete.ts           # `/v1/responses` (JSON + SSE) & `/v1/chat/completions` + fast model failover
│   ├── transcribe.ts         # `/v1/audio/transcriptions`, `codex/transcribe` form rules, 2-slot semaphore + retry
│   └── audio/
│       ├── decode.ts         # Embedded WASM audio decoder (`webm`, `mp4`, `ogg`, `wav`, `mp3` -> 16kHz mono PCM)
│       ├── splitter.ts       # RMS silence-window detector (`75s..110s`) + 44-byte RIFF WAV encoder
│       └── wav.ts            # Fast WAV header duration inspector & PCM RIFF builder
└── test/
    ├── complete.test.ts      # 8s timeout budget, SSE/JSON parsing, luna failover
    ├── transcribe.test.ts    # FormData strictness (`no prompt` on `codex/transcribe`), 503 retry, 413 fallback
    ├── splitter.test.ts      # Synthetic 5-minute (300s) Opus/WebM & WAV silence-splitting unit tests
    └── config.test.ts        # Symlink & permissive-mode (`0644`) rejection via `lstat`
```

- **Milestone 1 (`v0.1.0`)**: Core `ai-gateway` service (`complete`, `transcribe`, `status`), `OmniRoute` `codex/transcribe` + `codex/gpt-6-luna` defaults, embedded WASM audio decoding + RMS silence-aware multi-minute chunking, `bb ai-gateway-services` CLI (`status`, `test`), full unit/integration test suite, and GitHub Actions CI.
- **Milestone 2 (`v0.2.0`)**: Preset profiles and model auto-discovery (`/v1/models`) for `LiteLLM`, `OpenRouter`, `New-API / One-API`, and `Bifrost`.
