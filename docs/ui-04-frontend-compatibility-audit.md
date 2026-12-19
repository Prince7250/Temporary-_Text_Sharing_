# UI-04 — Frontend compatibility audit

**Baseline:** accepted `main` `bd5101459d42c6f2c85c6d215e598af92e7519f0`, in an isolated worktree. The accepted release `7d44b86` has the same source tree. This is a source and Figma review only; no application files, backend, configuration, or deployment were changed. The original working tree had 309 status entries before and after this audit.

## Existing frontend contract

- React 19, React Router 7, Tailwind 3, and a small shared class set in `src/index.css`. `src/App.tsx` provides a top header, fixed horizontally scrolling footer, and routes for `/`, informational pages, `/chat/:roomId`, and `/:id`. There is no sidebar layout or design-token extension in `tailwind.config.js`.
- `src/pages/HomePage.tsx` is the temporary-text editor and creator result, using `TextEditor`, expiry and view-limit selectors, password confirmation, `ResultCard`, `QrModal`, and `EditConfirmDialog`. `src/lib/api.ts` calls the existing paste create/get/unlock endpoints. `ViewPage` handles loading, password-required, expired, missing, and network/error states. Paste content remains rendered as escaped plain text.
- `creatorStore` holds one draft/created paste **in memory**, not a transfer history. The Private Chat entry checks `/api/chat/capability`; the Worker returns 404 when `PRIVATE_CHAT_ENABLED` is not `true`. The room route has join, approval, creator recovery, encrypted messaging, voice notes, ejection, and termination flows. Production remains chat-disabled.
- The Chrome extension reuses the paste editor and selectors, stores expiry/view-limit preferences in Chrome storage, calls the paste API through its build-time base URL, and opens `/<id>`. Its manifest allows `https://txtli.in/*`. A web redesign must preserve these shared component props, API shape, URL form, and extension build behavior.

## Figma-to-code map

Figma file `mtrHJAEG0BKSrpYen5nAyz`; the nine supplied frame IDs were inspected for this mapping.

| Frame | Existing match | Compatibility decision |
| --- | --- | --- |
| Home `4:257` | No landing page; `/` is the text editor | New responsive shell/landing may link to Temporary Text. Gate Private Rooms by capability. Do not expose File Transfer, Nearby Devices, History, or Settings as working features. |
| Temporary Text `4:2` | `HomePage`, editor/selectors, `ResultCard`, `QrModal` | Restyle around existing state and handlers. Keep multi-view limits, password confirmation, 1 MB limit, draft/back-navigation confirmation, and error states even where the mock omits them. |
| Room Chat `1:493` | `ChatRoomPage`, `ChatRoomView`, join/create components | Visual alignment is feasible only behind the existing capability gate. Preserve approval, ejection, key rotation, recovery, voice, connection and expiry states; do not add a decorative “Lock Room” control without an existing action. |
| File Transfer `4:134` | None | Concept only; file/P2P upload is outside this redesign. Current text editor explicitly rejects files. |
| Share Link Ready `1:352` | `ResultCard` is **text-only** | Reuse visual patterns for the text result if useful; receiver status and file QR flow need a future transfer feature. |
| Transfer Progress `1:426` | None | Concept only; no transfer engine or pause/cancel action. |
| Nearby Devices `4:491` | None | Concept only; no device discovery, relay, or P2P implementation. |
| Transfer History `4:388` | None | No persistent history. Do not display invented records or persist paste/chat content to satisfy the mock. |
| Settings `1:599` | Extension has only local expiry/view-limit preferences | No web settings or theme system. Relay, peer auto-accept, and “Clear Local Data” need a separate product and security specification. |

## Compatibility risks and smallest implementation sequence

1. **Routing:** preserve `/:id` short links and `/chat/:roomId`. New top-level paths such as `/settings` or `/transfer` can collide with valid eight-character paste IDs. Put any new workspace routes under `/app/*`; keep existing links and extension-generated URLs intact.
2. **Shared shell:** introduce a responsive workspace layout and small Tailwind token extension in `src/App.tsx`, `src/components/Header.tsx` (or a new shell component), `src/index.css`, and `tailwind.config.js`. Keep informational pages and the short-link viewer usable. Adapt the desktop 240 px Figma sidebar for mobile instead of copying fixed-width frames; avoid the current fixed footer's narrow-screen horizontal scrolling.
3. **Temporary Text:** restyle `src/pages/HomePage.tsx`, `src/components/TextEditor.tsx`, selectors, `ResultCard`, and `QrModal` without changing `src/lib/api.ts`, hooks, validation, creator navigation, or extension-used component contracts. Include loading, copy failure, expired, password, view exhaustion, and network states.
4. **Private Chat:** only after the text flow is stable, restyle `src/chat/components/ChatRoomView.tsx`, `CreateRoomModal.tsx`, and `JoinRoomScreen.tsx` behind the existing capability check. The current fixed-height room and 256 px overlay drawer need responsive treatment. Keep encryption, session storage, access checks, and voice controls unchanged.
5. Defer the four transfer/device screens plus History and Settings until separately scoped functionality exists. Later implementation should use focused route, feature-gate, paste-state, responsive, and extension compatibility checks; no backend suite was rerun for this audit.

**Recommendation:** implement the shared shell and Temporary Text first, with unavailable navigation hidden or clearly noninteractive. Keep production Private Chat disabled and all paste/extension URLs stable.
