# isochat for iOS

Native Swift/WKWebView shell around the existing `index.html` + `lib/*.js`
renderer. iOS 17+, iPhone and iPad. The desktop Electron app is unchanged
except for a handful of small renderer hooks (platform label, workspace UI
strings and iOS safe-area CSS).

## Workspace on iOS

The workspace is **Documents/Workspace**, exposed in the Files app as
**On My iPhone/iPad › isochat › Workspace** (`UIFileSharingEnabled` +
`LSSupportsOpeningDocumentsInPlace`). It is created on first launch. Existing
top-level files from earlier builds that used the Documents root are moved
into `Workspace` on first launch.

This deliberately differs from the user-picked, security-scoped folder
described in `local/PORT_IOS.md`: the app always owns its workspace folder, so
there are no stale bookmarks or cross-app access prompts, and the desktop
sandbox rules port directly. In Settings, the workspace field is read-only and
"Open in Finder" becomes "Open in Files", which presents a Files browser rooted
at the workspace folder. File tools stay relative to that folder; links,
absolute paths, `..`, symlinks and hard links are rejected by the native
workspace layer.

## Layout

| Path | Purpose |
| --- | --- |
| `project.yml` | XcodeGen spec (app target, Info.plist properties, resources) |
| `scripts/sync-web.mjs` | Copies renderer assets into `Resources/Web` and emits `tool-definitions.json` |
| `AppIcon-square.svg`, `scripts/render-icon.sh` | Full-bleed square iOS icon source (opaque, no rounded corners) and renderer to `AppIcon.png` |
| `scripts/build.sh` | Syncs web assets, runs XcodeGen, builds for the Simulator |
| `scripts/run-sim.sh` | Builds, boots a Simulator, installs and launches |
| `isochat/AppDelegate.swift`, `SceneDelegate.swift` | App/scene lifecycle and notification delegate setup |
| `isochat/AgentNotifications.swift` | Local `UNUserNotificationCenter` notifications for cron sessions and tap-to-open-chat handling |
| `isochat/LocalWebServer.swift` | `NWListener` loopback server for the bundled Web directory (stable origin for `localStorage`/IndexedDB) |
| `isochat/WebViewController.swift` | WKWebView host, keyboard/safe-area layout, QuickLook, Files browser, external links |
| `isochat/Bridge.swift` | `window.isochat` shim + trusted WKScriptMessageHandler IPC |
| `isochat/KeychainStore.swift` | Isoquant API key and optional Brave Search API key in Keychain (`WhenUnlockedThisDeviceOnly`) |
| `isochat/ChatClient.swift` | URLSession SSE streaming with the same events as `main.js` |
| `isochat/ToolCatalog.swift`, `ToolRunner.swift` | Tool catalogue, dispatch, attachments, file-link reminder |
| `isochat/Workspace.swift` | Sandboxed filesystem tools (list/read/info/diff/search/write/edit/patch/move/download) |
| `isochat/PDFService.swift` | PDF text extraction / scanned-page image rendering via PDFKit + UIKit |
| `isochat/FileConvert.swift` | TXT/PDF/DOCX conversion (CoreText PDF output using Liberation Sans, minimal ZIP/DOCX reader/writer) |
| `isochat/WebTools.swift`, `PinnedHTTP.swift` | `web_search`, `web_fetch`, `web_download` with DNS pinning, SSRF checks and redirect re-validation via Network.framework |
| `isochat/ApiConfig.swift` | Port of `lib/shared.js` URL/port validation |

## Build and run

Requires Xcode (iOS 17+ SDK), `xcodegen`, and `npm install` (runs `esbuild`
from devDependencies to bundle the `file_check_syntax` worker).

```bash
bash ios/scripts/build.sh       # sync assets + generate project + simulator build
bash ios/scripts/run-sim.sh     # boot simulator, install, launch
DEVICE='iPhone 17 Pro' bash ios/scripts/run-sim.sh
DESTINATION='generic/platform=iOS' bash ios/scripts/build.sh   # device compile (signing disabled)
```

`Resources/Web/` and `isochat.xcodeproj/` are generated and git-ignored.

## Over-the-air (OTA) download directory

`bash ios/scripts/build-ota.sh` builds a signed Release archive, exports an
IPA, checks the signature and manifest metadata, and assembles
`dist/isochat-ios-ota/` with:

- `index.html` — install page (open in Safari on iOS)
- `manifest.plist` — OTA manifest pointing at
  `https://ota.example.com/isochat/isochat.ipa`
- `isochat.ipa` — signed app package
- `icon.png` — app icon shown on the install page

Copy the contents of `dist/isochat-ios-ota/` to
`https://ota.example.com/isochat/`. Signing requires Xcode's Developer
account/keychain (run this outside the agent sandbox if needed). The script
unlocks the login keychain and updates its partition list via `security`
(passwords are read from stdin):

```bash
bash ios/scripts/build-ota.sh
# Optional export methods:
# METHOD=debugging   (development profile; run from Xcode/registered devices)
# METHOD=release-testing (ad-hoc; default)
# METHOD=enterprise  (in-house distribution)
```

The install page's source files live in `ios/ota/`. If you bump the app
version, update `ios/ota/manifest.plist` and `ios/ota/index.html`; the build
script refuses to assemble the directory if their bundle id/version does not
match the built app.

## What works

- All bridge methods used by the renderer: `chat`, `getKey`/`setKey`,
  `getSearchKey`/`setSearchKey`, `listModels`/`listLocalModels`, `extractPdf`,
  `listTools`/`executeTool`/`cancelTool`, `readWorkspaceText`,
  `getWorkspace`/`checkWorkspace`/`setWorkspace`/`openWorkspace`/`openWorkspaceFileUrl`,
  `openExternal`, `appInfo`, `checkForUpdate`, plus the agent-layer methods
  (`readAgentDoc`/`writeAgentDoc`/`ensureAgentDocs`, `requestNotifications`,
  `notify`, `takePendingNotification`, `onNotificationClick`).
- Optional Agentic Mode (Settings): `AGENT.md` persona injection, `memory_*`
  tools for the two-section `MEMORY.md` (`# Core Memories`, capped at 30 lines /
  2,000 characters and injected into every session start, and `# Searchable
  Memories`, searched with contextual multi-term results and read in narrow
  section-aware windows), recurring and one-off `cron_*` schedule tools (one-off jobs are removed after they run, and jobs with no future occurrence are deleted), a built-in cron engine,
  `notify_user` in scheduled sessions, and quiet threshold-based background
  memory consolidation after memory writes (hidden maintenance session using
  only memory tools, with a one-generation local backup). `AGENT.md` and `MEMORY.md` are hidden
  from the regular file tools; agent docs are read/written atomically through
  the workspace sandbox. On iOS the scheduler runs only while the app is active
  (iOS suspends background apps); missed jobs run at most once on launch/resume.
  Scheduled sessions are read-only in the UI, with composer input, skills,
  attachments, paste/drop, retry, continue, and rewind disabled.
- Local inference server on `127.0.0.1:<port>` (HTTP allowed for loopback only).
- Workspace tools: `file_list`, `file_read`, `file_info`, `file_diff`,
  `file_search`, `file_write`, `file_edit`, `file_patch`, `file_move`,
  `file_attach`; web tools: `web_search`, `web_fetch`, `web_download`;
  `file_convert` for TXT/PDF/DOCX; `time_now` for the device's current
  local time, time zone, UTC offset, locale, and UTC timestamp.
- Large-file streaming reads (> 2 MB) with UTF-8 boundary handling and a
  per-line cap; edits/patches up to 50 MB with CRLF preservation, ambiguity,
  overlap and UTF-16 offset safety.
- Files app sharing, QuickLook previews from file links, open-file/save-file
  pickers for renderer inputs (native picker on iOS 17–18.3, UIDocumentPicker
  on iOS 18.4+), keyboard avoidance by resizing the web view for docked
  keyboards, safe-area insets, and a transparent status bar (iOS 26+ scroll
  edge effects are disabled so no glass bar appears over the app).

## Known gaps / next steps

- 16 base tools plus 11 agent tools (when Agentic Mode is enabled). `file_check_syntax` runs the shared `lib/syntax.js`
  parsers in a lazily created Web Worker, bundled by `sync-web.mjs` into
  `Resources/Web/syntax-worker.js`; the renderer reads workspace text through
  the sandboxed `syntax:read-file` bridge method and posts it to the worker.
- No Simulator UI run has been verified in the headless build environment
  (CoreSimulator services were unavailable); host-side Swift harnesses verified
  workspace, PinnedHTTP (including pinned HTTPS), WebTools and ChatClient SSE
  behaviour. Next: run `ios/scripts/run-sim.sh` on a Mac with Simulator access
  and exercise chat streaming, attachments, QuickLook, Files browser, rotation
  and hardware keyboard.
- Update checks return a short "handled by the App Store" result; the update
  button is hidden on iOS.
- DOCX output uses stored (uncompressed) ZIP entries; input supports stored and
  deflated `word/document.xml` with size/CRC/DTD guards.
- `web_fetch`/`web_search` use desktop Chrome UA for consistent pages; review
  whether an iOS Safari UA is preferable.
- If an optional Brave Search API key is saved in Settings, `web_search` uses
  the Brave Search API directly. Otherwise it falls back to Bing/DuckDuckGo
  scraping. The key is stored in Keychain and stripped on cross-origin
  redirects.

## Background cron on iOS

When Agentic Mode is enabled, the renderer sends the next due job time to
`BackgroundCronManager` through the `syncCronSchedule` bridge call. The app
registers two `BGTaskScheduler` tasks (`com.octopilot.isochat.cron.refresh` and
`com.octopilot.isochat.cron.process`) and enables the `fetch` and `processing`
background modes.

When iOS wakes the app in the background, the manager reuses the foreground
`WKWebView` if one exists, or creates a hidden `WKWebView` using the shared
loopback server and the same renderer cron engine. No worker code is duplicated
in Swift: the renderer's `__isochatBackgroundWake` hook runs the normal
scheduler, catch-up, tool loop, chat persistence, and notifications. A local
storage lease prevents two web views from firing the same job concurrently, and
the background task stays alive while due sessions are still streaming.

Limitations are imposed by iOS: background task timing is opportunistic (the
system decides when to wake the app), force-quitting the app prevents runs, and
long sessions may be suspended when the background time budget expires. The
app still runs catch-up once per missed job the next time it is woken or opened.
