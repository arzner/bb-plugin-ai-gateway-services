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
5. **Compressed audio needs FFmpeg on the gateway host (`HTTP 503` trap, issue #11)**:
   `codex-stt` converts compressed uploads (WebM, Ogg, MP4, ...) with FFmpeg. On a host without it, every compressed recording is answered with `HTTP 503 {"error":{"message":"Codex transcription requires FFmpeg"}}`, while `16 kHz` mono `16-bit` WAV is accepted.
   - **Rule**: An error reply that says the gateway cannot decode the audio format is a format refusal, whatever its status (`413` excepted, which has its own fallback): it is never retried, and on a `400` it decides over the `prompt` classification (a body that lists `prompt` among accepted fields does not drop the hint). Structured information decides first: a `param` other than `file` means another field; the codes `unsupported_audio_format`, `unsupported_file_format` and `invalid_file_format` are refusals; capacity codes (`server_busy`, `overloaded`, `rate_limit_exceeded`, ...) are not. Then a decoder that is not installed is a refusal even when the text adds "try again" (`FFmpeg is not installed. Install FFmpeg and try again.`); a capacity message (`busy`, `try again`, `temporarily`, `No FFmpeg workers available`) is not; otherwise only a narrow message about a missing executable is: `requires FFmpeg`, `ffmpeg not found`, the shell's `ffmpeg: not found` and `command not found: ffmpeg`, `cannot convert webm without ffmpeg`, and `ENOENT` from an executable lookup (`spawn ffmpeg ENOENT`, `ffmpeg failed to spawn: ENOENT`). A decoder that ran and failed on the file (`ffmpeg exited with code 1`, `Could not decode audio`, `ENOENT` for its input file) is not.
   - After a refusal, the plugin decodes the same bytes itself and sends WAV (the chunked path of section 4: one fresh `chunk-001.wav` for a short recording), never the original bytes again, within the same deadline. A recording that already is byte for byte what the splitter writes (`RecordingPlan.targetWav`: the canonical 44-byte header, `WAVE_FORMAT_PCM`, `16 kHz` mono `16-bit`, `fmt ` then `data` to the end of the file, no other chunks) is not converted: the refusal is reported as is. Any other WAV (`WAVE_FORMAT_EXTENSIBLE`, a `JUNK` or `LIST` chunk) is converted. When the plugin cannot decode the recording either, the dictation fails with a message naming both reasons.
   - Only a converted upload the gateway accepted is remembered, per gateway base URL and voice model for the life of the process (not across gateways or models, and not reset by later successes): later short dictations the plugin can decode go as WAV directly (result reason `wav only`). If that conversion fails before anything was sent and the plan validated a short duration, the recording is sent once as recorded (reason `unconverted`); of unknown or long duration it is refused as before. A `413` on that upload is reported with the decode failure, without decoding again. There is no setting to force WAV.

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

To ensure a 5-minute (`300 s`) or 10-minute (`600 s`) voice note succeeds reliably on every OS and architecture (`Linux x86_64/arm64`, `macOS`, `Windows`) **without** installing system `ffmpeg` or native `.node` addons, the plugin carries its own audio library in `src/audio/`. Everything it needs is bundled into `dist/server.js` by `bb plugin build`: no files are loaded at runtime, there are no native addons, and the bundle imports nothing but Node built-ins. CI runs the unit tests of the pipeline on Linux and Windows; voice input in a real native Windows bb is not yet verified ([#25](https://github.com/arzner/bb-plugin-ai-gateway-services/issues/25)).

### 4.1 Fast-Path vs Chunked-Path Decision

`await planTranscription(bytes, { mimeType, signal })` (`src/audio/fast-path.ts`) decides per recording without decoding a single packet. It walks the container in slices of about 15 ms and stops as soon as the answer is known:

1. **Fast path (one request, no decoding)** when the recording is at most `105 s` long. The length comes from:
   - `audio/wav`: the header (`parseWavHeader`: it walks chunk headers only). It is trusted only when the layout is unambiguous: a second `data` or `fmt ` chunk, on which readers disagree, makes the file `unsupported_format`. The declared `data` size is trusted only when the bytes after it are metadata: a chain of chunks up to the end of the file (printable four-character IDs, sizes that fit the file; fewer than 8 bytes left over and a missing final pad byte are tolerated), or a chain that reaches a known metadata chunk (`LIST`, `id3 `, `cue `, `bext`, `iXML`, `JUNK`, ...), even one cut short by the end of the file. Otherwise those bytes are samples the header does not count, typically from a writer that crashed or was killed before it updated the header, and the data runs to the end of the file, as for a streaming writer's placeholder size (`0`, `0xFFFFFFFF`, larger than the file; FFmpeg's `-ignore_length` behaviour). Most readers trust a too-small size and silently drop the tail; refusing the file instead would lose the whole recording. A recording whose size was recovered this way is planned `chunked` (reason `inconsistent-header`) whatever its length: a gateway that trusts the header would transcribe part of it and report success, so the original file is never sent; the chunks are freshly wrapped WAV files whose headers are right. A zero-length `data` chunk followed only by metadata is `empty`.
   - everything else: the packets' own durations, walked lazily until the walk passes `105 s` (Opus TOC bytes, AAC frame counts at the AudioSpecificConfig's core rate, MP3 frame headers, PCM block sizes), plus real timestamp gaps, less encoder priming, discard padding and Ogg end trimming, cut by an MP4 edit list (section 4.2). Codec frames come before container timestamps because `MediaRecorder` writes jittery capture timestamps (Chrome's 60 ms packets carry `trun` durations of 2822-2956 ticks instead of 2880).
2. **Byte rule** only when packets do not reveal their length (MP3 in MP4 without sample durations, or more packets than the planning work budget allows): `<= 380 KiB` goes the fast path. Walking packets beats the byte rule in both directions: a 60 s recording at 64 kbps (480 KB) needs no splitting, and 120 s of Opus with DTX silence can be under 100 KB.
3. **Unreadable recordings** get `path: "unsupported"` with the typed error and `canSplit: false`: nothing proves they are short, and they could not be split after a gateway `413`. This covers a container, codec, sample rate or layout the plugin does not decode (Vorbis, AAC Main/LTP/960-sample frames), a chained Ogg file, an unsupported MP4 edit list and an ambiguous WAV layout. Planning runs the same format and decoder-configuration checks as decoding, so `canSplit: true` means the decoder accepts the recording.
4. Planning is cancellable: the signal is checked on every slice and before any plan is returned.
5. A gateway `HTTP 413` (`exceeds 120 seconds`) on the fast path still falls through to the chunked path on the same bytes (transcription client, issue #2), and so does a format refusal from a gateway without FFmpeg (section 3.1, item 5), which is then remembered for that gateway and model.

Everything else takes the **chunked path**: `splitRecording` decodes, splits at pauses and returns WAV chunks.

### 4.2 Decoding to 16 kHz Mono PCM (`src/audio/`)

| Module | Role |
| --- | --- |
| `format.ts` | Container sniffing from magic bytes; the MIME type is only a hint (browsers label recordings loosely). |
| `containers/webm.ts` | EBML / Matroska demuxer: unknown-size Segment and Clusters (MediaRecorder streams them), SimpleBlock and BlockGroup (signed `DiscardPadding`, spread over a laced block's frames), Xiph/EBML/fixed lacing, truncated tails, at most 64 tracks, codec identifiers of at most 32 bytes (checked before any conversion). Reads only the selected track's blocks. |
| `containers/mp4.ts` | ISO BMFF demuxer: progressive (`stsz`/`stz2`, `stsc`, `stco`/`co64`, read entry by entry) and fragmented (`moof`/`traf`/`trun`, `trex` defaults per track, `default-base-is-moof`) layouts; `mp4a`+`esds` (QuickTime v1/v2 sound descriptions and `wave` included), `Opus`+`dOps`, MP3 in MP4. Sample-to-chunk runs must start at chunk 1, increase strictly, hold at least one sample and use the first sample description. Every sample must lie inside a media data payload (for a fragment: the `mdat` that follows it), and the samples together may not use more bytes than the file holds. Other tracks' runs are stepped over by their total size (arithmetically for default-size runs), bounded by the bytes present. Edit lists: an optional leading empty edit (silence) followed by exactly one edit at normal speed (priming and duration); other shapes, including an empty edit alone, are refused. |
| `containers/ogg.ts` | Ogg Opus demuxer: a header-only pass finds the first Opus stream and refuses chained files; packets are then assembled lazily across pages, CRC-checked, with resync after junk. End trimming follows RFC 7845, section 4.4: on the end-of-stream page, the previous page's granule plus the samples completed since, minus the final granule, is dropped; an end position before the previous page is `corrupt`. Vorbis streams are `unsupported_codec`. |
| `containers/mpeg.ts` | MP3 and ADTS AAC: `@ts-audio` reads the first 64 KiB after any ID3 tag for the format and the Xing/LAME tag; frames are then walked lazily, resynchronising on junk. |
| `wav.ts` | RIFF/RF64/BW64 parsing (PCM 8/16/24/32-bit, IEEE float 32/64-bit, `WAVE_FORMAT_EXTENSIBLE`; streaming writers' placeholder sizes clamped to the bytes present; a too-small `data` size followed by anything other than metadata extended to the end of the file and flagged `sizeRecovered`; a zero-length `data` chunk followed by metadata `empty`; a second `data` or `fmt ` chunk refused, also behind an empty or oversized first `data` chunk; metadata after the data allowed) and the 44-byte RIFF writer. |
| `codecs.ts` | Packet decoders: libopus (WebAssembly) decoding straight to 16 kHz with the header's output gain applied, `@ts-audio` AAC-LC (HE-AAC core) and MP3 Layer III in TypeScript, raw PCM. `checkDecoderConfig` refuses AAC object types other than LC/SBR/PS, 960-sample AAC frames and impossible Opus layouts, for planning and decoding alike. |
| `timeline.ts` | The packets' timeline shared by planning and decoding: playable length, gaps, the work budget, and the sample-rate and channel limits. |
| `resample.ts` | Streaming polyphase Kaiser-windowed sinc resampler (exact phases for rational ratios such as 160:441, 256 interpolated phases otherwise). At 48 kHz -> 16 kHz: flat to 6 kHz, -2.2 dB at 7 kHz, at least 48 dB down from 9 kHz. |
| `decode.ts` | Orchestration: demux -> decode packet -> mix to mono -> drop priming and discard padding -> fill gaps -> resample -> `Int16Array`. |
| `splitter.ts` | Silence analysis, cut search, `chunkToWav` (section 4.4). |

Pipeline properties:

- **Lazy, bounded input**: demuxers never collect packets; they yield the selected track's packets one at a time (and an empty step after skipping other data, so the consumer can yield and stop). A **work budget** of `2000` packets per second of the limit bounds what a hostile file can make the plugin walk (`212 000` while planning, `3.6 million` while decoding 30 minutes) without failing real recordings (Opus packets are 2.5 ms or longer, PCM blocks of 0.5 ms still fit), and nothing is allocated in proportion to a file's tables. Sample offsets outside the media data, overlapping sample tables, more than 64 tracks or a damaged count fail as `corrupt`.
- **Streaming memory**: packets are views into the input; decoded blocks are mixed, resampled and converted immediately, so memory stays at 32 KB per second of output (`9.6 MB` for 5 minutes) whatever the source rate and channel count. Silence for gaps is checked against the length limit before anything is allocated for it.
- **Format limits at the decoder boundary**: sample rates of `4-384 kHz` and `1-8` channels, for the container's values and for every rate a decoder reports (HE-AAC, MP3); anything else is `unsupported_codec` before a filter or buffer is sized from it. A container's float rate within `0.01 Hz` of an integer is rounded to it (`48000.001` -> `48000`); other fractional rates are refused.
- **Timing**: a packet that starts more than `100 ms` after the previous one ended follows a real gap (WebM block timestamps, MP4 `tfdt`), which is filled with silence; smaller differences are capture jitter and ignored. Matroska `DiscardPadding` trims the end (positive) or start (negative) of its block, spread over the block's laced frames. Opus output gain (`OpusHead`, `dOps`) is applied before quantisation.
- **Encoder priming** is removed the way browsers remove it (AAC edit lists, Opus pre-skip, the LAME tag). End trimming follows MP4 edit durations and Ogg Opus end granules exactly; LAME padding may cut at most `1 s`, since a larger cut means the tag is wrong. Decoding stops shortly after the end of an MP4 media edit. Decoded lengths match Chrome's `decodeAudioData` to within one sample for every fixture.
- **Never blocks the BB server**: planning, decoding (gap silence included), silence analysis and WAV wrapping run in slices of about 15 ms with `setImmediate` yields in between; `signal` is checked on every slice. Measured from planning to the first timer tick after the last WAV chunk, the event loop is held for at most about 50 ms (section 4.6).
- **Length limit**: `maxDurationSeconds` (default 30 minutes) applies to playable audio: it is checked against the WAV header before decoding, against the playable timeline while decoding, and against the output once every trim is done (`AudioDecodeError` code `too_long`), so a recording exactly at the limit passes. Output past the end of an MP4 edit is dropped as it arrives; while decoding, the output may exceed the limit by 0.5 s plus a known Ogg end trim. The work budget is separate.
- **Typed errors** (`AudioDecodeError` with `unsupported_format`, `unsupported_codec`, `corrupt`, `too_long`, `empty`) carry messages that can be shown in BB's composer banner.

Supported inputs:

| MIME type | Container | Codecs |
| --- | --- | --- |
| `audio/webm`, `video/webm`, `audio/x-matroska` | Matroska | Opus, AAC, MP3, PCM (int LE/BE, float) |
| `audio/mp4`, `audio/x-m4a`, `video/mp4` | ISO BMFF (progressive and fragmented) | AAC-LC (HE-AAC decodes its core), Opus, MP3 |
| `audio/ogg`, `audio/opus`, `application/ogg` | Ogg (one logical stream; chained files are refused) | Opus |
| `audio/wav`, `audio/wave`, `audio/x-wav` | RIFF / RF64 / BW64 (one `fmt ` and one `data` chunk) | PCM 8/16/24/32-bit, float 32/64-bit |
| `audio/mpeg`, `audio/mp3` | MPEG audio | MP3 (MPEG-1/2/2.5 Layer III) |
| `audio/aac` | ADTS | AAC-LC |

Vorbis (Ogg or WebM) is not decoded: no browser `MediaRecorder` records it (Firefox records Opus in Ogg), and the available TypeScript decoder sizes its codebooks from header-declared counts before validating them. Such files are `unsupported_codec` and take the `unsupported` plan.

### 4.3 Decoder Choice and License Audit

Only MIT / BSD / Apache-2.0 / zlib code may be bundled. The inventory below is derived from the built output: `node scripts/bundle-inventory.mjs dist/server.js.map` lists every npm package whose code the source map attributes generated code to (packages esbuild tree-shook away entirely are listed in `sources` but contribute nothing, so they do not count). CI runs it with `--check THIRD_PARTY_NOTICES.md` after the build. Since the transcription client (issue #2, `src/recording.ts`) imports the library, the plugin's own entry bundles the audio packages, so the check covers them in the real bundle. Audited in December 2026:

| Package (version) | License | Contains | Decision |
| --- | --- | --- | --- |
| `opus-decoder` (0.7.12) | MIT | libopus (BSD-3-Clause) and opusfile's stereo downmix (BSD-3-Clause), compiled to WebAssembly and embedded as a compressed string | **Used** for Opus: the reference decoder, decoding natively at 16 kHz. |
| `@wasm-audio-decoders/common` (9.0.7) | MIT | Loader; puff inflater (zlib) as WebAssembly | Used (dependency of `opus-decoder`). |
| `simple-yenc` (1.0.4) | MIT | yEnc decoding of the embedded module | Used (dependency). |
| `@eshaz/web-worker` (1.2.2) | Apache-2.0 | Web Worker shim | Bundled through the loader, unused at runtime (the plugin decodes on the main thread with yields). |
| `@ts-audio/aac` (0.3.0) | MIT (tables derived from PacketVideo, Apache-2.0) | AAC-LC decoder in TypeScript | **Used** for AAC: the only permissively licensed AAC decoder found. |
| `@ts-audio/mp3` (0.3.0) | MIT (tables derived from PacketVideo, Apache-2.0) | MP3 Layer III decoder in TypeScript | **Used** for MP3. |
| `@ts-audio/core` (0.3.0) | MIT | Shared IMDCT, bit readers, ID3 helpers | Used (peer dependency). |
| `@ts-audio/ogg`, `@ts-audio/flac`, `@ts-audio/wav` (0.3.0) | MIT | Ogg, FLAC and WAV readers | Bundled through `@ts-audio/core`'s format registry, unused. |
| `@ts-audio/vorbis` (0.3.0) | MIT | Vorbis decoder in TypeScript | Dropped: it allocates codebooks from header-declared counts before validating them, and no browser records Vorbis. Not bundled. |
| `@ts-audio/opus` (0.3.0) | MIT | Opus decoder ported to TypeScript | Not used: libopus itself is the reference and faster. |
| `mpg123-decoder` (1.0.3) | MIT wrapper | mpg123, **LGPL-2.1** | Rejected. |
| `@wasm-audio-decoders/ogg-vorbis` (0.1.20), `ogg-opus-decoder` (1.7.5) | MIT wrappers | depend on `codec-parser`, **LGPL-3.0** | Rejected. |
| `@wasm-audio-decoders/aac` (0.0.1) | "MIT" | FAAD2, **GPL-2.0** | Rejected. |
| `@audio/decode-aac` (1.6.0) | **GPL-2.0** | FAAD2 | Rejected. |
| FDK-AAC based packages | Fraunhofer FDK license | FDK-AAC | Rejected (not MIT/BSD/Apache/zlib). |

`THIRD_PARTY_NOTICES.md` at the repository root carries the full texts every bundled component's license requires: the MIT permission notice with each copyright holder, libopus and opusfile (BSD-3-Clause), puff (zlib), the PacketVideo notice and the complete Apache License 2.0. It ships with the plugin's source, from which `bb` builds the installed bundle.

**Quality**, measured against Chrome 159's `decodeAudioData` (FFmpeg) on the same bitstreams, sample by sample at the native rate: AAC-LC `138.6 dB` SNR, MP3 `128.3 dB`, Opus (libopus) `88.8 dB`, i.e. identical up to floating-point rounding. On the committed fixtures (`tests/fixtures/`), the tests compare the RMS level of every 20 ms window at 16 kHz with Chrome's, without time shift, in three bands of Chrome's level: within `0.5 dB` above `-40 dBFS` (speech; measured at most `0.23 dB`), within `1 dB` between `-60` and `-40 dBFS` (measured `0.07 dB`), and within `3 dB` below `-60 dBFS` (room noise around `-75 dBFS`; measured `1.24 dB`).

**Bundle size**: the audio library adds about `298 KB` (minified) to `dist/server.js`, most of it the embedded libopus module.

### 4.4 Silence-Aware Split Point Search (`splitter.ts`)

OmniRoute rejects clips over `120 s`, so chunks target `95 s` and never exceed `110 s`; options asking for longer chunks are refused (`RangeError`), in `splitPcm` and `splitRecording` alike.

1. Measure the RMS level of every `50 ms` (`800`-sample) window.
2. **Noise floor**: the quietest `250 ms` of the recording, ignoring digital silence (below `-100 dBFS`, common at the start of a recording); fluent dictation may pause for only about one percent of the time, so a percentile would land in speech. **Speech level**: the 95th percentile. **Silence threshold**: floor + `0.25 x (speech - floor)`, clamped to `6..15 dB` above the floor. With less than `15 dB` between floor and speech nothing but digital silence counts as silence.
3. For each cut, search `[cursor + 75 s, cursor + 110 s]`. A run of windows below the threshold qualifies when the whole run lasts at least `250 ms`. Its **core** (the windows within `6 dB` of the run's quietest one) ranks it and places the cut, so soft speech just under the threshold never drags a cut out of the pause, and a single window of digital silence inside a long pause does not disqualify the pause. The quietest core wins, and among cores within `3 dB` of it the one nearest the `95 s` target. The cut goes in the middle of the core.
4. **Fallback** when the speaker never pauses for `250 ms`: the quietest `150 ms` (three windows) of the search range.
5. A recording of at most `110 s` stays whole. Chunks are contiguous and cover every sample exactly once.
6. Each chunk reports how its end was chosen (`silence`, `quietest`, `end`) and a `silent` flag when no window rises above the threshold (nothing to transcribe, or a speech model's hallucination). A chunk of digital silence only (a muted microphone) is always `silent`; steady audible input without contrast never is.

### 4.5 WAV Wrapping & Bounded-Concurrency Dispatch

- **44-byte RIFF/WAVE wrapping**: each `16 kHz` mono `Int16Array` slice gets the canonical 44-byte header (`chunk-001.wav`, `chunk-002.wav`, ...), at most `3.52 MB` per chunk. `splitRecording(bytes, options)` returns them in order with their start times.
- **Dispatch & stitch** (transcription client, issue #2): transcribe chunks with max concurrency `2` (respecting the semaphore and `503` backoff), preserve chunk order, trim and join non-empty segment transcripts with a single space.

### 4.6 Performance

Plan, decode, split and wrap a 5-minute recording (tests in `tests/audio/pipeline.test.ts` print these numbers; development machine, Node 24). The stall is the longest time the event loop was held, measured from the start of planning to the first timer tick after the last WAV chunk:

| Recording | Size | Time | Longest stall |
| --- | --- | --- | --- |
| WebM/Opus (Chrome, Edge, Android) | 1.2 MiB | `0.8 s` | `36 ms` |
| Ogg/Opus (Firefox) | 1.1 MiB | `0.7 s` | `41 ms` |
| Fragmented MP4/AAC-LC (Safari) | 1.1 MiB | `1.8 s` | `42 ms` |
| WAV 48 kHz stereo 16-bit | 55 MiB | `0.6 s` | `34 ms` |
| WAV 16 kHz mono 16-bit | 9.2 MiB | `0.06 s` | `31 ms` |
| WAV 16 kHz mono 16-bit, 12 minutes | 22 MiB | `0.13 s` | `33 ms` |
| MP3 44.1 kHz stereo | 1.7 MiB | `3.6 s` | `37 ms` |

*Timing budget*: a 5-minute recording produces `3`-`4` WAV chunks. With decoding under `2 s` for browser formats and `2` concurrent slots (`~2.5 s` per batch), the total wall-clock time is about `5-8 s`, leaving more than `60 s` of headroom inside BB's `70 s` `voice` timeout.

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
   - Never used on Windows (section 5.2).

### 5.1 Variable Precedence Inside One Source (2 and 3)

| Step | Rule |
| --- | --- |
| 1 | A complete same-prefix pair wins: `AI_GATEWAY_BASE_URL` + `AI_GATEWAY_API_KEY`, then `OMNIROUTE_BASE_URL` + `OMNIROUTE_API_KEY`. |
| 2 | Otherwise the first key (`AI_GATEWAY_API_KEY`, then `OMNIROUTE_API_KEY`) may only go to the single gateway origin the source names: the other prefix's `*_BASE_URL`, `GOOGLE_GEMINI_BASE_URL` (+ `/v1`, after stripping `/v1beta`), or `ANTHROPIC_BASE_URL` (+ `/v1`), in this order. |
| 3 | If those URLs point at more than one origin, the key's destination is ambiguous: a configuration error, and no later source is tried. |
| 4 | If the source sets no URL variable at all, the URL comes from `model_providers.omniroute.base_url` in `~/.codex/config.toml` (parsed as TOML; not a symlink, owned by the current UID, not group- or world-writable; never on Windows, section 5.2). Only the `omniroute` provider is read. |
| 5 | A source with a key but no usable URL is skipped with a warning: an invalid dedicated URL, or URL variables that are all invalid (for example `ANTHROPIC_BASE_URL` without a scheme). The Codex URL of step 4 is never used for a source that supplies a URL variable, valid or not. |

Dedicated gateway variables (`AI_GATEWAY_*`, `OMNIROUTE_*`) that end up unused (for example `AI_GATEWAY_BASE_URL` without `AI_GATEWAY_API_KEY`) produce a warning shown in `status` and the plugin log. Ambient vendor variables (`ANTHROPIC_BASE_URL`, `GOOGLE_GEMINI_BASE_URL`) set for other tools are ignored silently.

### 5.2 Windows

Only sources 1 and 2 work on native Windows, and an environment key needs its URL in the environment too. The runtime env file and the Codex `config.toml` are **never used**: libuv makes up the mode there (`0666`, or `0444` for a read-only file) and reports no owner, so neither says anything about the file's ACL. The check is not relaxed for Windows: `readLocalFile` rejects whatever exists without opening it (`platform` in `ResolveOptions` and `LocalFilePolicy`, default `process.platform`, is injectable for tests).

- A file that does not exist produces no warning.
- One that exists and would have been read (no complete pair in a source before it; for `config.toml`, a key in a source without any URL variable) produces a warning, never with `chmod` advice. For a regular file or a symlink it gives the Windows reason and what to do instead; anything else, such as a directory, keeps its generic reason.
- Like every warning, it is always listed by `status`. The plugin log gets it only when the plugin loads. The service status and the error of a failed task (`configProblem`) include it only when no credentials were found and there is no configuration error; an error replaces the warnings there.
- The description of the `baseUrl` setting and the error for a half-set `baseUrl`/`apiKey` pair do not name local files there.

The CI job `windows` runs the unit tests, the type check and `bb plugin build` on `windows-latest`; tests about POSIX semantics are skipped there, each with its reason in the test name (`tests/helpers/platform.ts`). The live check runs on Linux only, so the plugin in a real native Windows bb is not yet verified ([#25](https://github.com/arzner/bb-plugin-ai-gateway-services/issues/25)).

---

## 6. Repository Layout & Planned Milestones

```text
bb-plugin-ai-gateway-services/
├── package.json              # Headless server-only BB plugin (`bb.server`, zero frontend bundle)
├── tsconfig.json
├── THIRD_PARTY_NOTICES.md    # Licenses of every package in dist/server.js (checked in CI)
├── PLUGIN_OVERVIEW.md        # Marketplace overview
├── CHANGELOG.md              # One section per release: "## X.Y.Z (bb A.B.C)"
├── docs/                     # ARCHITECTURE.md, LIVECHECK.md, RELEASE.md
├── scripts/
│   └── bundle-inventory.mjs  # Bundled packages from the source map; --check against the notices
├── tools/                    # The live check (`npm run livecheck`, docs/LIVECHECK.md); not bundled
│   ├── register-ts.mjs       # Lets Node run the repository's TypeScript (transpiled with `typescript`)
│   ├── livecheck.ts          # Scenarios, checks and the report
│   └── livecheck/            # throwaway-bb.ts, gateway.ts (OmniRoute mock and live proxy), recordings.ts, report.ts, credentials.ts
├── skills/ai-gateway-services/SKILL.md
├── src/
│   ├── server.ts             # Plugin entry: settings, `experimental_aiServices.register`, CLI (`status`, `test`)
│   ├── config.ts             # Env / `0600` file / plugin-settings resolver + URL & model normalization
│   ├── complete.ts           # `/responses` (JSON + SSE) & `/chat/completions` + fast model failover
│   ├── transcribe.ts         # `/audio/transcriptions`: codex form rules, shared semaphore, retries, 413 and format fallback, the `RecordingAudio` seam
│   ├── recording.ts          # `RecordingAudio` adapter over `src/audio` (plan, split)
│   ├── voice-sample.ts       # WAV chime generated in memory for `test --task voice`
│   └── audio/                # Embedded audio library, no ffmpeg (section 4)
│       ├── index.ts          # `planTranscription`, `splitRecording`, `decodeAudio`, WAV helpers
│       ├── fast-path.ts      # Fast vs chunked path without decoding (section 4.1)
│       ├── format.ts         # Container sniffing; MIME type as a hint
│       ├── containers/       # webm.ts, mp4.ts, ogg.ts, mpeg.ts (MP3, ADTS) demuxers
│       ├── wav.ts            # RIFF/RF64/BW64 parsing and the 44-byte RIFF writer
│       ├── codecs.ts         # libopus (WASM), AAC-LC and MP3 (TypeScript), PCM packet decoders
│       ├── timeline.ts       # Playable length, gaps, work budget, format limits
│       ├── decode.ts         # Demux -> decode -> mono -> trim -> resample -> Int16Array
│       ├── resample.ts       # Polyphase sinc resampler
│       ├── splitter.ts       # Silence analysis, cut search (75..110 s after the previous cut), WAV chunks
│       └── track.ts, bytes.ts, errors.ts
└── tests/
    ├── helpers/              # fake-gateway.ts (local HTTP gateway), fake-omniroute.ts (codex-stt rules, fake audio), platform.ts (skips on Windows, with reasons)
    ├── fixtures/             # Real MediaRecorder / encoder recordings (see its README)
    ├── audio/                # Audio library: decoding, planning, splitting, hostile inputs, 5-minute pipelines
    ├── complete.test.ts      # 8 s budget, SSE/JSON parsing, model failover
    ├── config.test.ts        # Credential sources, symlink & permissive-mode rejection
    ├── local-file.test.ts
    ├── transcribe.test.ts    # Form rules, prompt handling, concurrency, retries, 413 and format fallback, abort, deadline
    ├── recording.test.ts     # The `src/audio` adapter
    ├── audio-seam.test.ts    # Contract for every `RecordingAudio` (ambiguous WAV layouts never sent whole)
    ├── voice-e2e.test.ts     # Real fixtures through the transcriber and a decoding fake OmniRoute
    ├── server.test.ts        # Registration, settings, CLI, redaction
    ├── livecheck/            # The live check's mock gateway, proxy, verdicts, report and isolation
    └── public-sdk-only.test.ts
```

- **Milestone 1 (`v0.1.0`)**: Core `ai-gateway` service (`complete`, `transcribe`, `status`), `OmniRoute` `codex/transcribe` + `codex/gpt-6-luna` defaults, embedded WASM audio decoding + RMS silence-aware multi-minute chunking, `bb ai-gateway-services` CLI (`status`, `test`), full unit/integration test suite, the live check on a throwaway bb ([LIVECHECK.md](LIVECHECK.md)), and GitHub Actions CI with release tagging ([RELEASE.md](RELEASE.md)).
- **Milestone 2 (`v0.2.0`)**: Preset profiles and model auto-discovery (`/v1/models`) for `LiteLLM`, `OpenRouter`, `New-API / One-API`, and `Bifrost`.
