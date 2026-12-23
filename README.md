# isochat

**A quiet, local-first desktop chat client for [Isoquant](https://isoquant.ai).**

isochat brings Isoquant's models into a fast, focused macOS app. Chat with `deepseek-v4.1-flash` and `glm-5.3-flash`, tune reasoning effort per model, attach images, PDFs, or text files, and keep multiple conversations responding in parallel. Every request is sent directly from your Mac to Isoquant with `Isoquant-ZDR: required`.

Your chat history, per-chat drafts, and API key stay on your device. There is no account, telemetry, or third-party relay — just a clean single-window workspace built with Electron.

![isochat desktop app](./screen.png)

The interface lives in a single `index.html`; `main.js` and `preload.js` form the desktop shell that handles API streaming without browser CORS restrictions, extracts PDF text locally, and renders scanned PDF pages as images.

## Run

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

The same script can be run directly with `bash scripts/build.sh`. It installs dependencies with `npm ci` if they are missing, then uses `@electron/packager` to produce an unsigned app bundle. Set `ELECTRON_ZIP_DIR=/path/to/electron-zips` if you already have the matching Electron zip cached locally.

To sign, notarize, and staple the bundle, use `scripts/sign-app.sh`. It enables hardened runtime together with the Electron JIT entitlements in `scripts/entitlements.mac.plist` (without those entitlements, Electron crashes in `v8::Isolate::Initialize` at launch):

```bash
bash scripts/sign-app.sh \
  --identity "Developer ID Application: Your Name (TEAMID)" \
  --apple-id "you@example.com" \
  --team-id "TEAMID" \
  --password "app-specific-password"
```

The script signs nested code inside-out, signs the main app, verifies the signature, submits to notarization, waits for acceptance, and staples the ticket. After signing, copy the app to `/Applications`.

The bundle in `dist/isochat-darwin-arm64/isochat.app` can be launched from Finder or copied to `/Applications`.

## Features

- Streaming chat via `POST https://api.isoquant.ai/v1/chat/completions`
- Automatic continuation when a reply hits the output limit (`finish_reason: "length"`): up to 4 follow-up requests include the incomplete thinking and/or partial answer so the same assistant message continues thinking and writing seamlessly; if the cap is reached, a follow-up message such as "continue" re-sends that incomplete thinking and partial answer in the next request
- Every chat request sends `Authorization: Bearer <key>` and `Isoquant-ZDR: required`, and starts with a short system prompt asking for normal prose/Markdown without raw HTML formatting
- Model picker populated from `GET /v1/models`, with `deepseek-v4.1-flash` and `glm-5.3-flash` as offline fallbacks
- Reasoning effort popup next to the model picker that adapts to each model's supported levels
- Context management: the composer status line shows estimated active-chat context in the form `12.4k / 1M` (between reasoning effort and Tools), and after compaction adds the reduction, e.g. `43k / 1M (-186k)`. Hovering it expands this to `43k of 1M token context is used. 186k tokens reduced during compaction.` plus the soft-max trigger details. When context reaches the configurable **Soft max context** (default `200,000` tokens in Settings → Advanced, or when the model window is smaller), isochat summarizes eligible older turns in a temporary background request and replaces them in future API requests with a rolling summary. The latest completed turn is always kept whole, the active turn is never compacted mid-stream, and original messages remain in the chat log; a collapsible “Earlier context compacted” marker shows the summary and offers **Undo compaction**. **Compact now** in Settings triggers a manual pass.
- Chat history stored locally in IndexedDB, with rename, delete, and clear-all
- Parallel chat responses: each chat can have one in-flight response while other chats are sent, streamed, and stopped independently; switching chats never interrupts a response, and chats receiving a response show a pulsing indicator in the sidebar
- Interject while a response is running: type and press Enter (or Send) to queue a message while the current turn is still processing. It is sent at the next break — after tool calls return, when the model hits its output limit, or when the final response finishes (or when you press Stop) — whichever comes first. On send the composer clears and the message appears as a pending bubble in the chat log with a “Queued” label until it is inserted as a normal user message at the break. Stop remains a separate button so stopping the current response does not cancel the queued message
- Per-chat composer drafts stored in each chat's `draft` field, so partially composed messages are restored when switching chats or restarting; switching chats focuses the message field with the caret at the end, and an unsent "New chat" draft is kept separately in `localStorage`
- API key stored with Electron's `safeStorage` (Keychain on macOS, with a `0600` file fallback on systems without OS secret storage); it is only sent to the configured API base
- Attachments: images (PNG, JPEG, WebP, GIF), PDFs, and plain text/code documents (`.txt`, `.md`, `.csv`, `.json`, `.yaml`, source files, logs, and more), up to 6 per message. Text PDFs and scanned/image-only PDFs are handled separately (see Notes)
- Collapsible reasoning trace, Markdown rendering, code-block copy, stop/retry, drag-and-drop files
- A **Rewind/Edit** action beside Copy on the latest assistant turn removes that turn and the preceding user message, and puts the prompt (and any attachments) back in the composer so it can be reworded and resent. File-tool changes already made are not undone.
- Agent tools, enabled by default and configurable with two independent switches in Settings:
  - **Enable Web Search** adds `web_search` and `fetch_url` for public web pages. When **Enable File Access** is also on, it adds `web_download`, which streams a public web file (text, images, video, audio, PDFs, archives, or any other binary, up to 500 MB) to a chosen relative path in the workspace.
  - **Enable File Access** adds `list_files`, `read_file`, `search_files`, `write_file`, `edit_file`, `move_file`, and `attach_file`, strictly sandboxed to a single workspace folder. The folder defaults to `~/Documents/isochat` and can be changed in Settings, with an **Open in Finder** button beside the path. `attach_file` lets the model view a workspace PDF, image, or text file; PDFs with selectable text come back as text, while image files and scanned PDFs are added to the model context as images after the tool result. `move_file` renames or reorganizes a regular workspace file; it creates missing parent folders and refuses to overwrite an existing destination unless `overwrite` is true.
  - Tool calls run in the Electron main process (never in the renderer), stream live as collapsible cards inline within the assistant's reasoning text, and are persisted/replayed as part of the chat history. Up to 50 tool rounds are allowed per assistant reply, and Stop cancels both the network request and any active tool. When **Enable File Access** is on, a **Workspace** button in the top bar opens the workspace folder in Finder. The system prompt includes the workspace's absolute path, and the `write_file`/`edit_file`/`move_file`/`web_download` descriptions and successful results remind the model to link files it wrote, moved, or downloaded with `file://` URLs; clicking such a link opens the file only when it resolves to a regular, non-executable file inside the current workspace.
- New chat (`Cmd/Ctrl+N`) and settings (`Cmd/Ctrl+,`) shortcuts; all buttons have hover text/tooltips
- **Update checks:** the app version comes from `package.json` (shown in Settings as `isochat v…`). On launch it checks the latest published GitHub release for `benjie-git/isochat`; if a newer version exists, a dialog offers a button to open that GitHub Release page. Settings also has a manual **Check for updates** button. No update data is sent anywhere except the read-only request to GitHub's public releases API.

## Notes

- **Why Electron?** Isoquant's API does not send CORS headers, so a page opened directly as `file://` cannot call it. Electron's main process makes the request with Node's `fetch` and streams the response back over IPC. The API key never goes through a third-party relay.
- **Where data lives:** chats (including each chat's unsent draft) are in IndexedDB, while settings and the unsent "New chat" draft are in `localStorage`. The API key is stored by the main process with Electron's `safeStorage` (encrypted with the OS key store — Keychain on macOS — or, if none is available, a `0600` `api-key.json` file beside it), all under Electron's app data directory (`~/Library/Application Support/isochat` on macOS). To reset everything, use "Clear all chats" in Settings and remove the key from the API key field.
- **Attachments:** large images are downscaled to a 2048 px longest side and encoded as WebP before being sent/stored.
- **PDFs:** selectable text is extracted locally in the Electron main process with PDF.js, then sent to Isoquant as text alongside your prompt (page markers are included for multi-page files). PDFs are limited to 25 MB; up to 200 pages / 300,000 characters are extracted per file, and anything beyond that is truncated. PDFs with no selectable text (and near-empty PDFs such as scans with only page numbers) are rendered locally with PDF.js to up to 10 page images (JPEG, 1800 px longest side) and sent to vision-capable models as images instead of text. OCR is not performed, and password-protected or damaged PDFs are rejected with an explanation. Word, RTF, and other office formats are not supported yet.
- **Advanced setting:** the API base URL defaults to `https://api.isoquant.ai/v1`. Only change it for a compatible proxy. **Soft max context** is an absolute token trigger (default `200,000`) for background compaction; the effective trigger is capped below the active model's real context window with output headroom reserved. Context size is estimated locally from the exact outgoing request (including system prompt, tool definitions, attachments, and fixed per-image allowances) and calibrated from Isoquant's reported `usage.prompt_tokens`.
- **Context compaction:** compaction runs as a separate, non-persisted chat-completions request with no tools (same active model, always `reasoning_effort: "low"`) over older complete turns only. Tool-call/tool-result groups are kept atomic, the latest completed user/assistant turn and any active turn are excluded, and large histories are summarized in sequential chunks. The full transcript stays local in IndexedDB and in the chat UI; only the summary plus uncompacted turns are sent to the API. Deleting a chat cancels its compaction; if a chat changes while a summary is being produced (for example via Rewind/Edit), the stale summary is discarded. New turns are never blocked by compaction: they start immediately with the history available at send time, and a summary that finishes mid-turn is picked up by later tool rounds and following turns. The context display is an estimate, not an exact tokenizer count.
- **Agent tools and workspace:** chat requests only advertise tools that are enabled in Settings. File tools use paths relative to the configured workspace folder, reject absolute paths, `..`, NUL bytes, binary/non-UTF-8 files (except `attach_file` for supported PDF/image bytes and `web_download`/`move_file` for arbitrary files), symlink escapes, and hard-linked files, and never expose shell or delete operations. `move_file` only moves regular files (not directories, symlinks, or hard-linked files) and refuses to overwrite an existing destination unless `overwrite` is true. The workspace cannot be set to the filesystem root, the home directory, or an ancestor of home (including through symlinks). Broad folders such as a top-level folder in your home directory or a location outside home show an inline warning and require confirmation before saving. Text writes and downloads are atomic, reads/text writes are capped at 2 MB, attachment reads are capped at 25 MB for PDFs and 8 MB for images (text attachments 256 KB), downloads are streamed to a temporary file and capped at 500 MB, and search/list results are capped. `web_download` requires both web and file access, follows redirects up to 5 hops, and blocks localhost/private/link-local addresses on the initial URL and every redirect. `attach_file` stays inside the workspace; images and scanned PDF page images are sent in a synthetic user turn after all tool results in that round, and are replayed on later turns. `fetch_url` has the same URL safety checks. The web/file switches are stored in `localStorage`, and the workspace path is stored in `tools-config.json`, both under Electron's app data directory.
- **Development tests:** `npm test` runs the workspace sandbox and tool tests with Node's built-in test runner. `npm run test:safety` runs the adversarial filesystem-safety suite (`tests/sandbox-safety.test.js`), which uses only temporary directories and needs no Electron or network access. It can be run outside the coding sandbox to verify traversal, absolute-path, symlink, dangling-symlink, symlink-loop, hard-link, download, move, and tool-dispatch isolation.
