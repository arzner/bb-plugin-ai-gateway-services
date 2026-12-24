# Releasing

A release is a version in `package.json` that reaches `main`. The `release`
job of `.github/workflows/ci.yml` then tags the merge commit `vX.Y.Z` and
publishes a GitHub release whose notes are the version's `CHANGELOG.md`
section. The bb marketplace lists the plugin from these tags.

## In the release pull request

1. Branch `release/X.Y.Z` (or ship the version bump with the feature pull
   request that completes a milestone).
2. `package.json`: set `version`. Raise `engines.bb` only when the plugin needs
   a newer bb; the live check runs the bb version named there.
3. `CHANGELOG.md`: a new section on top, `## X.Y.Z (bb A.B.C)`, where `A.B.C`
   is the bb version the release was checked against. The release job copies
   this section, up to the next `## `, into the GitHub release.
4. Run every check:

   ```sh
   npm test && npm run typecheck && npm run build
   node scripts/bundle-inventory.mjs dist/server.js.map --check THIRD_PARTY_NOTICES.md
   bb plugin publish --check
   npm run livecheck
   npm run livecheck -- --mode live --env-file <0600 file with the gateway URL and key> --long-voice
   ```

   The live mode talks to a real gateway with a least-privilege virtual key;
   see [LIVECHECK.md](LIVECHECK.md). Put only a sanitized summary of its
   `report.md` into the pull request: no URLs, host names or keys (the report
   contains none, but check before pasting).
5. CI must be green: `check`, `windows` and `livecheck`; `livecheck-comment`
   keeps a comment with the mock report on the pull request.

## Screenshots and repository images

The marketplace gallery (`screenshots/`, listed in `bbMarketplace.screenshots`
of `package.json`; the marketplace reads them from the latest release only),
`docs/hero.png` (README header) and `docs/social-preview.png` (1280×640, the
maintainer uploads it under the repository's Settings → Social preview) come
from the throwaway bb of the live check, never from any other bb:

```sh
npm run livecheck -- --keep   # leaves a throwaway bb on port 39926 and livecheck-report/kept-bb.json
npm run repo-images           # captures all six images from it
# then stop that bb with the command the live check printed
```

`tools/repo-images.ts` runs headless Chrome (`/usr/bin/google-chrome`, or
`--chrome <path>` / `CHROME_PATH`) through `playwright-core`, a development
dependency only.

- **Which bb.** Once the throwaway bb has started, holds its demo project and
  is still serving when the live check ends (launcher running, the pid in
  `bb-app-runtime.json` alive, the server answering), `--keep` writes `livecheck-report/kept-bb.json` (mode `0600`, written to a
  new file and renamed into place, never through an existing file or
  symlink): the bb's port, its work and data directories and a random nonce,
  which is also in the name of the demo project (`livecheck-demo-<nonce>`). A
  run that fails before that (a busy port, a start timeout, a bb that died)
  stops its bb and leaves an earlier marker as it was. The script reads the marker (a regular
  file owned by you, mode `0600`), checks that the data directory's
  `bb-app-runtime.json` names the same port with a running pid, and refuses
  ports 38885-38887. Before anything that writes, the bb must list exactly
  one project, the demo project of that nonce at the marker's demo
  directory, and the data directory's `host-id` must be among its machines.
  Only that project's threads are archived. `--base` is optional and must
  name the same bb.
- **No other destination.** The script's own HTTP call (a preflight of `/`)
  never follows a redirect and refuses one. The bb CLI (as its server) and
  Chrome (as its only proxy: `--proxy-server` with `<-loopback>`, so loopback
  and WebSockets go through it too) reach bb only through a loopback guard
  proxy. It forwards to that one port only, answers any other destination
  (another port or host, a `CONNECT` elsewhere) with `403`, and every redirect
  (and any upgrade that is not a `101`) with `502`. Chrome's contexts block
  service workers and abort any other origin before it reaches the network.
- **Isolation.** The bb CLI and Chrome run with an allow-listed environment
  and the run's own empty HOME. The script refuses to run when a variable
  would make Playwright use a remote browser (`SELENIUM_REMOTE_URL`,
  `PW_TEST_CONNECT_*`, `PLAYWRIGHT_SERVICE_*`, ...), `NODE_USE_ENV_PROXY` or
  Node's `--use-env-proxy` option (command line or `NODE_OPTIONS`), and
  removes them, and `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and
  `NO_PROXY` (any case), before it loads Playwright or makes a request. Its
  own connections use explicit direct agents, never the global agent or
  `fetch()`. The run owns its cleanup and its signals (Playwright's
  own handlers are off): helper processes (killed by process group, also on
  a timeout), Chrome, the proxy, the demo gateway and the temporary directory
  end on every exit path, `SIGINT`, `SIGTERM` and `SIGHUP` included.
- **What it changes there.** The machine is renamed to `workstation`, the
  demo project's threads are archived, `ai-gateway` is selected for all three
  tasks, and the plugin points at a local demo gateway with fixed replies
  (bb's own Test buttons and a dictation through Chrome's fake microphone),
  then at `https://gateway.example.com/v1`, with a random demo key that is
  only shown masked.
- **Text preflight.** Each frame is settled first (pointer away, a pause),
  then its text is checked, the frame is captured, and the same text is
  checked again before the file is written: the page title, the text, input
  values, placeholders and `title`, `alt` and `aria-label` attributes must not
  contain the machine's or user's name, the home directory, the git identity,
  a temporary path, the proxy's or demo gateway's address, or the key. The
  social preview is made from the same captured frame as the hero. The
  preflight reads text, not pixels, and it matches only complete values of
  at least 4 characters, case-insensitively: a shorter value (a two-letter
  user name), a value the UI shortens or truncates ("arz…", an initial), or a
  name that appears only in an image passes it. That is why the visual
  inspection below is mandatory.

**Release step: look at every final PNG** (`screenshots/*.png`,
`docs/hero.png`, `docs/social-preview.png`) before committing it: no e-mail
addresses, home paths, host or machine names, account names, real project or
thread names, or keys. Ship new images with a version bump:
`bb plugin publish --check` reports `Screenshots: 4`.

## After the merge

The maintainer squash-merges. On the push to `main` the `release` job runs
after `check`, `windows` and `livecheck` passed for that commit, and only ever releases
that commit:

- when the version's GitHub release exists already, it does nothing (later
  pushes with the same version publish nothing);
- otherwise it creates the annotated tag `vX.Y.Z` on the tested commit, or
  accepts an existing tag only when it points at that same commit (a tag on
  any other commit fails the job: check that commit and release it by hand,
  or bump the version);
- it creates the GitHub release with the changelog section of the tested
  commit.

Re-running the job is safe. Bump the version for every change that should
reach users.

## Settings only the maintainer can change

- The repository topic `bb-plugin`, which makes the repository discoverable
  as a bb plugin.
- Branch protection: `check`, `windows` and `livecheck` as required status
  checks.
- A marketplace listing (`bb plugin publish`), once the release exists.
