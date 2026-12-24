/*
 * Pure Markdown renderer shared between the renderer (classic script) and
 * Node tests (CommonJS).
 */
(function (root) {
  'use strict';

  const sanitize = (typeof module !== 'undefined' && module.exports)
    ? require('./sanitize')
    : (root && root.ISOCHAT_SANITIZE) || {};
  const escapeHtml = sanitize.escapeHtml || ((value) => String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])));

  function renderInline(text) {
    const codeSpans = [];
    let value = String(text).replace(/`([^`\n]+)`/g, (_match, code) => {
      const index = codeSpans.push(code) - 1;
      return `\u0000${index}\u0000`;
    });
    const links = [];
    value = value.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_match, label, rawUrl) => {
      if (!/^(https?:|mailto:|file:)/i.test(rawUrl)) return label;
      const index = links.push({ label, url: rawUrl }) - 1;
      return `\u0001${index}\u0001`;
    });
    value = escapeHtml(value);
    value = value.replace(/\u0001(\d+)\u0001/g, (_match, index) => {
      const link = links[Number(index)];
      if (!link) return '';
      return `<a href="${escapeHtml(link.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.label)}</a>`;
    });
    value = value
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
      .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
      .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>')
      .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
    value = value.replace(/\n/g, '<br>');
    value = value.replace(/\u0000(\d+)\u0000/g, (_match, index) => `<code>${escapeHtml(codeSpans[Number(index)] ?? '')}</code>`);
    return value;
  }

  function isTableSeparator(line) {
    return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
  }

  function splitTableRow(line) {
    return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
  }

  const codeLanguageAliases = (() => {
    const aliases = new Map();
    const highlighter = root.hljs;
    if (!highlighter || typeof highlighter.listLanguages !== 'function') return aliases;
    const names = highlighter.listLanguages();
    for (const name of names) aliases.set(String(name).toLowerCase(), name);
    for (const name of names) {
      const definition = highlighter.getLanguage(name);
      for (const alias of (definition && definition.aliases) || []) {
        const key = String(alias).toLowerCase();
        if (!aliases.has(key)) aliases.set(key, name);
      }
    }
    return aliases;
  })();

  function highlightCode(code, lang) {
    const language = codeLanguageAliases.get(String(lang || '').trim().toLowerCase());
    if (language && root.hljs) {
      try {
        return root.hljs.highlight(code, { language, ignoreIllegals: true }).value;
      } catch (_error) {
        // Fall back to plain escaped code below.
      }
    }
    return escapeHtml(code);
  }

  function renderMarkdown(source, { copyIcon = '' } = {}) {
    const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
    let html = '';
    let paragraph = [];
    let quoteLines = [];
    let listTag = null;
    let listItems = [];
    let listStart = 1;

    const flushParagraph = () => {
      if (!paragraph.length) return;
      html += `<p>${paragraph.map((line) => renderInline(line)).join('<br>')}</p>`;
      paragraph = [];
    };
    const flushQuote = () => {
      if (!quoteLines.length) return;
      html += `<blockquote>${renderMarkdown(quoteLines.join('\n'))}</blockquote>`;
      quoteLines = [];
    };
    const flushList = () => {
      if (!listTag) return;
      const startAttr = listTag === 'ol' && listStart !== 1 ? ` start="${listStart}"` : '';
      html += `<${listTag}${startAttr}>${listItems.map((item) => `<li>${renderInline(item)}</li>`).join('')}</${listTag}>`;
      listTag = null;
      listItems = [];
      listStart = 1;
    };
    const flushAll = () => {
      flushParagraph();
      flushQuote();
      flushList();
    };

    let i = 0;
    while (i < lines.length) {
      const line = lines[i];

      const fence = line.match(/^\s*```([\w#+.-]*)\s*$/);
      if (fence) {
        flushAll();
        const lang = fence[1] || 'text';
        const code = [];
        i += 1;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
          code.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        html += `<div class="code-block"><div class="code-head"><span>${escapeHtml(lang)}</span><button type="button" class="copy-code" title="Copy code to the clipboard">${copyIcon}<span>Copy</span></button></div><pre><code class="hljs">${highlightCode(code.join('\n'), lang)}</code></pre></div>`;
        continue;
      }

      if (!line.trim()) {
        flushAll();
        i += 1;
        continue;
      }

      if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        flushAll();
        html += '<hr>';
        i += 1;
        continue;
      }

      const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
      if (heading) {
        flushAll();
        const level = heading[1].length;
        html += `<h${level}>${renderInline(heading[2])}</h${level}>`;
        i += 1;
        continue;
      }

      if (/^\s{0,3}>\s?/.test(line)) {
        flushParagraph();
        flushList();
        while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
          i += 1;
        }
        flushQuote();
        continue;
      }

      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        flushAll();
        const headers = splitTableRow(line);
        const alignments = splitTableRow(lines[i + 1]).map((cell) => {
          if (cell.startsWith(':') && cell.endsWith(':')) return 'center';
          if (cell.endsWith(':')) return 'right';
          return 'left';
        });
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(splitTableRow(lines[i]));
          i += 1;
        }
        const head = headers.map((cell, col) => `<th style="text-align:${alignments[col] || 'left'}">${renderInline(cell)}</th>`).join('');
        const body = rows.map((row) => `<tr>${headers.map((_cell, col) => `<td style="text-align:${alignments[col] || 'left'}">${renderInline(row[col] || '')}</td>`).join('')}</tr>`).join('');
        html += `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
        continue;
      }

      const listItem = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
      if (listItem) {
        flushParagraph();
        flushQuote();
        const ordered = /\d/.test(listItem[1]);
        const tag = ordered ? 'ol' : 'ul';
        if (listTag !== tag) {
          flushList();
          listTag = tag;
          listStart = ordered ? parseInt(listItem[1], 10) : 1;
        }
        let content = listItem[2];
        i += 1;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) {
          content += `\n${lines[i].trim()}`;
          i += 1;
        }
        listItems.push(content);
        continue;
      }

      flushQuote();
      flushList();
      paragraph.push(line.trim());
      i += 1;
    }

    flushAll();
    return html;
  }

  // ---------------------------------------------------------------------
  // Empty state & model header
  // ---------------------------------------------------------------------

  const api = {
    renderInline,
    isTableSeparator,
    splitTableRow,
    highlightCode,
    renderMarkdown,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.ISOCHAT_MARKDOWN = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
