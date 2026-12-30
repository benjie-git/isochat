# isochat

**A quiet, local-first desktop chat client for [Isoquant](https://isoquant.ai).**

isochat is a focused single-window macOS app for chatting with Isoquant's models. Choose a model and reasoning effort, attach images, PDFs, or text files, and use optional web and file tools when you need them. Requests go directly from your Mac to Isoquant using their Zero Data Retention mode to keep your data private.

A guiding design principle of isochat is to be a **safe chat harness**: it only talks to LLM servers that respect **Zero Data Retention** policies and won't steal your data.  It has tools and can work with files in your Workspace, but is built so that the model doesn't get full control of your computer, and therefore can't accidentally delete your whole user account, or access and upload your secrets.  We aim to run a strictly horror-story-free operation.

![isochat desktop app](./screen.png)

## Getting started

1. Download the latest macOS release from [GitHub Releases](https://github.com/benjie-git/isochat/releases/latest).
2. Open isochat and add your Isoquant API key in **Settings** (`Cmd+,` / `Ctrl+,`).
3. Pick a model and reasoning effort, then start chatting.

## Features

### Chatting

- Streaming responses with a collapsible reasoning trace, Markdown rendering with per-language syntax highlighting in code blocks, and code-block copy. Chat requests use each model's high output budget (DeepSeek V4.1 Flash: 393,216 tokens; GLM-5.3-Flash: 131,072 tokens) so long reasoning and tool calls can finish without stopping; if the model or API still hits an output limit, isochat continues automatically, including for interrupted tool calls.
- Multiple chats can respond in parallel. Switching chats never interrupts a response, and chats with an active response show an indicator in the sidebar.
- **Interject while a response is running:** type and send while the current turn is still processing. Your message is queued and sent at the next break — after tool calls return, when the model reaches its output limit, or when the current response finishes (or you press Stop).
- **Rewind/Edit** on the latest assistant turn removes that turn and the preceding user message, and puts the prompt and attachments back in the composer so you can reword and resend. Rewinding a turn that used `file_write`, `file_edit`, or `file_patch` asks for confirmation because file changes are not reverted. An **Undo Rewind** button appears where the turn was removed (multiple rewinds undo oldest-first) and remains until you send a new message.
- Chat session history is stored locally, with rename, delete, and clear-all.
- **Background model-driven compaction:** at 80% of a configurable soft context limit, a turn ends with a background check-in so compaction can be ready before the next turn; if context is still above 80% when the next turn starts, it checks in again with the upcoming user message as context (the main chat stays unaware of compaction and its prompt/tools remain cache-friendly). The session sees the eligible older messages and decides whether to compress, how much to compress, and writes its own durable summary; if it declines, it is checked again next turn. At 125% of the soft limit compaction is required, with the background summarizer as a fallback. Only one background compaction session runs per chat at a time. The latest turn is always kept whole, and the compactor is nudged to keep the last 2 turns uncompacted unless it really thinks the second-to-last turn should be compacted. A **Compact now** button in Settings runs compaction manually.

### Skills

- **Skills** are reusable instructions for a type of task. Choose at most one active skill per chat with the sparkle button left of the paperclip in the composer; once chosen, a skill pill appears above the composer and stays with that chat, and can be changed or removed at any time (the × inside the pill clears it).
- Two example skills—**Build a website** and **Copy-edit a screenplay**—are added to the library automatically once, on first launch. The copy-editing skill leaves the original script untouched and writes a separate HTML report of typos, grammar, duplicated words, name inconsistencies, formatting, clarity, and continuity issues with proposed fixes. Deleted examples are not re-added while any skills remain, but if you delete every skill, the initial examples are restored on the next app launch.
- The sparkle button and skill pill open the same chooser and library. The active skill is marked **Selected**; click a skill to use it for the current chat, or choose the **No skill** row at the bottom to chat without one. Click **Edit** to change a skill, or to **Delete** it or **Duplicate** it from the edit panel. Each skill has a name, a short description, and instructions.
- Skills are stored in the app on this device, not in the workspace. Selecting a skill affects only the system prompt and context estimate for that chat; it cannot grant tool permissions or change app safety rules.
- Skills are selected manually only; isochat never auto-applies a skill.

### Attachments

- Attach up to 6 images (PNG, JPEG, WebP, GIF), PDFs, or plain text/code files per message. Files without a filename extension are also accepted when they decode as readable UTF-8 text; readability is checked when the file is attached. Files with unsupported extensions or media types (such as `.avi` video) are rejected as unsupported.
- Large images are downscaled to a 2048 px longest side and encoded as WebP before being sent/stored.
- Text PDFs are extracted locally and sent as text with page markers. PDFs are limited to 25 MB; up to 200 pages / 300,000 characters are extracted per file, with anything beyond that truncated.
- Scanned or image-only PDFs are rendered locally as up to 10 JPEG page images (1800 px longest side) and sent to vision-capable models. OCR is not performed.
- Password-protected or damaged PDFs are rejected with an explanation. Word, RTF, and other office formats are not supported yet.
- Drag and drop files onto the window to attach them.
- You can also place files into the isochat workspace folder, and then just mention them in your chat.  isochat will find them itself.

### Agent tools

Tools are controlled by three independent switches in **Settings**:

- **Enable Web Search** adds `web_search` and `web_fetch` for public web pages. When file access is also enabled, it adds `web_download`, which saves a public web file (text, images, video, audio, PDFs, archives, or other binary files, up to 500 MB) to a relative path in your workspace.
- **Enable File Access** adds `file_list`, `file_glob`, `file_read`, `file_info`, `file_diff`, `file_convert`, `file_check_syntax`, `file_search`, `file_write`, `file_edit`, `file_patch`, `file_move`, and `file_attach`, sandboxed to one workspace folder. The folder defaults to `~/Documents/isochat` and can be changed in Settings, with an **Open in Finder** button beside the path. When file access is enabled, a **Workspace** button in the sidebar opens the folder in Finder.
- **Enable Agentic Mode** (off by default) adds `AGENT.md` persona injection, `memory_*` tools for `MEMORY.md`, `cron_*` tools, and a built-in local cron engine. `AGENT.md` and `MEMORY.md` live in the workspace. `MEMORY.md` is listed by `file_list` and `file_glob` with an agent-memory annotation, and `file_info` reports its size and modification time, but its contents stay protected from regular file read/write/edit/search tools (use the memory tools for `MEMORY.md`, or edit `AGENT.md` directly). When Agentic Mode is enabled, **Settings → Edit persona & memory…** opens an in-app editor for both files. `MEMORY.md` has two sections: `# Core Memories` (high-level durable facts, capped at 30 non-empty lines / 2,000 characters) and `# Searchable Memories` (topic-grouped details with keywords). All Core Memories are captured into each chat at session start and included in its system prompt, so later memory edits do not invalidate the prompt cache. `memory_search` returns matching entries with nearby context (exact phrase first, then all query terms); `memory_read` is section-aware and defaults to a 60-line window of Searchable Memories; `memory_add` places Searchable entries near related ones or after an exact `after` line and rejects duplicates and Core cap overflow; `memory_replace` and `memory_write` curate the file (64 KB cap). Agentic Mode may run a quiet background memory-consolidation pass after memory writes when thresholds are met (memory size/entries, age, or additions), with a hidden session restricted to memory tools, low reasoning effort, and a one-generation local backup. Recurring cron jobs use standard 5-field expressions or `@hourly`/`@daily`/`@weekly`/`@monthly`/`@yearly` in the device's current local time zone; one-off jobs use `run_at` (ISO 8601 date-time) and are deleted automatically after they run. Any job that has no future occurrence is removed rather than left paused. Each run starts a fresh session with `AGENT.md`, memory tools, and the other enabled tools, and can call `notify_user` to show an on-device notification linked to that session. Missed runs are coalesced to at most one catch-up run per job on launch/resume; jobs run only while the app is open and the computer is awake (on iOS, only while the app is active), and they use your API credits. Cron sessions appear below the **Scheduled jobs** row in a collapsible **Job sessions** sidebar section; when Agentic Mode is enabled the sticky jobs row opens the jobs manager. The newest 64 sessions are kept and sessions older than 30 days are pruned. Scheduled sessions are read-only in the UI: the message field, skill picker, attachments, paste/drop, retry, continue, and rewind actions are disabled.
- `file_info` reports metadata for a workspace file or directory without returning its contents: type, byte size, line count for UTF-8 text files up to 5 MB, text vs binary classification, the system `file` command description of the format (for regular files), and last-modified time. The `file` command is invoked directly without a shell, with a short timeout and a minimal environment.
- `file_diff` compares two UTF-8 text files in the workspace and returns a unified diff with 3 lines of context; files are limited to 5 MB each and long diffs are truncated.
- `file_convert` converts between `.txt`, `.pdf`, and `.docx` inside the workspace; source and destination formats must differ, and legacy `.doc` files are rejected with a message to save as `.docx`. Conversion runs locally with no external apps, limits archive/docx extraction sizes, and refuses to overwrite an existing destination unless `overwrite` is true. PDF output uses PDFKit with an embedded Liberation Sans Unicode font, so text in scripts covered by that font (including Latin, Greek, and Cyrillic) is preserved rather than replaced.
- `file_check_syntax` validates a workspace file without executing it and returns file, line, column, and severity for each problem. It supports JavaScript/JSX, TypeScript/TSX, JSON/JSONC, HTML (using `html-validate` rules plus JavaScript syntax in inline `<script>` blocks and CSS syntax in `<style>` blocks), CSS, Python, YAML, XML/SVG, and CSV/TSV, inferred from the extension or an optional language override. It checks syntax only, not runtime behavior, imports, or tests.
- `file_attach` lets the model view a workspace PDF, image, or text file. PDFs with selectable text come back as text; images and scanned PDFs are added to the conversation as images after the tool result.
- `file_patch` applies up to 100 non-overlapping exact text replacements to one existing file atomically; if any edit is missing, ambiguous, or overlaps another, the file is left unchanged. Each edit is matched against the original file text, so earlier edits do not shift later matches.
- `file_move` renames or moves a regular file, creates missing parent folders, and refuses to overwrite an existing destination unless `overwrite` is true.
- Tool calls appear live as collapsible cards inside the assistant's reasoning section while they are being prepared and while they run, and are saved with the chat history. Up to 256 tool-call rounds are allowed per assistant reply. Stop cancels both the network request and any active tool. If a reply stops at the output limit or the tool-call limit, or you stop it manually, the latest assistant message offers a **Continue** button that starts a fresh response from where it stopped (with a new tool-call budget). **Try again** on an error that occurred after partial output (for example, a network disconnect during long thinking) likewise continues from the incomplete reasoning, partial answer, or interrupted tool draft instead of discarding it.
- File tools use paths relative to the workspace, reject absolute paths, `..`, binary files where text is expected, symlink escapes, and hard-linked files, and never expose shell or delete operations. The workspace cannot be the filesystem root, your home directory, or an ancestor of your home directory; broad folders show a warning before saving.
- `file_read` streams large files and returns up to a 2 MB chunk of lines per call using `offset` and `limit`; `file_edit` streams large files and rewrites them atomically, up to 50 MB; `file_patch` reads, applies, and atomically rewrites files up to 50 MB. New text files created with `file_write` are capped at 2 MB. `file_check_syntax` reads the whole file and is capped at 5 MB. Text attachments are capped at 256 KB, PDF attachments at 25 MB, image attachments at 8 MB, and web downloads at 500 MB. Search/list results are capped.
- Web tools block localhost, private, link-local, and metadata addresses, including across redirects. `web_download` requires both web and file access.
- Files written, moved, or downloaded are linked in the chat with `file://` URLs. Clicking one opens it only if it is a regular, non-executable file inside the current workspace.

### Privacy, storage, and updates

- isochat sends requests directly to Isoquant using the configured API base URL, with no third-party relay. Every chat request includes `Isoquant-ZDR: required`.
- Chats, drafts, and settings stay on your device. The API key is stored securely by the operating system (Keychain on macOS, with a `0600` file fallback when no system secret store is available) and is only sent to the configured API base.
- To reset everything, use **Clear all chats** in Settings and remove the API key.

## Building from source

See [BUILD.md](./BUILD.md) for development setup, building the app, signing and notarizing, architecture notes, and tests.
