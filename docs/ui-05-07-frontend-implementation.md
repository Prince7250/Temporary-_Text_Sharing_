# UI-05–07 frontend implementation

## Scope and baseline

- Isolated worktree: `%USERPROFILE%\.codex\worktrees\ui-05-07-redesign\Temporary-_Text_Sharing_`, branch `ui-05-07-redesign`, based on accepted `bd5101459d42c6f2c85c6d215e598af92e7519f0`.
- The original worktree was not edited; its 309 existing status entries remain.
- Design source: Figma file `mtrHJAEG0BKSrpYen5nAyz`, Home `4:257` and Temporary Text `4:2`. Design context and screenshots supplied the palette, spacing, typography, and SVG assets.

## Implementation

- `src/App.tsx`, new `src/components/AppShell.tsx`, and new `src/pages/DashboardPage.tsx`: `/` is the dashboard; `/app/text` is the editor. The desktop sidebar and mobile navigation share active states. Private Rooms appears only when `/api/chat/capability` reports enabled. File Transfer is labeled Coming Soon; History and Settings are unavailable.
- `src/pages/HomePage.tsx`: retains the existing paste hook, validation, draft store, back navigation confirmation, expiration, password, view limits, and creator result flow. Adds the Figma editor layout and burn-after-reading control mapped to a one-view limit.
- `src/components/ResultCard.tsx`, `QrModal.tsx`, `PasteViewer.tsx`, `PasswordUnlock.tsx`, and `ErrorState.tsx`: restyle the link result, QR, viewer, unlock, and error states. The shared editor and selector contracts remain compatible with the extension.
- `src/index.css`, new `src/web.css`, `src/main.tsx`, `tailwind.config.js`, and `index.html`: shared tokens and responsive styles. Web fonts are loaded only by the web entry point, so the extension does not gain web-only font references.
- `public/figma-ui/`: exact Figma SVG assets and locally served Inter/IBM Plex Mono font files with their licenses. No package or lockfile changes.
- Existing `/:id`, `/chat/:roomId`, informational routes, and `/api/*` Worker routing remain available. No backend, database, infrastructure, or production feature-flag change was made.

## Verification

| Check | Result |
| --- | --- |
| Frontend TypeScript (`tsconfig.app.json`) | Pass |
| Extension TypeScript (`tsconfig.extension.json`) | Pass |
| Focused short-ID/editor navigation suite | 12/12 pass |
| Vite web production build | Pass |
| Vite extension build and asset copy | Pass; extension manifest still targets `https://txtli.in/*` |
| `git diff --check` | Pass |
| Desktop and 500px mobile visual review | Pass for Home and Temporary Text empty editor |

Preview in the isolated worktree with `npm run dev -- --host 127.0.0.1`, then open `/` and `/app/text`. A local API response is needed to preview a real generated-link result; no paste fixture was created for this visual review.

Screenshots: Home desktop (local screenshot excluded from release repository), Home mobile (local screenshot excluded from release repository), Temporary Text desktop (local screenshot excluded from release repository), Temporary Text mobile (local screenshot excluded from release repository).

## Remaining limits

- Private Chat stays disabled in production and its UI is not redesigned. File Transfer, History, and persistent Settings are not implemented.
- The local preview used a 500px mobile viewport. A true 390px viewport and live API result/viewer states were not visually exercised in this stage; routing and focused navigation checks passed.
- No deployment was performed.
