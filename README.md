# isochat

**A quiet, local-first desktop chat client for [Isoquant](https://isoquant.ai).**

isochat is a focused single-window macOS app for chatting with Isoquant's models. Choose a model and reasoning effort, attach images, PDFs, or text files, and use optional web and file tools when you need them. Requests go directly from your Mac to Isoquant using their Zero Data Retention mode to keep your data more private.

Your conversations, drafts, and API key stay on your device. There is no account, telemetry, or third-party relay.

![isochat desktop app](./screen.png)

## Getting started

1. Download the latest macOS release from [GitHub Releases](https://github.com/benjie-git/isochat/releases/latest).
2. Open isochat and add your Isoquant API key in **Settings** (`Cmd+,` / `Ctrl+,`).
3. Pick a model and reasoning effort, then start chatting.

## Features

### Chatting

- Streaming responses with a collapsible reasoning trace, Markdown rendering, and code-block copy.
- Multiple chats can respond in parallel. Switching chats never interrupts a response, and chats with an active response show an indicator in the sidebar.
- **Interject while a response is running:** type and send while the current turn is still processing. Your message is queued and sent at the next break — after tool calls return, when the model reaches its output limit, or when the current response finishes (or you press Stop).
- **Rewind/Edit** on the latest assistant turn removes that turn and the preceding user message, and puts the prompt and attachments back in the composer so you can reword and resend.
- Chat session history is stored locally, with rename, delete, and clear-all.
- Older turns are automatically compacted in the background, above a configurable, soft context size limit.

### Attachments

- Attach up to 6 images (PNG, JPEG, WebP, GIF), PDFs, or plain text/code files per message.
- Large images are downscaled to a 2048 px longest side and encoded as WebP before being sent/stored.
- Text PDFs are extracted locally and sent as text with page markers. PDFs are limited to 25 MB; up to 200 pages / 300,000 characters are extracted per file, with anything beyond that truncated.
- Scanned or image-only PDFs are rendered locally as up to 10 JPEG page images (1800 px longest side) and sent to vision-capable models. OCR is not performed.
- Password-protected or damaged PDFs are rejected with an explanation. Word, RTF, and other office formats are not supported yet.
- Drag and drop files onto the window to attach them.
- You can also place files into the isochat workspace folder, and then just mention them in your chat.  isochat will find them itself.

### Agent tools

Tools are enabled by default and controlled by two independent switches in **Settings**:

- **Enable Web Search** adds `web_search` and `fetch_url` for public web pages. When file access is also enabled, it adds `web_download`, which saves a public web file (text, images, video, audio, PDFs, archives, or other binary files, up to 500 MB) to a relative path in your workspace.
- **Enable File Access** adds `list_files`, `read_file`, `check_syntax`, `search_files`, `write_file`, `edit_file`, `move_file`, and `attach_file`, sandboxed to one workspace folder. The folder defaults to `~/Documents/isochat` and can be changed in Settings, with an **Open in Finder** button beside the path. When file access is enabled, a **Workspace** button in the top bar opens the folder in Finder.
- `check_syntax` validates a workspace file without executing it and returns file, line, column, and severity for each problem. It supports JavaScript/JSX, TypeScript/TSX, JSON/JSONC, HTML (using `html-validate` rules), CSS, Python, YAML, XML/SVG, and CSV/TSV, inferred from the extension or an optional language override. It checks syntax and basic HTML structure only, not runtime behavior, imports, or tests.
- `attach_file` lets the model view a workspace PDF, image, or text file. PDFs with selectable text come back as text; images and scanned PDFs are added to the conversation as images after the tool result.
- `move_file` renames or moves a regular file, creates missing parent folders, and refuses to overwrite an existing destination unless `overwrite` is true.
- Tool calls appear live as collapsible cards inside the assistant's reasoning section and are saved with the chat history. Up to 50 tool-call rounds are allowed per assistant reply. Stop cancels both the network request and any active tool.
- File tools use paths relative to the workspace, reject absolute paths, `..`, binary files where text is expected, symlink escapes, and hard-linked files, and never expose shell or delete operations. The workspace cannot be the filesystem root, your home directory, or an ancestor of your home directory; broad folders show a warning before saving.
- `read_file` streams large files and returns up to a 2 MB chunk of lines per call using `offset` and `limit`; `edit_file` streams large files and rewrites them atomically, up to 50 MB. New text files created with `write_file` are capped at 2 MB. `check_syntax` reads the whole file and is capped at 5 MB. Text attachments are capped at 256 KB, PDF attachments at 25 MB, image attachments at 8 MB, and web downloads at 500 MB. Search/list results are capped.
- Web tools block localhost, private, link-local, and metadata addresses, including across redirects. `web_download` requires both web and file access.
- Files written, moved, or downloaded are linked in the chat with `file://` URLs. Clicking one opens it only if it is a regular, non-executable file inside the current workspace.

### Privacy, storage, and updates

- isochat sends requests directly to Isoquant using the configured API base URL, with no third-party relay. Every chat request includes `Isoquant-ZDR: required`.
- Chats, drafts, and settings stay on your device. The API key is stored securely by the operating system (Keychain on macOS, with a `0600` file fallback when no system secret store is available) and is only sent to the configured API base.
- To reset everything, use **Clear all chats** in Settings and remove the API key.

## Building from source

See [BUILD.md](./BUILD.md) for development setup, building the app, signing and notarizing, architecture notes, and tests.
