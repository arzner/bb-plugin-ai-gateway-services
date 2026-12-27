# Changelog

Each release notes the bb version it was checked against.

## Unreleased

- **Native Windows: local credential files are never used** (#24). File modes there do not show who has access, so `~/.config/bb/omniroute-runtime.env` and `~/.codex/config.toml` cannot be checked. The runtime env file was always rejected, with advice that cannot help (`run chmod 600 on it`); `config.toml` was rejected as group- or world-writable, or accepted when read-only. Now an existing file that would have been used is ignored with the reason and what to do instead: the plugin settings, or `AI_GATEWAY_BASE_URL` and `AI_GATEWAY_API_KEY` in the environment of the bb server. The description of the `baseUrl` setting and the error for a half-set pair do not offer local files there either. Linux and macOS behave as before.
- **CI on Windows** (#24): the job `windows` runs the unit tests, the type check and the plugin build on `windows-latest`, and a release waits for it. Native Windows is not yet verified in a real bb (#25); the README and `docs/ARCHITECTURE.md` section 5.2 describe what works there.
- `scripts/bundle-inventory.mjs` attributes bundled code to the package after the last path segment that is exactly `node_modules`, so a nested dependency is listed as its own package instead of counting as its parent; `--check` without a notices file now fails instead of only printing the inventory. The current bundle lists the same 12 packages.
- **CI fails when the targeted bb version cannot be determined** (#27): the jobs that install `bb-app` check that `engines.bb` gives an `X.Y.Z` version first. Without one, npm would have installed the latest bb and CI would have stayed green.

## 0.1.2 (bb 0.52.0)

Fixes installing the plugin from git; the bundled code is unchanged
(`dist/server.js` is byte-for-byte the same as in 0.1.1).

- **Fixed: installing from git** (#17). `bb plugin install git:...` failed
  with `Could not resolve "@ts-audio/wav"` (and `flac`, `ogg`, `opus`,
  `vorbis`): bb's git install runs `npm install --omit=dev --omit=optional
  --ignore-scripts`, and these packages were only optional dependencies of
  `@ts-audio/core`, whose code imports them. They are now direct
  dependencies, pinned to `0.3.0` like the other `@ts-audio` packages.
  Ogg/Vorbis stays unsupported.
- **The live check installs the plugin like a git install** (#17): from a
  clean `git archive HEAD` with `.npmrc`/`.yarnrc`/`.yarnrc.yml` removed and
  bb's own `npm install --omit=dev --omit=optional --ignore-scripts --no-audit
  --no-fund`, instead of from the checkout with its full `node_modules`, so CI
  fails on a dependency that a git install would miss
  ([docs/LIVECHECK.md](docs/LIVECHECK.md)).

## 0.1.1 (bb 0.52.0)

Images for the marketplace listing and the repository page; the plugin's
code is unchanged.

- **Marketplace screenshots** (#15): four 1440×900 screens in `screenshots/`
  (`bbMarketplace.screenshots`): Settings → AI services with AI Gateway for
  all three tasks and both tests answered, the service list of a task, a
  prompt dictated through the plugin, and the plugin's settings with
  `https://gateway.example.com/v1` and a masked key.
- **Repository images** (#15): `docs/hero.png` at the top of the README, a
  "Screenshots" section, and `docs/social-preview.png` (1280×640) for the
  GitHub social preview.
- **`npm run repo-images`** (#15, [docs/RELEASE.md](docs/RELEASE.md)) captures
  all of them with headless Chrome from the throwaway bb of
  `npm run livecheck -- --keep`, through a local demo gateway with fixed
  replies. It writes only to the bb that `--keep` identified in its `0600`
  marker `livecheck-report/kept-bb.json` (a random nonce in the name of its
  only project, the data directory's port and host id), refuses ports
  38885-38887, and the bb CLI and Chrome (as its only proxy, WebSockets and
  loopback included) reach bb only through a loopback proxy to that port that
  refuses every redirect. The bb CLI and Chrome run with an allow-listed
  environment and an empty HOME; remote-browser variables
  (`SELENIUM_REMOTE_URL`, ...) are refused. A text preflight just before and after each capture (title, text,
  input values, placeholders, `title`/`alt`/`aria-label`) fails the image when
  it holds the machine's or user's name, the home directory, the git
  identity, a temporary path, a local address or the key (complete values of
  at least 4 characters only); every final PNG is still inspected by eye
  before a release. `playwright-core` is a development
  dependency only; it is not in the plugin bundle.

## 0.1.0 (bb 0.52.0)

First release: one AI service, `ai-gateway`, for bb's voice input, thread
titles and commit messages, through an OpenAI-compatible AI gateway with a
least-privilege virtual API key.

- **Thread titles and commit messages** (#1) through `POST /v1/responses`
  (JSON or SSE) or `POST /v1/chat/completions`, with `reasoning.effort: "none"`
  and `store: false`, trying `codex/gpt-6-luna` then `codex/gpt-5.6-luna`
  (setting `textModels`) within bb's 8-second budget. The next model is tried
  after a timeout, `404`, `429`, `5xx`, an empty, truncated or unfinished
  reply, or a model-specific `400`; authentication errors and redirects stop
  at once.
- **Credentials** (#1) from the secret settings `baseUrl` + `apiKey`, the bb
  server environment (`AI_GATEWAY_*`, `OMNIROUTE_*`), or an owner-only
  `~/.config/bb/omniroute-runtime.env` (checked with `lstat` and on the open
  descriptor), always as a URL and key pair from one source. A refused runtime
  env file (mode `0644`, a symlink) is named in the error bb shows for a failed
  task, not only in `status` (#4).
- **CLI** (#1): `bb ai-gateway-services status [--json]` and
  `bb ai-gateway-services test --task complete|voice|all [--json]`.
- **Voice input** (#2) through `POST /v1/audio/transcriptions` with
  `codex/transcribe` (setting `voiceModel`), following OmniRoute's codex-stt
  rules (only `file`, `model`, `response_format` for `codex/*` and `cx/*`).
  Recordings of at most 105 s go whole and untouched. Longer ones, and any the
  gateway rejects with `413`, are split and transcribed with at most two
  requests in flight and joined in order, within bb's 70-second budget. `429`,
  `502`, `503` (busy) and `504` are retried with backoff, honoring
  `Retry-After`.
- **Embedded audio decoding** (#3), no ffmpeg on any host: libopus as
  WebAssembly, AAC and MP3 in TypeScript, for WebM, MP4, Ogg, WAV, MP3 and ADTS
  recordings, split in pauses into 16 kHz WAV chunks of at most 110 s.
- **WAV with a stale header** (#8): a WAV file whose header undercounts its
  samples (a writer that was killed) is read to its end and sent as fresh WAV
  chunks instead of losing the tail.
- **Gateways without FFmpeg** (#11): when OmniRoute answers a compressed
  recording with `503 Codex transcription requires FFmpeg` (or another
  format refusal), the plugin sends WAV it decoded itself instead of retrying,
  and sends later short dictations to that gateway and model as WAV directly.
- **Deterministic tests** (#10): the suite passes on a heavily loaded machine;
  speed bounds are strict only with `BB_PERF_STRICT=1`, which CI sets.
- **Live check** (#4, `npm run livecheck`, [docs/LIVECHECK.md](docs/LIVECHECK.md)):
  the plugin in a throwaway bb 0.52.0 against an OmniRoute mock, with bb's own
  CLI paths for all three tasks, 5-minute recordings in seven formats, gateway
  errors (including a gateway without FFmpeg), budgets and a key-leak scan.
  Runs in CI as a gate and keeps a pull-request comment; a live mode checks a
  real gateway through a local recording proxy.
- Releases are tagged `vX.Y.Z` on merge to `main` ([docs/RELEASE.md](docs/RELEASE.md)).
