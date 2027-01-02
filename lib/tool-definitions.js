'use strict';

const TOOLS = [
  {
    group: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'file_list',
        description:
          'List files and directories inside the workspace. Paths are relative to the workspace root. The .git directory is skipped and symlinks are not followed. MEMORY.md at the workspace root is listed as "(agent memory — managed via memory tools)".',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative directory path. Omit or use "" for the workspace root.' },
            depth: { type: 'integer', description: 'How many directory levels to show (1-6, default 2).' },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'file_glob',
        description:
          'Find files in the workspace matching a glob pattern, returning sorted workspace-relative paths one per line. Supports *, **, and ? (for example "**/*.md" or "src/**/*.js"). Patterns without a slash match filenames at any depth; patterns with a slash match the full relative path. Skips symlinks, hard links, .git, temporary files, and .DS_Store. MEMORY.md at the workspace root is included with an "(agent memory — managed via memory tools)" annotation. Use file_list for directory structure and file sizes.',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Relative glob pattern, e.g. "**/*.js" or "docs/*.md". Supports *, **, and ?.' },
            path: { type: 'string', description: 'Optional relative directory or file to limit the search.' },
          },
          required: ['pattern'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'file_read',
        description:
          'Read a UTF-8 text file from the workspace. Returns line-numbered content (line number, tab, text). The line-number prefix is not part of the file; never include it in file_edit old_string. Large files are streamed in chunks: use offset and limit to page through lines, and each response is capped at 2 MB of returned line content.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the file.' },
            offset: { type: 'integer', description: '1-based first line to return (default 1).' },
            limit: { type: 'integer', description: 'Maximum number of lines to return (default 2000, max 5000). The returned chunk is also capped at 2 MB.' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'file_info',
        description:
          'Return metadata for a file or directory in the workspace without returning its contents: type, byte size, line count for UTF-8 text files up to 5 MB, whether a file is text or binary, the system `file` command description (for files), and last-modified time. MEMORY.md at the workspace root reports only its byte size, agent-memory annotation, and last-modified time. Symlink escapes and hard-linked files are refused. Use this to check size before reading or attaching.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the file or directory to inspect.' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'file_diff',
        description:
          'Compare two UTF-8 text files in the workspace and return a unified diff with 3 lines of context. Files are limited to 5 MB each. Reports when the files are identical; long diffs are truncated at 200,000 characters.',
        parameters: {
          type: 'object',
          properties: {
            path_a: { type: 'string', description: 'Relative path to the first file (shown as a/).' },
            path_b: { type: 'string', description: 'Relative path to the second file (shown as b/).' },
          },
          required: ['path_a', 'path_b'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'file_check_syntax',
        description:
          'Check the syntax of a UTF-8 file in the workspace without executing it. Supports JavaScript/JSX, TypeScript/TSX, JSON/JSONC, HTML/HTML5 (including html-validate rules plus inline script JavaScript and style CSS syntax), CSS, Python, YAML, XML/SVG, and CSV/TSV. JavaScript/JSX files and inline HTML scripts are also linted with ESLint for common errors such as undefined variables, duplicate keys, unreachable code, and unused variables. Returns diagnostics with file, line, column, and severity. Use this after writing or editing code or structured data to catch syntax and lint errors before replying. For HTML files, include the result’s Markdown link in your reply if the page is a site\'s starting page. Files are limited to 5 MB. This checks syntax and lint only, not runtime behavior, imports, or tests.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the file to check.' },
            language: {
              type: 'string',
              description:
                'Optional language override, usually inferred from the file extension. Supported: javascript, jsx, typescript, tsx, json, jsonc, html, css, python, yaml, xml, svg, csv, tsv.',
            },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'file_attach',
        description:
          'Attach a file from the workspace to this conversation so you can view it. PDFs with selectable text are returned as text; scanned/image-only PDFs are rendered as page images. Images (PNG, JPEG, WebP, GIF) and plain text files are also supported. Image files and rendered PDF page images are provided in the next user message.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to a PDF, image, or UTF-8 text file in the workspace.' },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'file_search',
        description:
          'Search text files in the workspace with a JavaScript regular expression. Returns matching lines as path:line: text. Skips binary files, symlinks, and .git.',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Regular expression to search for on each line.' },
            path: { type: 'string', description: 'Optional relative directory or file to limit the search.' },
            include: { type: 'string', description: 'Optional filename glob filter such as "*.md" or "src/**/*.js".' },
          },
          required: ['pattern'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'write',
    definition: {
      type: 'function',
      function: {
        name: 'file_write',
        description:
          'Create a new text file or completely replace an existing file in the workspace. For existing files, use file_patch when several separated sections change or file_edit for one small change; only rewrite the whole file when most of it changes or the file is small. After a successful write, include a Markdown file:// link to the file in your reply so the user can open it; the workspace absolute path is in the system prompt.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the file.' },
            content: { type: 'string', description: 'Full file content to write.' },
          },
          required: ['path', 'content'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'write',
    definition: {
      type: 'function',
      function: {
        name: 'file_edit',
        description:
          'Replace one exact text string in a workspace file. old_string must match the file exactly; it must be unique unless replace_all is true. Read the file first and copy its text without line-number prefixes. For multiple changes to the same file, use file_patch once instead of calling file_edit repeatedly. Large files are streamed and rewritten atomically; the edited file may be up to 50 MB. After a successful edit, include a Markdown file:// link to the file in your reply so the user can open it; the workspace absolute path is in the system prompt.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the file.' },
            old_string: { type: 'string', description: 'Exact existing text to replace.' },
            new_string: { type: 'string', description: 'Replacement text.' },
            replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match.' },
          },
          required: ['path', 'old_string', 'new_string'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'write',
    definition: {
      type: 'function',
      function: {
        name: 'file_patch',
        description:
          'Apply multiple exact text replacements to one workspace file in a single atomic operation. Use this for multi-section edits to an existing file instead of repeated file_edit calls or rewriting the whole file with file_write. Each edit is matched against the original file text, so earlier edits do not shift later matches. Edits must be disjoint and non-overlapping; if any edit is missing, ambiguous, or overlaps another, the file is left unchanged. old_string must match exactly and be unique unless replace_all is true for that edit. Read the file first and copy its text without line-number prefixes. Supports up to 100 edits and an edited file up to 50 MB. After a successful patch, include a Markdown file:// link to the file in your reply so the user can open it; the workspace absolute path is in the system prompt.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to the file.' },
            edits: {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              description: 'Non-overlapping exact replacements to apply against the original file.',
              items: {
                type: 'object',
                properties: {
                  old_string: { type: 'string', description: 'Exact existing text to replace.' },
                  new_string: { type: 'string', description: 'Replacement text.' },
                  replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match.' },
                },
                required: ['old_string', 'new_string'],
                additionalProperties: false,
              },
            },
          },
          required: ['path', 'edits'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'write',
    definition: {
      type: 'function',
      function: {
        name: 'file_move',
        description:
          'Move or rename a file or directory inside the workspace to a new relative path. Creates missing parent directories. Symlinks and hard-linked files are refused, and a directory cannot be moved into itself or its own subdirectory. Fails if the destination already exists unless overwrite is true; overwriting a directory only works when it is empty. To delete a file, move it into a Trash folder at the workspace root (for example, Trash/<filename>) and choose a unique name rather than overwriting; there is no separate delete tool. After a successful move, include a Markdown file:// link to the new path in your reply; the workspace absolute path is in the system prompt.',
        parameters: {
          type: 'object',
          properties: {
            source: { type: 'string', description: 'Relative path of the existing file or directory to move.' },
            destination: { type: 'string', description: 'New relative path for the file or directory.' },
            overwrite: { type: 'boolean', description: 'Replace an existing file or empty directory at the destination (default false).' },
          },
          required: ['source', 'destination'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'write',
    definition: {
      type: 'function',
      function: {
        name: 'file_convert',
        description:
          'Convert a file inside the workspace between .txt, .pdf, .docx, and .xlsx, inferred from the file extensions. Source and destination formats must differ; legacy .doc and .xls files are not supported. Use .xlsx to pull spreadsheet data in as tab-separated text (with sheet headings). Fails if the destination exists unless overwrite is true. After a successful conversion, include a Markdown file:// link to the destination in your reply.',
        parameters: {
          type: 'object',
          properties: {
            source: { type: 'string', description: 'Relative path of the existing file to convert.' },
            destination: { type: 'string', description: 'Relative path for the converted file. The extension selects the output format.' },
            overwrite: { type: 'boolean', description: 'Replace an existing file at the destination (default false).' },
          },
          required: ['source', 'destination'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'web',
    definition: {
      type: 'function',
      function: {
        name: 'web_search',
        description:
          'Search the web and return titles, URLs, and snippets. Use web_fetch to read a result page when needed.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query.' },
            max_results: { type: 'integer', description: 'Maximum number of results to return (1-10, default 5).' },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'web',
    definition: {
      type: 'function',
      function: {
        name: 'web_fetch',
        description:
          'Fetch a public web page and return its readable text with HTML stripped. Redirects are followed up to 5 hops; private and local network addresses are blocked. If the site blocks access with a Cloudflare challenge, use web_search to look for an official public API or API documentation for the site and fetch that endpoint instead if one is available.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'http:// or https:// URL to fetch.' },
            max_chars: { type: 'integer', description: 'Maximum characters of text to return (default 12000, max 30000).' },
          },
          required: ['url'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    groups: ['web', 'write'],
    definition: {
      type: 'function',
      function: {
        name: 'web_download',
        description:
          'Download a file from a public http:// or https:// URL and save it inside the workspace at a specific relative path. Supports any content type: text, images, video, audio, PDFs, archives, and other binary files up to 500 MB. Redirects are followed up to 5 hops; private and local network addresses are blocked. Requires both web and file access. Fails if the destination already exists unless overwrite is true. After a successful download, include a Markdown file:// link to the saved file in your reply.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'http:// or https:// URL of the file to download.' },
            path: { type: 'string', description: 'Relative path in the workspace where the downloaded file should be saved.' },
            overwrite: { type: 'boolean', description: 'Replace an existing file at the destination (default false).' },
          },
          required: ['url', 'path'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'time',
    definition: {
      type: 'function',
      function: {
        name: 'time_now',
        description:
          'Return the current local date and time from the user\'s device, including the current time zone, UTC offset, locale, and UTC ISO timestamp. Use only when the current date or time matters (for example, scheduling, elapsed time, or questions about "now"); do not mention the time otherwise. The time zone reflects the device at the moment of the call, so do not assume it from earlier messages.',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'skills',
    definition: {
      type: 'function',
      function: {
        name: 'skill_read',
        description:
          'Read the full instructions of a skill by id or name without applying it to the chat. Before starting a substantial task, read any skill from the system prompt\'s Available skills catalog that plausibly matches the user\'s request, then decide whether it genuinely fits.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Skill id from the Available skills catalog.' },
            name: { type: 'string', description: 'Skill name (case-insensitive match) if id is not provided.' },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'skills',
    definition: {
      type: 'function',
      function: {
        name: 'skill_apply',
        description:
          'Apply a skill to this chat so its instructions persist in the system prompt for subsequent turns. Only apply skills that genuinely fit the user\'s task after checking them with skill_read. Multiple complementary skills can be applied if needed.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Skill id from the Available skills catalog.' },
            name: { type: 'string', description: 'Skill name (case-insensitive match) if id is not provided.' },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'skills',
    definition: {
      type: 'function',
      function: {
        name: 'skill_unapply',
        description:
          'Remove a skill from this chat so it is no longer injected into future turns. Specify id or name to remove one skill, or omit both to clear all applied skills for this chat.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Skill id to remove.' },
            name: { type: 'string', description: 'Skill name (case-insensitive match) to remove if id is not provided.' },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'memory_read',
        description:
          'Read a section of MEMORY.md, the agent\'s long-term memory in the workspace, as line-numbered UTF-8 text. MEMORY.md has two sections: Core Memories (already included in your system prompt at session start) and Searchable Memories (detailed lower-frequency facts grouped by topic). Prefer memory_search first, then read only the lines you need. Avoid reading the whole file unless the user asks you to review or reorganize memory, or you are consolidating it with memory_replace/memory_write. Offset is a global MEMORY.md line number; omit it to start at the beginning of the selected section. Read before editing and copy exact text without line-number prefixes.',
        parameters: {
          type: 'object',
          properties: {
            section: { type: 'string', enum: ['searchable', 'core', 'all'], description: 'Section to read: searchable (default), core, or all.' },
            offset: { type: 'integer', description: 'Optional 1-based global line number to start at. Omit to start at the beginning of the selected section.' },
            limit: { type: 'integer', description: 'Maximum number of lines to return (default 60, max 2000).' },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'memory_search',
        description:
          'Search MEMORY.md (the agent\'s long-term memory) case-insensitively and return matching entries with nearby context lines, section/topic headings, and line numbers. Use this before memory_read or before adding a memory. An exact phrase is matched when possible; otherwise all query terms must appear in the entry or its headings. Core Memories is already in your system prompt, but search covers the whole file. Keep it as the first step instead of reading the entire file.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Short keywords or phrase to search for in MEMORY.md (case-insensitive; all terms must match if no exact phrase matches).' },
            max_results: { type: 'integer', description: 'Maximum number of matching entries to return (1-20, default 10).' },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'memory_add',
        description:
          'Add a concise, durable memory to MEMORY.md in the workspace. Save rarely: only facts or preferences likely to matter in future sessions, never transient conversation details, guesses, or secrets. Core Memories is for a small set of high-level facts needed every session (max 30 non-empty lines / 2000 characters); put detailed or lower-frequency facts in Searchable Memories. One fact per line; include a few natural keywords on the same line for searchable entries, e.g. "(keywords: coffee, espresso, morning)". Search first for an existing related entry and use memory_replace to update or merge instead of duplicating. In Searchable Memories, new entries are placed after a similar existing entry when one is found; use after to place immediately after an exact existing line (without line numbers) or to group related entries under a topic. The file is limited to 64 KB.',
        parameters: {
          type: 'object',
          properties: {
            section: { type: 'string', enum: ['core', 'searchable'], description: 'Target section: core for high-level facts needed every session, or searchable for detailed/lower-frequency facts (default searchable).' },
            content: { type: 'string', description: 'One or more Markdown lines to add; one fact per line. Do not include top-level (#) headings.' },
            after: { type: 'string', description: 'Optional exact existing line in the same section to insert immediately after (without line numbers). Must match one line uniquely. Omit to auto-place near a related Searchable entry or append to the section.' },
          },
          required: ['content'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'memory_replace',
        description:
          'Replace one exact text string in MEMORY.md, for correcting or merging memories. old_string must match the file exactly and be unique unless replace_all is true. Read the relevant lines first and copy the exact text without line-number prefixes. Keep Core Memories within 30 non-empty lines / 2000 characters and the file under 64 KB.',
        parameters: {
          type: 'object',
          properties: {
            old_string: { type: 'string', description: 'Exact existing text in MEMORY.md to replace.' },
            new_string: { type: 'string', description: 'Replacement text.' },
            replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match (default false).' },
          },
          required: ['old_string', 'new_string'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'memory_write',
        description:
          'Replace the full contents of MEMORY.md to curate, consolidate, or restructure it. Prefer memory_replace for normal updates; read the whole file first if using this. Preserve the "# Core Memories" and "# Searchable Memories" sections, keep Core within 30 non-empty lines / 2000 characters, and keep the file under 64 KB.',
        parameters: {
          type: 'object',
          properties: {
            content: { type: 'string', description: 'Full new contents of MEMORY.md.' },
          },
          required: ['content'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'persona_list',
        description:
          'List all saved personas on this device (id, name, short description) and show which persona is currently active for this chat. Call this before creating or editing a persona so you can decide whether to edit the current persona, switch to an existing matching persona, or create a new one.',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'persona_read',
        description:
          'Read the full instructions of a saved persona by id or name. Omit both id and name to read the persona currently active for this chat.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Persona id from persona_list.' },
            name: { type: 'string', description: 'Persona name (case-insensitive match) if id is not provided.' },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'persona_add',
        description:
          'Create a new saved persona and optionally switch this chat to it (activate defaults to true). Use this when the user asks you to be something distinct from existing personas. Apply the persona immediately and briefly confirm what was created.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Short persona name (max 80 characters), e.g. "Pirate" or "Strict Editor".' },
            description: { type: 'string', description: 'Optional short summary (max 240 characters).' },
            instructions: { type: 'string', description: 'Full persona, tone, and working-style instructions (max 20,000 characters).' },
            activate: { type: 'boolean', description: 'Whether to make this persona active for the current chat (default true).' },
          },
          required: ['name', 'instructions'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'persona_edit',
        description:
          'Edit an existing saved persona and/or switch the current chat to it. Identify the persona by id or name (or omit both to target the currently active persona). Provide any fields to update (name, description, instructions), or set activate: true with no content changes to switch this chat to an existing persona. Pass id: "" with activate: true to clear the active persona (switch to No Persona, the default with no custom persona instructions).',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Persona id to edit or activate, or "" with activate: true to switch to No Persona (no custom persona).' },
            name: { type: 'string', description: 'New name for the persona (when id is given), or the existing persona name to look up (when id is omitted).' },
            new_name: { type: 'string', description: 'Optional new name when looking up by existing name.' },
            description: { type: 'string', description: 'Optional updated short summary (max 240 characters).' },
            instructions: { type: 'string', description: 'Optional complete updated instructions for the persona (max 20,000 characters).' },
            activate: { type: 'boolean', description: 'If true, make this persona active for the current chat.' },
          },
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'cron_create',
        description:
          'Create a scheduled job that starts a fresh session with a user message at the scheduled time. Provide exactly one of schedule (recurring) or run_at (one-off). Recurring schedules use standard 5-field cron (minute hour day-of-month month day-of-week) or @hourly/@daily/@weekly/@monthly/@yearly, interpreted in the device\'s current local time zone. One-off jobs use an ISO 8601 date-time and are deleted automatically after they run. Jobs run only while isochat is open and the computer is awake; each firing uses a fresh session with your enabled tools. Write a self-contained prompt describing what to check, what counts as noteworthy, and whether to call notify_user. For one-off jobs, call time_now first so you can give run_at with the correct local date, time, and UTC offset.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Short human-readable job name (max 80 characters).' },
            schedule: { type: 'string', description: 'Recurring schedule: standard 5-field cron expression such as "0 8 * * *" (daily at 08:00 local time), or @hourly/@daily/@weekly/@monthly/@yearly. Do not combine with run_at.' },
            run_at: { type: 'string', description: 'One-off run time as an ISO 8601 date-time, such as "2026-12-29T09:00:00-08:00" or "2026-12-29T17:00:00Z". Must be in the future. If no UTC offset is included, it is interpreted in the device\'s current local time zone. Do not combine with schedule.' },
            prompt: { type: 'string', description: 'Self-contained instruction sent as the first user message when the job fires.' },
            enabled: { type: 'boolean', description: 'Whether the job is active immediately (default true).' },
          },
          required: ['name', 'prompt'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'cron_list',
        description:
          'List all configured cron jobs with their ids, schedules (or one-off run time), enabled state, next run, last run status, and last session id. Schedules are interpreted in the device\'s current local time zone. One-off jobs are removed automatically after they run.',
        parameters: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'cron_update',
        description:
          'Update a cron job\'s name, timing, prompt, or enabled state. Use cron_list first to find the id. Set schedule to make it recurring, or run_at to make it a one-off; do not set both. Changing the timing or re-enabling a recurring job computes the next run from now; disabling clears the next run. One-off jobs are deleted automatically after they run. Cron sessions cannot use this tool.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Cron job id from cron_list.' },
            name: { type: 'string', description: 'New human-readable job name.' },
            schedule: { type: 'string', description: 'New recurring standard 5-field cron expression or supported macro.' },
            run_at: { type: 'string', description: 'New one-off ISO 8601 date-time in the future (with or without a UTC offset).' },
            prompt: { type: 'string', description: 'New self-contained job prompt.' },
            enabled: { type: 'boolean', description: 'Set false to pause the job or true to enable it.' },
          },
          required: ['id'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'cron_delete',
        description:
          'Delete a cron job so it no longer runs. Use cron_list first to find the id. Existing scheduled sessions remain in history until retention removes them.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Cron job id from cron_list.' },
          },
          required: ['id'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'cron_run_now',
        description:
          'Start a fresh scheduled session for an existing cron job immediately, without waiting for its schedule. Useful for testing a job. Fails if the job is already running. Cron sessions cannot use this tool.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Cron job id from cron_list.' },
          },
          required: ['id'],
          additionalProperties: false,
        },
      },
    },
  },
  {
    group: 'agent',
    definition: {
      type: 'function',
      function: {
        name: 'notify_user',
        description:
          'Send an on-device app notification linked to the current scheduled session. Available only inside cron sessions. Use this only when the job finds something genuinely useful, new, or urgent enough to interrupt the user; otherwise finish quietly without notifying. The notification title and body should summarize the single most important finding; full details stay in the linked session.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Short notification title (max 80 characters).' },
            body: { type: 'string', description: 'Notification body summarizing the finding (max 500 characters).' },
          },
          required: ['title', 'body'],
          additionalProperties: false,
        },
      },
    },
  },
];

function toolGroups(tool) {
  return Array.isArray(tool.groups) ? tool.groups : [tool.group];
}

function toolAllowed(tool, { allowFiles = true, allowWeb = true, allowAgent = false } = {}) {
  const groups = toolGroups(tool);
  if ((groups.includes('read') || groups.includes('write')) && !allowFiles) return false;
  if (groups.includes('web') && !allowWeb) return false;
  if (groups.includes('agent') && !allowAgent) return false;
  return true;
}

function getToolDefinitions({ allowFiles = true, allowWeb = true, allowAgent = false } = {}) {
  return TOOLS.filter((tool) => toolAllowed(tool, { allowFiles, allowWeb, allowAgent })).map((tool) => tool.definition);
}

function findTool(name) {
  return TOOLS.find((tool) => tool.definition.function.name === name) || null;
}

module.exports = {
  TOOLS,
  toolGroups,
  toolAllowed,
  getToolDefinitions,
  findTool,
};
