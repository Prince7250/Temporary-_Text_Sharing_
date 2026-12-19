# UI-08 Private Room Chat redesign

## Implementation

Built on the existing `ui-05-07-redesign` worktree from `bd51014`. Figma file `mtrHJAEG0BKSrpYen5nAyz`, frame `1:493`, supplied the room layout, colors, dimensions, and SVG icons. Home and Temporary Text remain intact.

- `src/chat/components/ChatRoomView.tsx`: full-height room workspace inside the shared shell, invite/QR controls, incoming and outgoing bubbles, connection and key-rotation status, approval actions, composer, voice controls, and a desktop participant panel with a mobile drawer.
- `src/chat/components/CreateRoomModal.tsx` and `JoinRoomScreen.tsx`: shared design-system cards for creation, join, approval wait, recovery, expiry, and errors. Existing form handlers, cryptography, and API requests are unchanged.
- `src/chat/components/VoiceNoteRecorder.tsx` and `VoiceNotePlayer.tsx`: visual styling only; recording, encryption, upload, retrieval, and playback logic remain unchanged.
- `src/components/AppShell.tsx`, `src/pages/ChatRoomPage.tsx`, and `src/index.css`: full-width responsive Chat route within the existing sidebar/mobile shell. `/chat/:roomId` and capability gating remain; no production feature flag changed.
- Added five exact Figma SVGs under `public/figma-ui/`. No dependency, backend, database, or infrastructure change.

Figma shows a Lock Room switch. The existing client has no corresponding action, so the panel retains working creator controls without presenting a false switch.

## Local verification

| Check | Result |
| --- | --- |
| Chat client/session authentication suite | 89/89 pass |
| Frontend TypeScript | Pass |
| Web production build | Pass; QR modal remains a separate lazy chunk |
| `git diff --check` | Pass |
| Isolated mock Chat visual review | Desktop 1440×900 and mobile 500×900 rendered |

The visual fixture in `.tmp/ui08-preview.*` intercepts all Chat API calls, uses a generated local room key, and feeds two encrypted synthetic messages through a mock WebSocket. It made no remote Chat requests. Screenshots: room desktop (local screenshot excluded from release repository), room mobile (local screenshot excluded from release repository), create modal (local screenshot excluded from release repository), join mobile (local screenshot excluded from release repository).

## Remaining limits

No live room, voice upload, or approval flow was exercised in this local UI stage. A true 390px viewport was not captured; mobile was visually checked at 500px. The local mock preview and generated browser-profile scratch files remain untracked in this isolated worktree; an attempted removal of the scratch profile was blocked by the execution policy. The original working tree remains at 309 status entries. No deployment occurred.
