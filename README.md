# AI Gateway Services (`bb-plugin-ai-gateway-services`)

![Settings → AI services in bb: AI Gateway chosen for thread titles, commit messages and voice input, with both tests answered by the gateway](docs/hero.png)

Route BB's background helper tasks — **Voice input**, **Thread titles**, and **Commit messages** — through a central AI gateway using virtual API keys, with zero host-local upstream OAuth tokens and zero external system binaries.

When coding agents (`Codex`, `Claude Code`, `Antigravity` ACP, etc.) connect through a self-hosted or managed AI gateway (`OmniRoute`, `LiteLLM`, `OpenRouter`, `New-API / One-API`, `Bifrost`) instead of storing raw subscription OAuth tokens in `~/.codex/auth.json`, BB's built-in `provider-codex` helper service reports `Run 'codex login' on the primary machine to sign in` for voice dictation, thread naming, and commit message drafting.

**AI Gateway Services** (`pluginId: "ai-gateway-services"`) bridges all three tasks natively via BB's `experimental_aiServices` contract — companion to [`bb-plugin-ai-gateway-usage`](https://github.com/arzner/bb-plugin-ai-gateway-usage).

## Highlights

- **All three BB AI tasks in one service (`ai-gateway`)**:
  - **Voice input (`voice`)**: OpenAI-compatible `POST /v1/audio/transcriptions`, including first-class support for `OmniRoute`'s OAuth-backed `codex/transcribe` (`chatgpt.com/backend-api/transcribe` upstream) as well as standard Whisper, GPT-4o Transcribe, Deepgram, and Gemini transcription models.
  - **Thread titles (`thread-title`) & Commit messages (`commit-message`)**: Ultra-fast zero-reasoning completions via `POST /v1/responses` (with automatic fallback to `POST /v1/chat/completions`), defaulting to `codex/gpt-6-luna` → `codex/gpt-5.6-luna` (`reasoning.effort: "none"`, `store: false`) within BB's strict `8 s` task budget.
- **Zero-dependency multi-minute voice dictation (no system `ffmpeg` required)**:
  - Short recordings (`<= 105 s`) stream straight through to the gateway untouched with zero CPU overhead.
  - Long voice notes (`2–10+ minutes`) that would otherwise hit upstream `120 s` (`HTTP 413`) single-clip limits are decoded in-memory by an embedded audio library (libopus as **WebAssembly (WASM)**, AAC and MP3 in TypeScript: `audio/webm` Opus/PCM, `audio/mp4` AAC/Opus, `audio/ogg` Opus, `audio/wav`, `audio/mpeg`, `audio/aac`), split at natural pauses (each cut in the lowest-energy pause `75–110 s` after the previous one, aiming for `95 s`) into `16 kHz` mono `16-bit` WAV segments of at most `110 s`, transcribed with bounded concurrency (`<= 2` in-flight slots + automatic retry on `503`/`429`), and joined cleanly within BB's `70 s` voice timeout.
- **Zero duplicate secret storage**:
  - Supports BB server-side secret settings (`secret: true`) as well as automatic discovery from the BB server environment (`AI_GATEWAY_API_KEY` / `OMNIROUTE_API_KEY`, `AI_GATEWAY_BASE_URL` / `OMNIROUTE_BASE_URL`) or, on Linux and macOS, a mode-`0600` local runtime environment file verified with `lstat`.
- **CLI & settings diagnostics**:
  - `bb ai-gateway-services status` and `bb ai-gateway-services test` for headless verification and declarative provisioning (`bb settings ai-services set voice ai-gateway`).

## Screenshots

From a throwaway bb with a demo gateway (`npm run repo-images`, see [docs/RELEASE.md](docs/RELEASE.md)); the same images are the marketplace gallery (`bbMarketplace.screenshots` in `package.json`).

<table>
  <tr>
    <td><a href="screenshots/ai-services-test.png"><img src="screenshots/ai-services-test.png" width="280" alt="Settings, AI services: AI Gateway for all three tasks, both tests answered"></a><br>Settings → AI services: AI Gateway for every task, tests answered</td>
    <td><a href="screenshots/ai-services-choice.png"><img src="screenshots/ai-services-choice.png" width="280" alt="The service list of a task: bb cloud, AI Gateway and Codex with their state"></a><br>The service list: AI Gateway is ready where Codex needs a login</td>
  </tr>
  <tr>
    <td><a href="screenshots/voice-input.png"><img src="screenshots/voice-input.png" width="280" alt="A new thread's prompt dictated through the gateway"></a><br>Voice input: a prompt dictated through the gateway</td>
    <td><a href="screenshots/plugin-settings.png"><img src="screenshots/plugin-settings.png" width="280" alt="The plugin's settings with a gateway URL and a masked virtual key"></a><br>The plugin's settings: gateway URL, masked virtual key, models</td>
  </tr>
</table>

## Architecture & Design Specification

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the verified BB `0.52.0` `experimental_aiServices` contract, gateway protocol quirks (`OmniRoute v3.8.55+` `codex-stt` form validation, `120 s` PCM ceiling, `2`-slot concurrency guard), embedded WASM silence-splitting pipeline, credential resolution rules, and test strategy.

## Gateway compatibility

The plugin needs these OpenAI-compatible endpoints:

- **Thread titles and commit messages**: `POST /v1/responses` or `POST /v1/chat/completions`
- **Voice input**: `POST /v1/audio/transcriptions`

| Gateway | Thread titles and commit messages | Voice input |
| --- | --- | --- |
| OmniRoute | Tested | Tested |
| LiteLLM, OpenRouter, New-API / One-API, Bifrost | Expected to work, not tested | Requires the endpoint above, not tested |
| CLIProxyAPI | Expected to work, not tested | Not supported: the current version (`v8.1.38`) has no transcription endpoint, and it is not known whether one is planned |

The default models are OmniRoute IDs. For any other gateway, set `textModels` and `voiceModel` to model IDs that it offers.

## Configuration

Select the service per task in **Settings → AI services**, or:

```sh
bb settings ai-services set thread-title ai-gateway
bb settings ai-services set commit-message ai-gateway
bb settings ai-services set voice ai-gateway
```

Plugin settings (**Settings → Installed plugins → AI Gateway Services**, or `bb plugin config ai-gateway-services`):

| Setting | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | empty | OpenAI-compatible API root, e.g. `https://gateway.example.com/v1`. A bare origin gets `/v1` appended. |
| `apiKey` (secret) | empty | Least-privilege virtual API key. Never an admin or master key. |
| `voiceModel` | `codex/transcribe` | Transcription model for voice input. |
| `textModels` | `codex/gpt-6-luna, codex/gpt-5.6-luna` | Models for thread titles and commit messages, tried in order. |
| `textWireApi` | `auto` | `auto` (`/responses`, then `/chat/completions` for the same model when `/responses` is rejected), `responses`, or `chat-completions`. |
| `maxConcurrency` | `2` | Parallel transcription requests (`1` or `2`). |

`baseUrl` and `apiKey` are resolved as a pair from the first complete source, so a key is only ever sent to the URL that came with it:

1. Plugin settings — set both `baseUrl` and `apiKey`, or neither. Setting only one is an error; it is never completed from another source.
2. The BB server environment.
3. `~/.config/bb/omniroute-runtime.env` with the same variable names, accepted only as a regular file — not a symlink — owned by the BB server's user with mode `0600` or `0400` (checked with `lstat` and again on the open descriptor). Not used on Windows (see [Windows](#windows)).

Inside 2 and 3 a complete same-prefix pair wins: `AI_GATEWAY_BASE_URL` + `AI_GATEWAY_API_KEY`, then `OMNIROUTE_BASE_URL` + `OMNIROUTE_API_KEY`. A key without its own URL may only use the single gateway origin the source names (the other prefix's URL, or `GOOGLE_GEMINI_BASE_URL` / `ANTHROPIC_BASE_URL` + `/v1`); several origins are a configuration error. When the source supplies no URL variable at all, `model_providers.omniroute.base_url` from `~/.codex/config.toml` is used; if it supplies URL variables that are all invalid, the source is skipped instead. Unused `AI_GATEWAY_*` / `OMNIROUTE_*` variables are reported as warnings. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) section 5.1.

### Windows

Native Windows is covered by CI (unit tests, type check and the plugin bundle on `windows-latest`), but not yet verified in a real bb there: [#25](https://github.com/arzner/bb-plugin-ai-gateway-services/issues/25). WSL2 is Linux.

| Credential source | Linux, macOS | Windows |
| --- | --- | --- |
| Plugin settings (`baseUrl`, `apiKey`) | yes | yes |
| Environment of the BB server (`AI_GATEWAY_*`, `OMNIROUTE_*`) | yes | yes, with the URL in the environment too |
| `~/.config/bb/omniroute-runtime.env` | yes, mode `0600` or `0400` | never |
| Base URL from `~/.codex/config.toml` | yes, not group- or world-writable | never |

File modes on Windows do not show who has access to a file, so the plugin cannot check these two files and ignores them. When one exists and would have been used, `bb ai-gateway-services status` says so. The plugin log does too, but only when the plugin loads, and so does the error of a failed task when no credentials were found and no setting is invalid (an invalid setting is reported instead).

Text completions try `textModels` in order. The time left in BB's `8 s` budget, counted from when BB calls the service (including reading the configuration), is split evenly between the models still to try. The next model is tried after a timeout, `404`, `408`, `429`, `5xx`, an empty, failed, truncated (`finish_reason: length`), unfinished (no `response.completed` / `[DONE]`) or interrupted reply, or a `400`/`422` about the model or a model-dependent parameter (decided by the error's `code`/`param`, then by a narrow message check). Authentication errors (`401`/`403`), redirects, other request errors such as `413`, content-filtered prompts (`error.code: content_filter`) and replies (`finish_reason: content_filter`), and connection failures stop immediately. In `auto` mode the same model is first retried on the other endpoint when `/responses` (or `/chat/completions`) is rejected with `400`, `404`, `405`, `415`, `422` or `501`; if the other endpoint is merely unavailable (`404`/`405`/`501`), the first failure still decides, and when both endpoints are unavailable at the endpoint level only a `404` moves on to the next model (an error whose `code`/`param` names the model is judged as a model failure). A model whose `/responses` endpoint is missing is remembered and asked on `/chat/completions` first. The key is redacted from every error message and reply.

Voice input sends `POST {baseUrl}/audio/transcriptions` with `voiceModel`, within BB's `70 s` budget counted from when BB calls the service:

- `codex/*` and `cx/*` transcribe models (OmniRoute's `codex-stt`) get only `file`, `model` and `response_format=json`. Other models also get BB's vocabulary hint as `prompt`. A `400` that says the gateway does not take a `prompt` field at all (an unsupported-field `code` for `prompt`, or such a message without a specific `code`) is retried without it and remembered for that gateway and model; any other `400` about the prompt, including structured value errors (`code: "invalid_value"`, length limits), drops the hint for the rest of that dictation only, and an error whose `param` names another field is not about the prompt.
- The file goes out under the MIME type and extension of the container its bytes show (a WAV that BB labels `audio/webm` is sent as `audio/wav`); a matching type keeps its parameters. WebM and Matroska labels are kept for either EBML DocType (Chrome labels its DocType-`matroska` PCM recordings `audio/webm`); a label from another family becomes `audio/webm` or `audio/x-matroska` (`.mka`) as the DocType says.
- A recording goes whole in one request, untouched, when its container or packets show it is at most `105 s` long, or when its length is unknown but the file is at most `380 KiB`. Longer or larger recordings, and any whole recording the gateway rejects with `413` or cannot decode (an OmniRoute host without FFmpeg answers `503 "Codex transcription requires FFmpeg"`), are decoded inside the plugin, split at pauses into WAV chunks of at most `110 s` (silent chunks are skipped), transcribed and joined in order. A recording the plugin cannot decode (for example Ogg Vorbis, or a WAV file with several `data` chunks) is not sent: nothing proves it is under the gateway's `120 s` limit and it could not be split, and the error says so. Once such a gateway accepted the converted WAV, later short dictations go to it as WAV directly for the rest of the process (per gateway and model). See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) sections 3.1 and 4.
- At most `maxConcurrency` requests are in flight across all dictations; a changed setting applies at once to queued requests too. The time left is checked again when a request gets its slot. `429`, `502`, `503`, `504` and connection failures are retried up to four times with exponential backoff and jitter (`Retry-After` is honored); a retry that cannot finish before the deadline is not started. `401`/`403` (decided on the status line), redirects and other errors stop at once, and one failed chunk cancels the others, queued or in flight. A `200` reply must be JSON with `text` (an `error` envelope fails) or `text/plain`; anything else, such as an HTML sign-in page, is an error.
- Errors are shown in BB's composer banner, which keeps the recording for Retry and Download. The key is redacted from every message and transcript.

## CLI

```sh
bb ai-gateway-services status [--json]                            # resolved values and their sources (never the key)
bb ai-gateway-services test --task complete [--prompt "..."] [--json]  # one real request with BB's time budget
bb ai-gateway-services test --task voice [--json]                    # transcribe a 1.5 s WAV generated in memory
bb ai-gateway-services test --task all [--json]                      # both; exits non-zero if either fails
```

The voice test recording is a chime without speech, so an empty transcript is a pass.

## Development

```sh
npm ci
npm test && npm run typecheck && npm run build
bb plugin publish --check
npm run livecheck
```

Tests run against a local fake HTTP gateway and the SDK's fake plugin host; no real gateway is needed.

`npm run livecheck` installs the plugin into a throwaway bb the way a git install does (a clean `git archive HEAD` plus `npm install --omit=dev --omit=optional --ignore-scripts`; `bb-app` of the version in `engines.bb`, ports `39926`/`39927`, its own data directory and HOME), selects `ai-gateway` for all three tasks and runs them through bb's own CLI (`bb voice transcribe`, `bb thread spawn`, `bb environment commit`, `bb settings ai-services test`) against a local OmniRoute mock: every recording format short and 5 minutes long, gateway errors, bb's time budgets and a key-leak scan. CI runs it on every pull request. `--mode live --env-file <file>` checks a real gateway instead. See [docs/LIVECHECK.md](docs/LIVECHECK.md).

The screenshots and repository images come from that throwaway bb: `npm run livecheck -- --keep`, then `npm run repo-images` ([docs/RELEASE.md](docs/RELEASE.md#screenshots-and-repository-images)).

Releases: [CHANGELOG.md](CHANGELOG.md) and [docs/RELEASE.md](docs/RELEASE.md). A version that reaches `main` is tagged `vX.Y.Z` with a GitHub release.
