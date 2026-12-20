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
5. CI must be green: `check` and `livecheck`; `livecheck-comment` keeps a
   comment with the mock report on the pull request.

## After the merge

The maintainer squash-merges. On the push to `main` the `release` job runs
after `check` and `livecheck` passed for that commit, and only ever releases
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
- Branch protection: `check` and `livecheck` as required status checks.
- A marketplace listing (`bb plugin publish`), once the release exists.
