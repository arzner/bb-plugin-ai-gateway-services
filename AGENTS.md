# Agent instructions for bb-plugin-ai-gateway-services

A BB plugin (`AI Gateway Services`, plugin ID `ai-gateway-services`) that routes
BB's background helper tasks — **Voice input** (`voice`), **Thread titles**
(`thread-title`), and **Commit messages** (`commit-message`) — through an AI
gateway (`OmniRoute`, `LiteLLM`, `OpenRouter`, `New-API / One-API`, `Bifrost`)
using key-scoped virtual API keys instead of host-local upstream OAuth tokens.
Read `README.md` and `docs/ARCHITECTURE.md` for the full specification.

## Language and privacy

- Everything in the repository and on GitHub is strictly English-only: code,
  comments, tests, commit messages, branch names, GitHub issues, pull requests,
  `README.md`, `PLUGIN_OVERVIEW.md`, and `docs/`. Never add `.ru.md` files or
  bilingual sections.
- Never commit private/internal hostnames, private IP addresses, real API keys,
  e-mail addresses, or machine-specific paths. Use neutral examples such as
  `https://gateway.example.com` and `sk-***`.

## Work items

- Open work lives in GitHub issues of `arzner/bb-plugin-ai-gateway-services`
  (`gh issue list`). A thread takes one issue; start by reading it and the
  issues it links.
- Something found on the way that is out of scope becomes a new issue, not an
  extra change in the current pull request.
- The pull request says `Closes #N`. An issue that needs a person (for example,
  a repository setting) is never closed by an agent.

## Git and pull requests

- One task = one branch = one pull request. Branch names: `feat/…`, `fix/…`,
  `release/…`. Rename the branch before the first commit.
- The maintainer squash-merges. Never merge unless the maintainer says so in
  the thread; never push to `main`.
- No AI attribution anywhere: no `Co-Authored-By` trailers, no "Generated
  with …" lines, no session links in commits, pull requests or comments.
- Never commit `node_modules/`, `dist/` or sandbox dotfiles that may appear in
  the worktree (`.bashrc`, `.profile`, `.zshrc`, `.zprofile`, `.gitconfig`,
  `.gitmodules`, `.mcp.json`, `.ripgreprc`, `.claude/`, `.idea/`, `.vscode/`).
  Stage files by path, not with `git add -A`.

## Security and runtime invariants

- Never require or store gateway admin, master, or `manage` credentials on
  client BB machines. Operate strictly with least-privilege virtual API keys.
- Keep configured credentials in BB server-side secret settings
  (`secret: true`) and check any optional local key-file readers with `lstat`
  (reject symlinks and files permissive beyond `0600`). On Windows mode bits
  prove nothing: never use such a file there, and never relax the check.
- Zero external host binary dependencies: multi-minute voice chunking and
  silence detection must run entirely inside the plugin via embedded
  WebAssembly (WASM) audio decoding — never require system `ffmpeg`.
- Parse external HTTP responses and persisted inputs at the boundary with Zod
  schemas and explicit timeouts respecting BB's task budgets (`8000 ms` for
  text tasks, `70000 ms` for voice).

## Checks

```sh
npm test && npm run typecheck && npm run build
node scripts/bundle-inventory.mjs dist/server.js.map --check THIRD_PARTY_NOTICES.md
bb plugin publish --check
npm run livecheck
```

`npm run livecheck` installs the plugin into a throwaway bb (ports
`39926`/`39927`, own data directory and HOME) and runs voice, thread titles
and commit messages through it against a mock gateway; see
`docs/LIVECHECK.md`. Before a pull request that changes how the plugin talks
to a gateway, also run the live mode against the real gateway
(`--mode live --env-file <0600 file>`, `--long-voice` for the 5-minute
recording) and put only a sanitized summary in the pull request.

CI (`.github/workflows/ci.yml`) is the gate on every pull request: job
`check` (tests with `BB_PERF_STRICT=1`), job `windows` (tests, typecheck and
build on `windows-latest`), and job `livecheck` (mock mode, read-only);
`livecheck-comment` keeps one pull-request comment with its
report without running the pull request's code. A version that reaches
`main` is tagged `vX.Y.Z` on the tested commit with a GitHub release from
`CHANGELOG.md` (`docs/RELEASE.md`).

## Test determinism

The suite must pass on a machine under heavy load, without weakening what a
test proves.

- Synchronise on events, never on sleeps: use `omni.until(...)`, the `gate` and
  `onStart` options of `fakeOmniRoute`, or explicit promises. Every dictation a
  test starts is awaited (or its rejection asserted) before the fake gateway
  closes.
- Tests about deadlines and budgets move time by hand (`useFakeTime()` in
  `tests/helpers/fake-time.ts`, or an injected `now`) instead of racing the
  real clock. Tests not about a budget pass a budget a loaded machine cannot
  exhaust.
- Bounds that measure speed go through `perfLimit()` in
  `tests/helpers/perf.ts`: tight only with `BB_PERF_STRICT=1`, otherwise
  loose or off. Measure work in the thread's CPU time
  (`process.threadCpuUsage()`), not wall-clock time, where you can: load
  cannot stretch it, so the tight bound holds on a busy CI machine too (see
  `tests/audio/pipeline.test.ts`). Bounds of the form "must not wait for X"
  use a long X and `PROMPT_MS`.
- A fake that listens on fixed ports takes them from `freePortPair()` in
  `tests/helpers/ports.ts` (outside the kernel's ephemeral range, reserved
  with pid lock files shared by all of this user's vitest runs, checked by
  binding; release with `releasePortPair()`), never from `listen(0)`
  followed by a close. A lock is never removed by another process, even a
  dead owner's. A start that still loses a port race is retried once
  on a new pair (`onFreshPair()` in `tests/livecheck/lifecycle.test.ts`).
- A test is skipped on Windows only when it is about POSIX semantics (modes,
  symlinks, signals, process groups), with `posixIt(reason)` from
  `tests/helpers/platform.ts`. Windows behaviour is tested on every OS with an
  injected `platform`.
- `testTimeout` and `hookTimeout` (60 s) only detect hangs.

## Never touch the bb you work in

The bb that runs this agent listens on port `38886`. Do not install, reload or
configure the plugin there and do not point tools at it. Validate with unit
tests, `bb plugin build`, or `npm run livecheck`, which starts a throwaway bb
on a separate port with its own data directory and refuses `38886`/`38887`.
