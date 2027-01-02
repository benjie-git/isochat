# Building isochat

This guide covers running, building, packaging, and developing isochat from source. For the end-user overview, see [README.md](./README.md).

## Requirements

- macOS
- Node.js 22.13+ or 24+ (required for PDF extraction)
- npm
- Dependencies from `npm install`

## Run from source

```bash
npm install
npm start
```

## Build a standalone app

```bash
npm run build          # builds dist/isochat-darwin-<arch>/isochat.app
ZIP=1 npm run build    # also creates dist/isochat-darwin-<arch>.zip
ARCH=x64 npm run build # build for Intel instead of the host architecture
```

The same script can be run directly with `bash scripts/build.sh`. It installs dependencies with `npm ci` if they are missing, then uses `@electron/packager` to produce an unsigned app bundle.

Set `ELECTRON_ZIP_DIR=/path/to/electron-zips` if you already have the matching Electron zip cached locally. If Electron's default cache is unwritable in a sandbox, build with a local cache, for example:

```bash
ELECTRON_ZIP_DIR=/tmp/electron-zip-cache npm run build
```

The cache can be populated from `node_modules/electron/dist` with `ditto` if needed.

The built app is at `dist/isochat-darwin-arm64/isochat.app` (or the matching `-x64` directory) and can be launched from Finder or copied to `/Applications`.

## Signing and notarization

To sign, notarize, and staple the bundle, use `scripts/sign-app.sh`. It enables the hardened runtime together with the Electron JIT entitlements in `scripts/entitlements.mac.plist`; without those entitlements, Electron crashes in `v8::Isolate::Initialize` at launch.

```bash
bash scripts/sign-app.sh \
  --identity "Developer ID Application: Your Name (TEAMID)" \
  --apple-id "you@example.com" \
  --team-id "TEAMID" \
  --password "app-specific-password"
```

The script signs nested code inside-out, signs the main app, verifies the signature, submits to notarization, waits for acceptance, and staples the ticket. After signing, copy the app to `/Applications`.

## Versioning

The embedded app version is the `version` field in `package.json` (also kept in sync in `package-lock.json`). It is shown in Settings as `isochat v…` and compared against the latest GitHub release tag by the update check. Bump it before tagging a release.

## Architecture

- `index.html` — the entire renderer: CSS, DOM, and an inline classic `<script>` (no ES modules or bundler). Electron loads it directly.
- `lib/starter-skills.js` — seed skill definitions loaded as a classic script and copied once into the local skill library; afterwards skills live in app localStorage and are ordinary editable records.
- `main.js` — Electron main process. Handles API streaming proxy, chat cancellation, model list, PDF IPC, secure API-key storage, workspace config/IPC, tool execution/cancellation, update checks, external URL opening, and app quit. All IPC handlers validate the sender.
- `preload.js` — exposes `window.isochat` through `contextBridge`; the renderer reaches the main process only through these methods.
- `lib/workspace.js` — sandboxed filesystem layer with relative POSIX paths, symlink/hard-link containment, atomic writes, and read/write/search caps.
- `lib/tools.js` — tool definitions and dispatch for file, web, and attachment tools, including `file_check`, URL safety checks, and download limits.
- `lib/syntax.js` — pure-JS file checking with bundled parsers (`@babel/parser`, `jsonc-parser`, `html-validate`, `postcss`, `@lezer/python`, `yaml`, `saxes`), ESLint linting for JavaScript/JSX via `eslint/universal` (aliased to `eslint-linter-browserify` in the iOS worker), plus CSV/TSV validation. Code is parsed, never executed.
- `lib/pdf.js` — PDF extraction with `pdfjs-dist` and `@napi-rs/canvas`; returns text or rendered page images for scanned/image-heavy PDFs.
- `lib/update.js` — semver parsing/comparison and the GitHub latest-release check. Release URLs returned by the check must use https.
- `scripts/` — macOS packaging and signing scripts plus entitlements.
- `tests/` — Node built-in test runner suites for workspace, tools, syntax checking, attachments, updates, and sandbox safety.

Why Electron? Isoquant's API does not send CORS headers, so a page loaded directly as `file://` cannot call it. The main process makes the request with Node's `fetch` and streams the response to the renderer over IPC, keeping the API key out of the renderer and avoiding a third-party relay. The renderer CSP uses `connect-src 'none'` and has no raw network or filesystem access.

## Local data

- Chats (including each chat's unsent draft) are stored in IndexedDB in the renderer.
- Settings and the unsent “New chat” draft are stored in `localStorage`.
- The API key is stored by the main process with Electron's `safeStorage` (encrypted with the OS key store — Keychain on macOS — or, when unavailable, a `0600` `api-key.json` file beside it).
- Workspace configuration is stored in `tools-config.json` under Electron's userData directory (mode `0600`).
- Web/file tool switches are stored in `localStorage`.
- On macOS, the app data directory is `~/Library/Application Support/isochat`.

## Tests and checks

```bash
npm test                  # all tests
npm run test:safety       # adversarial sandbox safety suite only
```

Before finishing a change, run the renderer syntax check and main/preload checks:

```bash
node -e 'const fs=require("fs");const m=fs.readFileSync("index.html","utf8").match(/<script>([\s\S]*?)<\/script>/);fs.writeFileSync("/tmp/isochat-renderer.js",m[1]);' && node --check /tmp/isochat-renderer.js
node --check main.js
node --check preload.js
npm test
```

When main, renderer, or `lib/` code changes, rebuild the app so `dist/` reflects the change. Add or update tests for sandbox/tool behavior and update `README.md` when user-visible behavior or limits change.

## Known constraints

- Path-based sandbox checks cannot prevent a concurrent local attacker from swapping a directory or symlink during an operation (TOCTOU). The model has no shell or delete operations, and `file_move` only renames regular files inside the workspace, which limits model-driven risk.
- Web content is untrusted and can attempt prompt injection; web traffic does not have Isoquant's `Isoquant-ZDR` guarantee. File tools stay inside the workspace.
- Images and scanned PDF pages are sent as images, not OCR'd, so vision-capable models are needed for them.
- `index.html` is intentionally not split into modules or a bundler yet; preserve classic-script compatibility and the single-file architecture for now.
