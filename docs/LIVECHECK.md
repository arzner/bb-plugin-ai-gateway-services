# Live check

`npm run livecheck` checks the plugin inside a running bb: it installs the
plugin into a throwaway bb the way `bb plugin install git:...` prepares it
(see [Install like a git install](#install-like-a-git-install)), selects the `ai-gateway`
service for all three tasks and makes bb run voice input, thread titles and
commit messages through it. Unit tests (`npm test`) prove the plugin's parts;
the live check proves the plugin works in bb, through bb's own code paths and
time budgets.

CI runs it in mock mode on every pull request and push to `main` (job
`livecheck`, read-only, uploads the report as an artifact); job
`livecheck-comment` posts that report as one pull-request comment without
checking out or running the pull request's code. The live check is not
ported to Windows: it relies on file modes, signals and process groups. Run the live mode yourself
before opening a pull request that changes how the plugin talks to a gateway.

## Usage

```sh
npm run livecheck                                   # mock gateway (CI)
npm run livecheck -- --mode live --env-file <file>  # the real gateway, short calls
npm run livecheck -- --mode live --env-file <file> --long-voice
```

| Option | Meaning |
| --- | --- |
| `--mode mock\|live` | `mock` (default): a local OmniRoute mock. `live`: the real gateway. |
| `--env-file <path>` | Live mode: a dotenv file with the gateway URL and key (`AI_GATEWAY_BASE_URL` + `AI_GATEWAY_API_KEY`, `OMNIROUTE_*`, or the plugin's other URL rules). Same checks as the plugin's runtime env file: a regular file owned by you with mode `0600` or `0400`, not a symlink. Without it, `AI_GATEWAY_*` and `OMNIROUTE_*` from your environment are used. |
| `--long-voice` | Live mode: also send one 5-minute recording (4 chunks). |
| `--port <n>` | Server port of the throwaway bb (default `39926`; the host daemon gets the next port). |
| `--bb-version <v>` | bb version to run (default: `engines.bb` in `package.json`). |
| `--bb-app <dir>` | Use this unpacked `bb-app` package instead of downloading one. |
| `--out <dir>` | Report directory (default `livecheck-report`). |
| `--keep` | Mock mode: leave the throwaway bb running (the command to stop it is printed); its shutdown output is then not scanned for keys. Once bb has started, holds its demo project and still serves at the end, it also writes `<out>/kept-bb.json` atomically (mode `0600`: port, work and data directories, and a random nonce that is also in the demo project's name `livecheck-demo-<nonce>`), from which `npm run repo-images` recognises this bb; a run that fails before stops its bb and leaves an earlier marker as it was ([RELEASE.md](RELEASE.md#screenshots-and-repository-images)). |
| `--start-timeout <s>` | How long bb may take to answer after the launch (default `120`). |

Exit code `0`: every check passed. `1`: a check failed or something could
not be checked. Both write `report.md` (the pull request summary) and
`report.json` (every check with its timing, the gateway's request counts);
a failed run also writes `bb-log-tail.txt`, the end of bb's logs with keys
and the machine name redacted.

It needs Node 24, npm (to download `bb-app` the first time) and real loopback
sockets, so run it outside a command sandbox.

## Isolation

The live check never touches the bb you work in.

- Ports: the throwaway bb listens on `39926` (host daemon `39927`), so it can
  run at the same time as the live checks of `bb-plugin-i18n`
  (`39886`/`39887`, `39890`) and `bb-plugin-ai-gateway-usage`
  (`39906`/`39907`). Ports `38886`
  and `38887` (the working bb) are refused, also through `--port`, and a busy
  port stops the run with a hint to pass `--port`. "Busy" is checked by
  binding both ports, not by connecting. On Linux a connection whose local
  end holds a port (the kernel may hand out any port of its ephemeral range,
  which includes `39926` there, to an outgoing connection) accepts nothing,
  yet would make bb's own listen fail; the bind check catches it. On macOS
  such a connection does not block the listen, and the check passes.
- bb itself: `bb-app` of the targeted version is taken from the global npm
  install when the versions match, else downloaded once into
  `~/.cache/bb-plugin-ai-gateway-services/bb-app-<version>`. npm runs with the
  same allow-listed environment (no `npm_config_*` of this machine), its own
  HOME and npm cache inside that directory, user and global config files
  (`npm_config_userconfig`, `npm_config_globalconfig`) that the run writes
  empty, so neither the real `~/.npmrc` nor npm's installation-wide
  `etc/npmrc` applies, a working directory there with its own `package.json`
  and empty `.npmrc`, so no project `.npmrc` above it applies, and piped
  output, in its own process group
  owned by the run: teardown stops it, and anything it started, like every
  bb CLI call in flight. bb runs with
  `--bundled --no-in-app-updates` and a temporary data directory.
- Environment: every bb process gets an allow-list of variables (`PATH`,
  locale, `TMPDIR`, ...): no `BB_*`, no provider or gateway keys, no `XDG_*`,
  no `GIT_*`, no `SSH_AUTH_SOCK`. `PATH` loses every directory inside the real
  `~/.bb`. `HOME` and the XDG directories point at a temporary home with its
  own `.gitconfig`, so the plugin cannot read a real
  `~/.config/bb/omniroute-runtime.env` or `~/.codex/config.toml`.
- Network: the live check refuses to run with `NODE_USE_ENV_PROXY` or Node's
  `--use-env-proxy` option (on the command line or in `NODE_OPTIONS`), which
  would send Node's own requests through a proxy, and removes `HTTP_PROXY`,
  `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` (any case) before anything else
  runs (`tools/livecheck/network-env.ts`, shared with `npm run repo-images`).
  Its readiness probes and the live mode's recording proxy use explicit
  direct agents, never the global agent or `fetch()`.
- Live mode passes exactly two variables to the throwaway bb server:
  `AI_GATEWAY_BASE_URL` (a local recording proxy) and `AI_GATEWAY_API_KEY`.
  The proxy forwards only the three gateway endpoints, only with that key,
  never follows redirects, and keeps the real URL inside the live check
  process. The report never contains the key, the gateway's URL or host name.
- Cleanup: the run owns the throwaway bb from the moment its work directory
  exists, before bb starts. bb (its whole process group) is stopped on every
  exit path: a failed or timed-out start, a failed check, a failed leak scan
  or log copy, a report that cannot be written, and `SIGINT`/`SIGTERM`/
  `SIGHUP` while waiting for bb or during the npm download of bb-app. The
  temporary home is always deleted, the rest once bb has stopped; a run
  directory that is left over (bb did not stop, or deleting failed) fails the
  run and is named in the report. `tests/livecheck/lifecycle.test.ts` proves
  it with a fake bb-app and a fake npm: no process is left in any of these
  cases.

## Install like a git install

A git install (`bb plugin install git:...`, bb 0.52.0) clones the
repository, deletes `.npmrc`, `.yarnrc` and `.yarnrc.yml`, runs
`npm install --ignore-scripts --omit=dev --omit=optional --no-audit --no-fund`
and builds the bundle from what that installed. A checkout with a full
`node_modules` hides a package that only arrives as an optional dependency
(issue #17), so the live check never installs the checkout itself.
`tools/livecheck/git-install.ts` prepares the copy instead:

1. `git archive HEAD`, unpacked into `<run>/plugin`: the committed tree only,
   no `node_modules`, no `dist`, no uncommitted change.
2. `.npmrc`, `.yarnrc` and `.yarnrc.yml` removed.
3. `npm install --prefix <run>/plugin` with bb's flags, with the same
   environment (private HOME, cache and empty config files) and working
   directory as the bb-app download.

The throwaway bb then installs that directory (`bb plugin install <copy>`),
so its bundle build fails exactly where a git install would. Commit your
changes before a run: uncommitted changes are not in the copy, and the
report lists that under "Notes". With `--keep`, the copy stays in the run
directory next to the kept bb. `tests/livecheck/git-install.test.ts` proves
the preparation, including that the real npm leaves out an optional-only
package.

## What it checks

| Area | Checks |
| --- | --- |
| Setup | `bb plugin install <copy>` of a git-install copy of `HEAD`; `bb settings ai-services set voice\|thread-title\|commit-message ai-gateway --plugin ai-gateway-services`; a demo git project with a `project-checkout` environment. |
| Credentials | Mock: `~/.config/bb/omniroute-runtime.env` with mode `0600` is used (`status` and a transcription with its key); mode `0644` and a symlink to a `0600` file are refused, and both `status` and the error of `bb voice transcribe` say why; then the secret settings `baseUrl` + `apiKey` (`bb plugin config ... set`), stored as `{ set: true }`. Live: the two server variables. |
| CLI | `bb ai-gateway-services status [--json]` and `test --task all --json`. |
| Voice | `bb voice transcribe <file> --type <mime>`: every short fixture of `tests/fixtures` (WebM/Opus, WebM/PCM, MP4/Opus, Ogg/Opus, fragmented MP4/AAC, M4A/AAC, ADTS AAC, MP3, WAV) is sent whole; Ogg/Vorbis is refused before any request with a clear message. 5-minute recordings in WebM/Opus, Ogg/Opus, fragmented MP4/AAC, M4A/AAC, WAV, MP3 and ADTS AAC, built in memory from the fixtures' packets on a known schedule of pauses: every chunk is a WAV of at most 110 s, the chunks cover the whole recording, every cut is in a pause, and the transcript is in order although the mock answers the first chunk last. Live: four short formats, and one 5-minute WebM/Opus recording with `--long-voice`. |
| Text | `bb settings ai-services test thread-title\|commit-message` (bb's sample prompts and bb's own duration); the title bb gives a new thread (`bb thread spawn` without `--title`); the message of a real commit (`bb environment commit`), checked in `git log`. Mock: also with the first text model hanging, so the second one answers. The gateway must see `stream: false`, `store: false` and `reasoning.effort: "none"`. |
| Resilience | Mock: a `413` on a whole recording (split and retried as WAV), `429` with `Retry-After: 1` (retried after a second), `503 busy` while another client holds a slot during a 5-minute recording (retried), a gateway without FFmpeg (`503 Codex transcription requires FFmpeg` for WebM, Ogg and MP4; the plugin must send WAV instead and not retry that answer; issue #11), and never more than 2 transcription requests open at once. |
| Keys | After bb has stopped (so its shutdown output counts) and before anything is deleted: no key, as is, JSON-escaped, URL-encoded (also strict RFC 3986) or form-encoded (`+` for a space, `%7E`), in upper- or lower-case hex, in any file of the run (data directory, temporary HOME, bb's logs, the plugin copy, the demo repository, the recordings), any CLI output (status, settings, `bb plugin config`, `bb plugin logs`, ...), the gateway's request log, or the report. A directory or file that cannot be read, or a collection command that fails, fails the check: it never calls unread data clean. The one exception, in mock mode only, is exactly bb's store file for the secret setting, `<data>/plugins/ai-gateway-services/secrets/apiKey`: a regular file (not a symlink) with mode exactly `0600` that may hold the settings key and nothing else. Live mode exempts nothing and refuses a key shorter than 8 characters, which the scan could not find reliably. |

The new thread for the title check uses the `pi` provider with an explicit
model: bb names the thread while it prepares it. The check refuses to run when
a `pi` binary is on the throwaway bb's `PATH`, and passes only when the thread
then fails to start, which proves that no agent ran.

The 5-minute recordings prove the join: the mock answers `chunk-001.wav` only
after a later chunk was answered (not held when a later chunk was answered
before it arrived, for example after a `503` retry), the check requires that, and the transcript
must still list the chunks in order. The uploads the gateway decoded must be
WAV chunks `chunk-001` ... `chunk-N`, each at most 110 s, together exactly the
recording (live mode checks the same from the proxy's records).

### Budgets

A task fails when it uses more than 80 % of bb's budget (`8000 ms` for text,
`70000 ms` for voice; `AI_TASK_TIMEOUT_MS` in bb 0.52.0). What is measured:

- `bb settings ai-services test`: bb's own task duration (`durationMs`).
- Voice: the wall time of `bb voice transcribe`, CLI start-up and upload
  included, so an upper bound.
- New thread title and real commit: observed at the gateway, from the first
  request of the task to the answer, and shown without a gate: the work bb
  does before the first request and after the answer is not in it. bb's own
  task time for the same code path is gated by the `ai-services test` rows.

### The mock gateway

`tools/livecheck/gateway.ts` listens on a random free port and reproduces
OmniRoute's behaviour: only `file`, `model` and `response_format` for
`codex/*` transcription models (`400` otherwise), every upload decoded with
the plugin's own decoder and `413` above 120 s, `503 Codex transcription is
busy` above 2 transcriptions in flight, SSE replies on `/v1/responses`,
injected `413`/`429` replies, text models that hang until the client gives
up, and on demand a host without FFmpeg that answers every upload that is not
WAV with `503 Codex transcription requires FFmpeg`. Voice replies describe what arrived, e.g. `[chunk-002.wav 90.75s]`, so the
transcript bb returns shows the cuts and their order. Anything unexpected
(an unknown key, extra fields, undecodable audio) fails the run.

## When it fails

Read `report.md` first: each failed row says what was expected. Then:

- A port is busy: a throwaway bb from an earlier run may still be running;
  stop it (the command is printed when `--keep` was used) or pass `--port`.
- `bb-log-tail.txt` has the end of bb's server, host daemon and plugin logs.
- On a heavily loaded machine bb may restart its server; the run waits for it
  and retries the command once, and the report lists that under "Notes".
  Timings from such a run are not meaningful.
- In CI, the `livecheck` artifact holds the report and the log tail.

The live mode found that a gateway without FFmpeg refuses compressed audio
(`503 Codex transcription requires FFmpeg`), issue #11. The mock scenario
"Gateway without FFmpeg" keeps the plugin's WAV fallback for it working; in
live mode, the first compressed recording on such a gateway may get that `503`
once before the plugin sends WAV.
