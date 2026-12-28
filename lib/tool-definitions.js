'use strict';

const TOOLS = [
  {
    group: 'read',
    definition: {
      type: 'function',
      function: {
        name: 'list_files',
        description:
          'List files and directories inside the workspace. Paths are relative to the workspace root. The .git directory is skipped and symlinks are not followed.',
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
        name: 'read_file',
        description:
          'Read a UTF-8 text file from the workspace. Returns line-numbered content (line number, tab, text). The line-number prefix is not part of the file; never include it in edit_file old_string. Large files are streamed in chunks: use offset and limit to page through lines, and each response is capped at 2 MB of returned line content.',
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
          'Return metadata for a file or directory in the workspace without returning its contents: type, byte size, line count for UTF-8 text files up to 5 MB, whether a file is text or binary, the system `file` command description (for files), and last-modified time. Symlink escapes and hard-linked files are refused. Use this to check size before reading or attaching.',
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
        name: 'check_syntax',
        description:
          'Check the syntax of a UTF-8 file in the workspace without executing it. Supports JavaScript/JSX, TypeScript/TSX, JSON/JSONC, HTML/HTML5 (including html-validate rules plus inline script JavaScript and style CSS syntax), CSS, Python, YAML, XML/SVG, and CSV/TSV. Returns diagnostics with file, line, column, and severity. Use this after writing or editing code or structured data to catch syntax errors before replying. Files are limited to 5 MB. This checks syntax only, not runtime behavior, imports, or tests.',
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
        name: 'attach_file',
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
        name: 'search_files',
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
        name: 'write_file',
        description:
          'Create a new text file or completely replace an existing file in the workspace. For existing files, use patch_file when several separated sections change or edit_file for one small change; only rewrite the whole file when most of it changes or the file is small. After a successful write, include a Markdown file:// link to the file in your reply so the user can open it; the workspace absolute path is in the system prompt.',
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
        name: 'edit_file',
        description:
          'Replace one exact text string in a workspace file. old_string must match the file exactly; it must be unique unless replace_all is true. Read the file first and copy its text without line-number prefixes. For multiple changes to the same file, use patch_file once instead of calling edit_file repeatedly. Large files are streamed and rewritten atomically; the edited file may be up to 50 MB. After a successful edit, include a Markdown file:// link to the file in your reply so the user can open it; the workspace absolute path is in the system prompt.',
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
        name: 'patch_file',
        description:
          'Apply multiple exact text replacements to one workspace file in a single atomic operation. Use this for multi-section edits to an existing file instead of repeated edit_file calls or rewriting the whole file with write_file. Each edit is matched against the original file text, so earlier edits do not shift later matches. Edits must be disjoint and non-overlapping; if any edit is missing, ambiguous, or overlaps another, the file is left unchanged. old_string must match exactly and be unique unless replace_all is true for that edit. Read the file first and copy its text without line-number prefixes. Supports up to 100 edits and an edited file up to 50 MB. After a successful patch, include a Markdown file:// link to the file in your reply so the user can open it; the workspace absolute path is in the system prompt.',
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
        name: 'move_file',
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
          'Convert a file inside the workspace between .txt, .pdf, and .docx, inferred from the file extensions. Source and destination formats must differ; legacy .doc files are not supported. Fails if the destination exists unless overwrite is true. After a successful conversion, include a Markdown file:// link to the destination in your reply.',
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
          'Search the web and return titles, URLs, and snippets. Use fetch_url to read a result page when needed.',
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
        name: 'fetch_url',
        description:
          'Fetch a public web page and return its readable text with HTML stripped. Redirects are followed up to 5 hops; private and local network addresses are blocked.',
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
        name: 'get_current_time',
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
];

function toolGroups(tool) {
  return Array.isArray(tool.groups) ? tool.groups : [tool.group];
}

function toolAllowed(tool, { allowFiles = true, allowWeb = true } = {}) {
  const groups = toolGroups(tool);
  if ((groups.includes('read') || groups.includes('write')) && !allowFiles) return false;
  if (groups.includes('web') && !allowWeb) return false;
  return true;
}

function getToolDefinitions({ allowFiles = true, allowWeb = true } = {}) {
  return TOOLS.filter((tool) => toolAllowed(tool, { allowFiles, allowWeb })).map((tool) => tool.definition);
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
