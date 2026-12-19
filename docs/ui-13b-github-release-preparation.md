# UI-13B GitHub release preparation

## Source and history

- Prepared locally on `release/ui13b-production` in an isolated Git worktree, based on remote `main` `bd5101459d42c6f2c85c6d215e598af92e7519f0`. That merge already contains accepted Stage 117 commit `7d44b86` and the prior local-main history. The original checkout and UI redesign worktree were not edited for this release.
- The accepted Gate 4 production candidate manifest SHA-256 is `04D2CB4D70DFE352CF7CD52491DC0D8C05546BB9A35FCB9C869964BAFD39A032`; all 338 entries reverified. All 283 non-generated candidate files match the release worktree after normalizing Windows line endings. The 45 `dist` assets, nine `dist-extension` files, and one earlier manifest are retained in the verified local candidate but excluded from Git as build output.
- Four approved production SQL artifacts are included. Their checkout SHA-256 values match the Gate 1 approvals: 0009 `3F4E385CE4F48EDC2D6FD7502C3BB569ABE404EA5F1D193531809BC8390BFEA0`; production 0010 `6D7B1A59509A95E06C7851F75C911B33946A6C516175FB911BA897F38C56D707`; 0011 `207ACAD161936B6566C77566C4755394A38F10BA4C2F21B6E8CA2E3FDF7B905D`; production guard revoke `CFFEBE8D60AF131A8855FF3D94AEC3C128F93E03C0A70C2BE0C9622A56A81BEF`. A narrow `.gitattributes` rule keeps 0009, 0011 and the guard-revoke SQL at LF; the approved production 0010 artifact intentionally has three CRLF sequences and is stored byte-for-byte with `-text`. The rule also preserves the accepted public-only `.env.production` bytes.
- The candidate adds the accepted Home, Temporary Text, and Private Chat UI source and Figma assets, plus the production `wrangler.toml` Chat binding, Durable Object migration, voice bucket binding and enabled Chat flag. No Worker, Queue, Paste, or Chat backend runtime source differs meaningfully from remote `main`.

## Deployment and build state

The UI-13B acceptance report records the one-time Gate 4 deployment from this exact candidate to Worker `temporary--text-sharing`, version `1ec9a599-938f-404d-8010-b03dd2b162b9`. A freshly reloaded Cloudflare Dashboard showed that version at 100% traffic, Chat-disabled predecessor `f9e24439-9e04-434d-953c-7260d6cf691f` retained, production Git branch `main`, and **Disable builds ON**. The deployed source bytes were not independently downloaded; parity rests on the hash-verified deployment provenance, active version, and complete local source comparison. No deployment or production change was made during Git preparation.

## Scope and privacy

Ten UI audit, staging, approval and acceptance documents were copied into the release worktree. The four visual-test reports retain their findings, but 22 links to local screenshots were replaced with explicit local-evidence notes; the screenshot binaries and their synthetic payloads are excluded. Six reports had local Windows user-profile paths redacted to `%USERPROFILE%`, and the UI-12 report has its synthetic staging R2 object keys redacted, without changing their findings. No browser profiles, scratch files, source maps, `dist` output, credentials, connection strings, private keys, or synthetic paste content are staged. A filename and text-pattern scan of the proposed changes found no matching credential material. The public-only `.env.production` contains three `VITE_` keys and no password, token, or private URL.

The acceptance documentation deliberately retains the **205,641-byte voice-note test exceeding its authorized 64 KiB limit**, the earlier observation-deadline overrun, and the distinction between owner-reported R2 object absence and independent read-only database cleanup proof. These limitations are not reclassified as compliant.

## Proposed integration

After separate push approval, recheck that remote `main` is still `bd51014`, that Cloudflare Builds remains disabled, and that this local release commit is a descendant of remote `main`. Then push only this branch and perform a normal fast-forward update of `main` as separately approved. If remote `main` or build settings drift, stop and reconcile in isolation; do not force-push, merge blindly, or deploy. No GitHub push or extension publication is part of this preparation.
