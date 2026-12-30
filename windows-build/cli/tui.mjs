import { stdin, stdout } from 'node:process';

const ESC = '\x1b[';
const RESET = `${ESC}0m`;
const BOLD = `${ESC}1m`;
const ITALIC = `${ESC}3m`;
const UNDERLINE = `${ESC}4m`;

const COMMANDS = [
  ['/help', 'Show keys, tools, commands, and views'],
  ['/dashboard', 'Open the live system dashboard'],
  ['/models', 'Browse and select models'],
  ['/workers', 'Inspect enrolled worker nodes'],
  ['/service', 'Manage the sign-in worker service'],
  ['/chat', 'Return to the chat view'],
  ['/copy', 'Copy the last assistant answer'],
  ['/mouse', 'Toggle mouse capture: /mouse on|off'],
  ['/status', 'Show connection, model, workspace, and usage'],
  ['/clear', 'Clear the transcript view'],
  ['/reset', 'Clear conversation history'],
  ['/model', 'Switch model: /model <id>'],
  ['/tools', 'Toggle local tools: /tools on|off'],
  ['/task', 'Send through distributed workers: /task <prompt>'],
  ['/exit', 'Quit RACoN']
];

const VIEWS = ['chat', 'dashboard', 'models', 'workers', 'service'];

const WIDE_RANGES = [
  [0x1100, 0x115f], [0x2329, 0x232a], [0x2e80, 0xa4cf], [0xac00, 0xd7a3],
  [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60],
  [0xffe0, 0xffe6], [0x1f300, 0x1f64f], [0x1f900, 0x1f9ff], [0x1f680, 0x1f6ff],
  [0x1f1e6, 0x1f1ff], [0x2600, 0x26ff], [0x2700, 0x27bf]
];
const ZERO_WIDTH = /[\u0300-\u036f\u200d\ufe0e\ufe0f]/u;
const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const OSC_PATTERN = /\x1b\][^\x07]*(?:\x07|\x1b\\)/g;
const CONTROL_PATTERN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const SPINNER_ASCII = ['|', '/', '-', '\\'];
const CARET = '▍';
const CARET_ASCII = '_';
const BULLET = '•';
const BULLET_ASCII = '-';
const SELECT = '▌';
const SELECT_ASCII = '>';

const BRAND_LOGO = [
  '██████╗  █████╗  ██████╗ ██████╗ ███╗   ██╗',
  '██╔══██╗██╔══██╗██╔════╝██╔═══██╗████╗  ██║',
  '██████╔╝███████║██║     ██║   ██║██╔██╗ ██║',
  '██╔══██╗██╔══██║██║     ██║   ██║██║╚██╗██║',
  '██║  ██║██║  ██║╚██████╗╚██████╔╝██║ ╚████║',
  '╚═╝  ╚═╝╚═╝  ╚═╝ ╚═════╝ ╚═════╝ ╚═╝  ╚═══╝'
];
const BRAND_LOGO_ASCII = [
  ' ____    _    ____  ___  _   _',
  '|  _ \\  / \\  / ___|| _ \\| \\ | |',
  '| |_) |/ _ \\| |    | | | |  \\| |',
  '|  _ </ ___ \\ |___ | |_| | |\\  |',
  '|_| \\_\\_/   \\_\\____||___/|_| \\_|'
];

export function sanitizeText(value) {
  return String(value ?? '')
    .replace(OSC_PATTERN, '')
    .replace(ANSI_PATTERN, '')
    .replace(/\x1b[()][0-9A-Za-z]/g, '')
    .replace(/\x1b/g, '')
    .replace(CONTROL_PATTERN, '');
}

function stripAnsi(value) {
  return String(value ?? '').replace(ANSI_PATTERN, '');
}

export function displayWidth(value) {
  const text = stripAnsi(value);
  const segments = typeof Intl !== 'undefined' && Intl.Segmenter
    ? [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)]
    : [...text];
  let width = 0;
  for (const segment of segments) {
    const piece = typeof segment === 'string' ? segment : segment.segment;
    let graphemeWidth = 0;
    for (const char of [...piece]) {
      if (ZERO_WIDTH.test(char)) continue;
      const code = char.codePointAt(0) || 0;
      graphemeWidth = Math.max(
        graphemeWidth,
        WIDE_RANGES.some(([low, high]) => code >= low && code <= high) ? 2 : 1
      );
    }
    width += graphemeWidth;
  }
  return width;
}

export function padEndVisible(value, width) {
  const text = String(value ?? '');
  const gap = Math.max(0, width - displayWidth(text));
  return `${text}${' '.repeat(gap)}`;
}

export function truncateVisible(value, width) {
  const text = String(value ?? '');
  if (displayWidth(text) <= width) return text;
  const hasAnsi = text.includes('\x1b');
  let result = '';
  let used = 0;
  let index = 0;
  while (index < text.length) {
    if (text[index] === '\x1b' && text[index + 1] === '[') {
      const match = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(text.slice(index));
      if (match) { result += match[0]; index += match[0].length; continue; }
    }
    const char = [...text.slice(index)][0];
    const size = displayWidth(char);
    if (used + size > Math.max(0, width - 1)) break;
    result += char;
    used += size;
    index += char.length;
  }
  return `${result}…${hasAnsi ? RESET : ''}`;
}

export function wrapText(value, width, { hard = true } = {}) {
  const limit = Math.max(1, width);
  const output = [];
  for (const rawLine of String(value ?? '').split(/\r?\n/)) {
    if (!rawLine) { output.push(''); continue; }
    let line = '';
    const words = rawLine.split(/(\s+)/).filter(token => token.length);
    for (const word of words) {
      if (!line && /^\s+$/.test(word)) continue;
      if (displayWidth(line + word) <= limit) { line += word; continue; }
      if (line.trimEnd()) output.push(line.trimEnd());
      line = '';
      if (/^\s+$/.test(word)) continue;
      if (!hard) { line = word.trimStart(); continue; }
      let piece = '';
      for (const char of [...word]) {
        if (displayWidth(piece + char) > limit) {
          if (piece) output.push(piece);
          piece = char;
        } else piece += char;
      }
      line = piece;
    }
    output.push(line.trimEnd());
  }
  return output;
}

export function slashMatches(text) {
  const value = String(text ?? '');
  if (!value.startsWith('/') || value.includes('\n')) return [];
  const [name] = value.split(/\s+/, 1);
  return COMMANDS.filter(([command]) => command.startsWith(name.toLowerCase()));
}

export function normalizeSelection(selection) {
  const start = selection.start;
  const end = selection.end;
  if (start.line < end.line || (start.line === end.line && start.col <= end.col)) {
    return { a: start, b: end };
  }
  return { a: end, b: start };
}

function sliceColumns(text, start, end) {
  let output = '';
  let col = 0;
  for (const char of String(text ?? '')) {
    const width = displayWidth(char);
    if (col + width > start && col < end) output += char;
    col += width;
    if (col >= end) break;
  }
  return output;
}

export function selectionText(lines, offset, selection) {
  if (!selection) return '';
  const { a, b } = normalizeSelection(selection);
  const parts = [];
  for (let lineNo = a.line; lineNo <= b.line; lineNo += 1) {
    const raw = lines[lineNo - offset];
    if (raw === undefined) continue;
    const plain = stripAnsi(raw);
    const width = displayWidth(plain);
    const start = lineNo === a.line ? a.col : 0;
    const end = lineNo === b.line ? b.col : width;
    parts.push(sliceColumns(plain, start, Math.min(end, width)).trimEnd());
  }
  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function highlightColumns(text, start, end) {
  if (end <= start) return text;
  let output = '';
  let col = 0;
  let painted = false;
  let index = 0;
  while (index < text.length) {
    if (text[index] === '\x1b' && text[index + 1] === '[') {
      const match = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(text.slice(index));
      if (match) {
        output += match[0];
        index += match[0].length;
        continue;
      }
    }
    const char = [...text.slice(index)][0];
    const width = displayWidth(char);
    if (!painted && col + width > start && col < end) {
      output += `${ESC}7m`;
      painted = true;
    }
    if (painted && col >= end) {
      output += `${ESC}27m`;
      painted = false;
    }
    output += char;
    col += width;
    index += char.length;
  }
  if (painted) output += `${ESC}27m`;
  return output;
}

function applySelection(lines, offset, selection) {
  const { a, b } = normalizeSelection(selection);
  return lines.map((line, index) => {
    const lineNo = offset + index;
    if (lineNo < a.line || lineNo > b.line) return line;
    const width = displayWidth(line);
    const start = lineNo === a.line ? a.col : 0;
    const end = lineNo === b.line ? b.col : width;
    if (end <= start) return line;
    return highlightColumns(line, start, Math.min(end, width));
  });
}

function hexToRgb(hex) {
  const value = hex.replace('#', '');
  return [
    parseInt(value.slice(0, 2), 16),
    parseInt(value.slice(2, 4), 16),
    parseInt(value.slice(4, 6), 16)
  ].join(';');
}

function colorEnabled(stream, option) {
  if (option === false || process.env.NO_COLOR !== undefined || process.env.TERM === 'dumb') return false;
  return Boolean(stream?.isTTY ?? true);
}

function truecolorEnabled(stream) {
  if (!stream?.isTTY) return false;
  return /truecolor|24bit/i.test(process.env.COLORTERM || '') ||
    /-truecolor$/i.test(process.env.TERM || '');
}

function makeTheme(colors, truecolor) {
  if (!colors) {
    const plain = '';
    return {
      enabled: false,
      accent: plain, accentStrong: plain, accentSoft: plain, accentGlow: plain,
      teal: plain, violet: plain, text: plain, muted: plain,
      dim: plain, border: plain, borderStrong: plain, success: plain, warning: plain,
      danger: plain, tabBg: plain, pillBg: plain, accentBg: plain, selectedBg: plain,
      bold: plain, italic: plain, underline: plain, opposite: plain
    };
  }
  const fg = (hex, index) => truecolor ? `${ESC}38;2;${hexToRgb(hex)}m` : `${ESC}38;5;${index}m`;
  const bg = (hex, index) => truecolor ? `${ESC}48;2;${hexToRgb(hex)}m` : `${ESC}48;5;${index}m`;
  return {
    enabled: true,
    accent: fg('#5b9dff', 75),
    accentStrong: fg('#3b82f6', 69),
    accentSoft: fg('#8ab4ff', 111),
    accentGlow: fg('#7dd3fc', 117),
    teal: fg('#2dd4bf', 43),
    violet: fg('#a78bfa', 141),
    text: fg('#e6edf3', 252),
    muted: fg('#9fb0c7', 247),
    dim: fg('#6b7c93', 242),
    border: fg('#2b3d55', 238),
    borderStrong: fg('#3b5475', 237),
    success: fg('#3fb950', 35),
    warning: fg('#e3b341', 179),
    danger: fg('#f85149', 203),
    tabBg: bg('#1b2b45', 236),
    pillBg: bg('#18263a', 235),
    selectedBg: bg('#24406a', 24),
    accentBg: bg('#24406a', 24),
    bold: BOLD,
    italic: ITALIC,
    underline: UNDERLINE,
    opposite: `${ESC}7m`
  };
}

function paint(text, style, theme) {
  if (!theme.enabled || !style) return String(text ?? '');
  return `${style}${text}${RESET}`;
}

function glyphsFor(ascii) {
  return {
    ascii,
    topLeft: ascii ? '+' : '╭',
    topRight: ascii ? '+' : '╮',
    bottomLeft: ascii ? '+' : '╰',
    bottomRight: ascii ? '+' : '╯',
    horizontal: ascii ? '-' : '─',
    vertical: ascii ? '|' : '│',
    bullet: ascii ? BULLET_ASCII : BULLET,
    select: ascii ? SELECT_ASCII : SELECT,
    caret: ascii ? CARET_ASCII : CARET,
    spinner: ascii ? SPINNER_ASCII : SPINNER,
    arrow: ascii ? '->' : '→',
    chevron: ascii ? '>' : '›',
    diamond: ascii ? '*' : '◆',
    spark: ascii ? '*' : '✦',
    tabActive: ascii ? '*' : '●',
    tabIdle: ascii ? 'o' : '○',
    up: ascii ? '^' : '↑',
    down: ascii ? 'v' : '↓',
    check: ascii ? 'ok' : '✓',
    cross: ascii ? 'x' : '✗',
    gear: ascii ? '*' : '⚙',
    flag: ascii ? '!' : '⚑'
  };
}

function wrapExact(value, width) {
  const limit = Math.max(1, width);
  const output = [];
  let line = '';
  let used = 0;
  for (const char of String(value ?? '')) {
    if (char === '\n') {
      output.push(line);
      line = '';
      used = 0;
      continue;
    }
    const size = displayWidth(char);
    if (used + size > limit) {
      output.push(line);
      line = '';
      used = 0;
    }
    line += char;
    used += size;
  }
  output.push(line);
  return output;
}

function terminalSize(stream) {
  const width = Math.max(20, Number(stream?.columns) || 80);
  const height = Math.max(8, Number(stream?.rows) || 24);
  return { width, height };
}

const LANG_ALIASES = {
  js: 'js', javascript: 'js', mjs: 'js', cjs: 'js', jsx: 'js',
  ts: 'ts', typescript: 'ts', tsx: 'ts',
  py: 'py', python: 'py',
  sh: 'sh', bash: 'sh', shell: 'sh', zsh: 'sh', powershell: 'sh', ps1: 'sh',
  json: 'json', jsonc: 'json',
  yml: 'yaml', yaml: 'yaml',
  md: 'md', markdown: 'md'
};

const LANG_KEYWORDS = {
  js: new Set(['const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'class', 'extends', 'new', 'this', 'super', 'import', 'export', 'from', 'as', 'async', 'await', 'try', 'catch', 'finally', 'throw', 'typeof', 'instanceof', 'in', 'of', 'default', 'void', 'yield', 'delete', 'static', 'get', 'set', 'true', 'false', 'null', 'undefined', 'interface', 'type', 'enum', 'implements', 'readonly', 'public', 'private', 'protected']),
  ts: new Set(['const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'class', 'extends', 'new', 'this', 'super', 'import', 'export', 'from', 'as', 'async', 'await', 'try', 'catch', 'finally', 'throw', 'typeof', 'instanceof', 'in', 'of', 'default', 'void', 'yield', 'delete', 'static', 'get', 'set', 'true', 'false', 'null', 'undefined', 'interface', 'type', 'enum', 'implements', 'readonly', 'public', 'private', 'protected']),
  py: new Set(['def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'import', 'from', 'as', 'try', 'except', 'finally', 'with', 'lambda', 'pass', 'raise', 'yield', 'global', 'nonlocal', 'assert', 'del', 'in', 'is', 'not', 'and', 'or', 'None', 'True', 'False', 'async', 'await', 'match', 'case']),
  sh: new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'do', 'done', 'while', 'case', 'esac', 'function', 'in', 'export', 'local', 'return', 'set', 'shift', 'read', 'echo', 'printf', 'cd', 'source', 'unset', 'declare', 'trap']),
  json: new Set(['true', 'false', 'null']),
  yaml: new Set(['true', 'false', 'null', 'yes', 'no']),
  md: new Set()
};

const KEYWORD_STYLE = { js: 'teal', ts: 'teal', py: 'teal', sh: 'teal', json: 'teal', yaml: 'teal', md: 'teal' };

function highlightCode(line, lang, theme, colors) {
  if (!colors || !theme.enabled) return line;
  const key = LANG_ALIASES[String(lang || '').toLowerCase()] || '';
  const keywords = LANG_KEYWORDS[key];
  if (!keywords) return paint(line, theme.text, theme);
  const hasHashComments = ['py', 'sh', 'yaml'].includes(key);
  const hasSlashComments = ['js', 'ts'].includes(key);
  const parts = ['(?<str>"(?:[^"\\\\]|\\\\.)*"|\'(?:[^\'\\\\]|\\\\.)*\'|`(?:[^`\\\\]|\\\\.)*`)'];
  if (hasSlashComments) parts.push('(?<slash>\\/\\/.*$)');
  if (hasHashComments) parts.push('(?<hash>\\#.*$)');
  parts.push('(?<num>\\b\\d+(?:\\.\\d+)?\\b)', '(?<word>[A-Za-z_$][A-Za-z0-9_$]*)');
  const token = new RegExp(parts.join('|'), 'g');
  const style = KEYWORD_STYLE[key] || 'teal';
  let out = '';
  let last = 0;
  let match;
  while ((match = token.exec(line))) {
    out += paint(line.slice(last, match.index), theme.text, theme);
    const groups = match.groups || {};
    if (groups.str) out += paint(groups.str, theme.success, theme);
    else if (groups.slash || groups.hash) out += paint(groups.slash || groups.hash, theme.dim, theme);
    else if (groups.num) out += paint(groups.num, theme.warning, theme);
    else if (groups.word) out += keywords.has(groups.word) ? paint(groups.word, theme[style] + theme.bold, theme) : paint(groups.word, theme.text, theme);
    last = match.index + match[0].length;
  }
  out += paint(line.slice(last), theme.text, theme);
  return out;
}

function styledInline(text, theme, colors) {
  const active = colors && theme.enabled;
  return String(text).split(/(`[^`]*`)/g).map(part => {
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      const value = part.slice(1, -1);
      return active ? paint(value, theme.teal, theme) : value;
    }
    let out = part;
    out = out.replace(/\*\*([^*]+)\*\*/g, (_, value) => active ? paint(value, theme.bold + theme.text, theme) : value);
    out = out.replace(/__([^_]+)__/g, (_, value) => active ? paint(value, theme.bold + theme.text, theme) : value);
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, (_, pre, value) => `${pre}${active ? paint(value, theme.italic + theme.muted, theme) : value}`);
    out = out.replace(/(^|[^_])_([^_\n]+)_/g, (_, pre, value) => `${pre}${active ? paint(value, theme.italic + theme.muted, theme) : value}`);
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) =>
      active ? `${paint(label, theme.underline + theme.accent, theme)}${paint(` ${url}`, theme.dim, theme)}` : `${label} (${url})`);
    out = out.replace(/(https?:\/\/[^\s)]+)/g, url => active ? paint(url, theme.underline + theme.accent, theme) : url);
    return out;
  }).join('');
}

function markdownLines(text, width, theme, colors, glyphs) {
  const out = [];
  const limit = Math.max(6, width);
  let fenced = false;
  let lang = '';
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const fence = /^\s*```\s*([\w+#.-]*)\s*$/.exec(raw);
    if (fence) {
      if (!fenced) {
        fenced = true;
        lang = fence[1] || '';
        out.push(`  ${paint(lang ? `── ${lang} ` : '── code ', theme.dim, theme)}`);
      } else {
        fenced = false;
        lang = '';
      }
      continue;
    }
    if (fenced) {
      for (const line of wrapText(raw || ' ', Math.max(4, limit - 4), { hard: true })) {
        out.push(`  ${paint(glyphs.vertical + ' ', theme.border, theme)}${highlightCode(line, lang, theme, colors)}`);
      }
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(raw);
    if (heading) {
      for (const line of wrapText(heading[2], limit - 2, { hard: true })) {
        out.push(`  ${paint(line, theme.bold + (heading[1].length <= 2 ? theme.accent : theme.text), theme)}`);
      }
      continue;
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(raw)) {
      out.push(`  ${paint(glyphs.horizontal.repeat(Math.max(4, limit - 2)), theme.border, theme)}`);
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(raw);
    if (quote) {
      for (const line of wrapText(quote[1], limit - 4, { hard: true })) {
        out.push(`  ${paint(glyphs.vertical + ' ', theme.border, theme)}${paint(styledInline(line, theme, colors), theme.muted, theme)}`);
      }
      continue;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(raw);
    if (bullet) {
      const indent = Math.min(6, Math.floor(bullet[1].length / 2) * 2);
      const wrapped = wrapText(bullet[2], limit - 4 - indent, { hard: true });
      wrapped.forEach((line, index) => {
        const prefix = index === 0 ? `${glyphs.bullet} ` : '  ';
        out.push(`  ${' '.repeat(indent)}${paint(prefix, theme.accent, theme)}${styledInline(line, theme, colors)}`);
      });
      continue;
    }
    const numbered = /^(\s*)(\d+[.)])\s+(.*)$/.exec(raw);
    if (numbered) {
      const wrapped = wrapText(numbered[3], limit - 6, { hard: true });
      wrapped.forEach((line, index) => {
        const prefix = index === 0 ? `${numbered[2]} ` : '   ';
        out.push(`  ${paint(prefix, theme.accent, theme)}${styledInline(line, theme, colors)}`);
      });
      continue;
    }
    const wrapped = wrapText(raw, limit - 2, { hard: true });
    for (const line of wrapped) out.push(`  ${styledInline(line, theme, colors)}`);
  }
  return out;
}

function parseToolArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  try {
    const value = JSON.parse(String(raw ?? '').trim() || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return null;
  }
}

function countLines(value) {
  const lines = codeLines(value);
  return lines.length;
}

function codeLines(value) {
  const lines = String(value ?? '').split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function toolSummary(name, args, raw) {
  if (!args) return String(raw ?? '').replace(/\s+/g, ' ').slice(0, 80);
  if (name === 'run_command') return `$ ${String(args.command ?? '').replace(/\s+/g, ' ')}`;
  if (name === 'list_files') return String(args.path ?? '.');
  if (name === 'read_file') return String(args.path ?? '');
  if (name === 'search_files') return `${String(args.pattern ?? '')} in ${String(args.path ?? '.')}`;
  if (name === 'write_file') return `${String(args.path ?? '')}  (+${countLines(args.content)} lines)`;
  if (name === 'edit_file') {
    return `${String(args.path ?? '')}  (-${countLines(args.old_text)} +${countLines(args.new_text)})`;
  }
  const first = Object.values(args).find(value => typeof value === 'string');
  return first ? String(first).replace(/\s+/g, ' ').slice(0, 80) : '';
}

function pushOutputPreview(out, output, width, theme, colors, glyphs, limit) {
  const text = sanitizeText(String(output ?? ''));
  if (!text.trim()) { out.push(`    ${paint('(no output)', theme.dim, theme)}`); return; }
  const lines = text.split(/\r?\n/).filter(line => line.trim().length);
  const visible = lines.slice(0, limit);
  for (const line of visible) {
    for (const wrapped of wrapText(line, Math.max(6, width - 6), { hard: true })) {
      const failed = /^Error:|^Command failed|^exit_code: [1-9]/.test(line);
      out.push(`    ${paint(glyphs.arrow + ' ', failed ? theme.danger : theme.dim, theme)}${paint(wrapped, failed ? theme.danger : theme.muted, theme)}`);
    }
  }
  if (lines.length > limit) {
    out.push(`    ${paint(`… +${lines.length - limit} lines · Ctrl+T expand`, theme.dim, theme)}`);
  }
}

function toolLines(message, width, theme, colors, glyphs, expanded) {
  const out = [];
  const name = sanitizeText(message.name || 'tool');
  const args = parseToolArgs(message.args);
  const summary = toolSummary(name, args, message.args);
  const mark = message.pending
    ? `${glyphs.spinner[Math.floor(Date.now() / 100) % glyphs.spinner.length]} `
    : message.failed ? `${glyphs.cross} ` : `${glyphs.gear} `;
  const style = message.pending ? theme.dim : message.failed ? theme.danger : theme.accent;
  const head = `  ${paint(mark + name, style, theme)}${summary ? paint('  ' + summary, theme.dim, theme) : ''}`;
  out.push(truncateVisible(head, width));
  if (message.pending) return out;

  const bodyLimit = expanded ? 200 : 4;
  if (args && name === 'edit_file' && (args.old_text || args.new_text)) {
    const oldLines = codeLines(args.old_text);
    const newLines = codeLines(args.new_text);
    const shown = expanded ? oldLines.length : Math.min(3, oldLines.length);
    for (const line of oldLines.slice(0, shown)) {
      out.push(`    ${paint('- ', theme.danger, theme)}${paint(truncateVisible(line, width - 8), theme.muted, theme)}`);
    }
    if (!expanded && oldLines.length > shown) out.push(`    ${paint(`… +${oldLines.length - shown} lines · Ctrl+T expand`, theme.dim, theme)}`);
    const shownNew = expanded ? newLines.length : Math.min(3, newLines.length);
    for (const line of newLines.slice(0, shownNew)) {
      out.push(`    ${paint('+ ', theme.success, theme)}${paint(truncateVisible(line, width - 8), theme.muted, theme)}`);
    }
    if (!expanded && newLines.length > shownNew) out.push(`    ${paint(`… +${newLines.length - shownNew} lines · Ctrl+T expand`, theme.dim, theme)}`);
  } else if (args && name === 'write_file' && typeof args.content === 'string') {
    const lines = codeLines(args.content);
    const shown = lines.slice(0, expanded ? 200 : 3);
    for (const line of shown) {
      out.push(`    ${paint('+ ', theme.success, theme)}${paint(truncateVisible(line, width - 8), theme.muted, theme)}`);
    }
    if (!expanded && lines.length > shown.length) {
      out.push(`    ${paint(`… +${lines.length - shown.length} lines · Ctrl+T expand`, theme.dim, theme)}`);
    }
  } else if (name === 'run_command') {
    pushOutputPreview(out, message.output, width, theme, colors, glyphs, bodyLimit);
  } else if (message.output) {
    pushOutputPreview(out, message.output, width, theme, colors, glyphs, bodyLimit);
  }
  if (message.failed && !message.output) out.push(`    ${paint('failed', theme.danger, theme)}`);
  return out;
}

function buildTranscript(state, width, theme, colors, glyphs) {
  const lines = [];
  const messages = state.messages || [];
  messages.forEach((message, index) => {
    const isLast = index === messages.length - 1;
    const streaming = isLast && state.busy && message.role === 'assistant' && !message.complete;
    const key = `${message.role}|${String(message.text ?? '').length}|${String(message.output ?? '').length}|${message.complete ? 1 : 0}|${message.failed ? 1 : 0}|${message.pending ? 1 : 0}|${streaming ? 1 : 0}|${state.expandTools ? 1 : 0}|${width}|${colors ? 1 : 0}`;
    if (message._cache && message._cache.key === key) {
      lines.push(...message._cache.lines);
      return;
    }
    const rendered = [];
    if (message.role === 'user') {
      const wrapped = wrapText(sanitizeText(message.text), Math.max(6, width - 7), { hard: true });
      wrapped.forEach((line, position) => {
        const prefix = position === 0 ? 'you> ' : '     ';
        rendered.push(paint(prefix, theme.bold + theme.accent, theme) + paint(line, theme.text, theme));
      });
      rendered.push('');
    } else if (message.role === 'assistant') {
      const body = markdownLines(sanitizeText(message.text), Math.max(8, width - 2), theme, colors, glyphs);
      if (streaming) {
        if (body.length) {
          const lastIndex = body.length - 1;
          body[lastIndex] = truncateVisible(body[lastIndex], width - 2) + paint(glyphs.caret, theme.accent, theme);
        } else {
          body.push(`  ${paint(glyphs.caret, theme.accent, theme)}`);
        }
      }
      rendered.push(...body);
      if (message.complete) rendered.push('');
    } else if (message.role === 'tool') {
      rendered.push(...toolLines(message, width, theme, colors, glyphs, Boolean(state.expandTools)));
    } else {
      const text = sanitizeText(message.text);
      const style = message.level === 'error' ? theme.danger : message.level === 'success' ? theme.success : theme.dim;
      const mark = message.level === 'error' ? `${glyphs.cross} ` : message.level === 'success' ? `${glyphs.check} ` : '· ';
      for (const line of wrapText(text, Math.max(6, width - 4), { hard: true })) {
        rendered.push(`  ${paint(mark, style, theme)}${paint(line, style, theme)}`);
      }
    }
    message._cache = { key, lines: rendered };
    lines.push(...rendered);
  });
  return lines;
}

function tabBarLines(state, width, theme, colors, glyphs) {
  const spans = [];
  let col = 0;
  const parts = [];
  const add = (text, style) => {
    const start = col;
    parts.push(paint(text, style, theme));
    col += displayWidth(text);
    return start;
  };
  add('  ', '');
  VIEWS.forEach((view, index) => {
    if (index) add('  ', theme.border);
    const active = (state.view || 'chat') === view;
    const marker = active ? glyphs.tabActive : glyphs.tabIdle;
    const label = `${marker} ${view}`;
    const start = add(label, active ? theme.bold + theme.accent + theme.selectedBg : theme.dim);
    spans.push({ view, start, end: start + displayWidth(label) - 1 });
  });
  state._tabSpans = spans.filter(span => span.start < width);
  state._tabRow = 2;
  const line = parts.join('').replace(/\s+$/, '');
  return [truncateVisible(line, width)];
}

function shortHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url || '');
  }
}

function formatAge(seconds) {
  const value = Math.max(0, Number(seconds) || 0);
  if (value < 60) return `${Math.round(value)}s ago`;
  if (value < 3600) return `${Math.round(value / 60)}m ago`;
  return `${(value / 3600).toFixed(1)}h ago`;
}

function formatUptime(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days) return `${days}d ${hours}h ${minutes}m`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m ${total % 60}s`;
}

function kvLine(lines, width, theme, label, value, style = theme.text) {
  const text = value === null || value === undefined ? '' : String(value);
  lines.push(`  ${paint(label.padEnd(12), theme.dim, theme)}${paint(truncateVisible(text, Math.max(4, width - 16)), style, theme)}`);
}

function dashboardLines(state, width, height, theme, colors, glyphs) {
  const lines = [];
  const data = state.viewData?.dashboard;
  lines.push(paint(`${glyphs.diamond} Dashboard`, theme.bold + theme.accent, theme));
  lines.push(paint(glyphs.horizontal.repeat(Math.min(width, 56)), theme.border, theme));
  lines.push('');
  if (!data) {
    lines.push(`  ${paint('Collecting live status from the coordinator…', theme.dim, theme)}`);
    return lines;
  }
  const health = data.health;
  kvLine(lines, width, theme, 'endpoint', `${shortHost(data.endpoint)}  ·  ${state.mode}`, theme.text);
  kvLine(
    lines, width, theme, 'server',
    health ? `${health.status || 'unknown'}  ·  ${health.service || 'racon'} ${health.version || ''}`.trim() : (data.healthError || 'unreachable'),
    health?.status === 'ok' ? theme.success : theme.danger
  );
  if (data.overview) {
    const server = data.overview.server || {};
    const nodes = data.overview.nodes || {};
    const scheduler = data.overview.scheduler || {};
    kvLine(lines, width, theme, 'uptime', formatUptime(server.uptime_seconds), theme.text);
    const database = server.database?.backend || server.database?.engine || (typeof server.database === 'string' ? server.database : '');
    if (database) kvLine(lines, width, theme, 'database', database, theme.text);
    kvLine(lines, width, theme, 'workers', `${nodes.online ?? 0} online / ${nodes.total ?? 0}  ·  ${nodes.pending ?? 0} pending  ·  ${nodes.approved ?? 0} approved`, (nodes.online ?? 0) > 0 ? theme.success : theme.warning);
    kvLine(lines, width, theme, 'scheduler', `${scheduler.jobs_running ?? 0} running  ·  ${scheduler.jobs_completed ?? 0} completed  ·  ${scheduler.jobs_failed ?? 0} failed`, theme.text);
    const last = data.overview.routing?.last_event;
    if (last) {
      const when = last.timestamp ? new Date(String(last.timestamp).replace(' ', 'T')).toLocaleTimeString() : '';
      kvLine(lines, width, theme, 'last event', `${when}  ·  ${last.event_type || 'event'}  ·  ${last.source_node || '?'} → ${last.target_node || '?'}  ·  ${last.state || ''}`, theme.muted);
    }
  } else if (data.workerHealth) {
    kvLine(lines, width, theme, 'workers', `${data.workerHealth.nodes ?? 0} enrolled  ·  worker ingress ${data.workerHealth.status || 'unknown'}`, theme.text);
  }
  const modelCount = Array.isArray(data.models) ? data.models.length : 0;
  kvLine(lines, width, theme, 'models', `${modelCount} available  ·  current ${state.model}`, theme.text);
  if (data.adminError) {
    kvLine(lines, width, theme, 'admin', `unavailable — set AUTH_TOKEN or RACON_ADMIN_TOKEN (${data.adminError})`, theme.warning);
  } else if (data.overview) {
    kvLine(lines, width, theme, 'admin', 'authorized', theme.success);
  }
  if (Array.isArray(data.errors) && data.errors.length) {
    kvLine(lines, width, theme, 'warnings', data.errors.slice(0, 2).join(' · '), theme.warning);
  }
  lines.push('');
  kvLine(lines, width, theme, 'refreshed', formatAge((Date.now() - (data.fetchedAt || Date.now())) / 1000), theme.dim);
  return lines;
}

function modelsLines(state, width, height, theme, colors, glyphs) {
  const lines = [];
  const data = state.viewData?.models;
  const ids = Array.isArray(data?.ids) ? data.ids : [];
  lines.push(paint(`${glyphs.diamond} Models`, theme.bold + theme.accent, theme));
  lines.push(paint(glyphs.horizontal.repeat(Math.min(width, 56)), theme.border, theme));
  lines.push('');
  if (data?.error) {
    lines.push(`  ${paint(truncateVisible(data.error, width - 4), theme.danger, theme)}`);
    lines.push('');
  }
  if (!ids.length) {
    lines.push(`  ${paint(data ? 'No models are available on this endpoint.' : 'Loading model inventory…', theme.dim, theme)}`);
    return lines;
  }
  const visible = Math.max(4, height - 10);
  const index = Math.min(Math.max(0, state.modelsIndex || 0), ids.length - 1);
  const start = Math.max(0, Math.min(index - Math.floor(visible / 2), ids.length - visible));
  ids.slice(start, start + visible).forEach((id, offset) => {
    const position = start + offset;
    const active = position === index;
    const current = id === state.model;
    const marker = active ? `${glyphs.select} ` : '  ';
    const suffix = current ? '   current' : '';
    lines.push(`  ${paint(truncateVisible(`${marker}${id}${suffix}`, width - 4), active ? theme.bold + theme.accent : current ? theme.success : theme.text, theme)}`);
  });
  lines.push('');
  lines.push(`  ${paint(`${ids.length} models available · ↑/↓ move · enter selects`, theme.dim, theme)}`);
  const serving = Array.isArray(data?.serving) ? data.serving : [];
  lines.push(`  ${paint(`Serving: ${serving.length ? serving.join(', ') : 'all available models'}`, theme.dim, theme)}`);
  if (Array.isArray(data?.local) && data.local.length) {
    lines.push(`  ${paint(`Local GGUF: ${data.local.length} · racon-cli models serving`, theme.dim, theme)}`);
  }
  if (Array.isArray(data?.catalog) && data.catalog.length) {
    lines.push(`  ${paint(`Catalog: ${data.catalog.length} · racon-cli models pull <id>`, theme.dim, theme)}`);
  }
  return lines;
}

function workersLines(state, width, height, theme, colors, glyphs) {
  const lines = [];
  const data = state.viewData?.workers;
  lines.push(paint(`${glyphs.diamond} Workers`, theme.bold + theme.accent, theme));
  lines.push(paint(glyphs.horizontal.repeat(Math.min(width, 56)), theme.border, theme));
  lines.push('');
  if (!data) {
    lines.push(`  ${paint('Loading worker inventory…', theme.dim, theme)}`);
    return lines;
  }
  const nodes = Array.isArray(data.nodes) ? data.nodes : [];
  if (nodes.length) {
    const visible = Math.max(3, height - 9);
    for (const node of nodes.slice(0, visible)) {
      const online = Boolean(node.online);
      const dot = paint(online ? '●' : '○', online ? theme.success : theme.danger, theme);
      const cpu = Math.round(Number(node.cpu?.utilization_pct || 0));
      const ram = Number(node.ram_available_mb || 0) / 1024;
      const total = Number(node.ram_total_mb || 0) / 1024;
      const models = Array.isArray(node.models) ? node.models.length : 0;
      const age = node.heartbeat_age_s !== undefined ? `${Math.round(Number(node.heartbeat_age_s) || 0)}s` : '—';
      const name = sanitizeText(node.name || node.id || 'worker');
      const details = `${name}  ${node.is_local ? 'local ' : ''}${node.trust_state || ''}  cpu ${cpu}%  ram ${ram.toFixed(1)}/${total.toFixed(1)} GB  models ${models}  hb ${age}`;
      lines.push(`  ${dot} ${paint(truncateVisible(details, width - 4), online ? theme.text : theme.dim, theme)}`);
    }
    lines.push('');
    lines.push(`  ${paint(`${nodes.filter(node => node.online).length} online / ${nodes.length} known`, theme.dim, theme)}`);
  } else if (data.workerHealth) {
    kvLine(lines, width, theme, 'ingress', `${data.workerHealth.status || 'unknown'}  ·  ${data.workerHealth.nodes ?? 0} nodes enrolled`, theme.text);
    lines.push('');
    lines.push(`  ${paint('Set AUTH_TOKEN or RACON_ADMIN_TOKEN to see per-worker hardware.', theme.dim, theme)}`);
  }
  if (data.adminError) {
    lines.push(`  ${paint(truncateVisible(`admin API: ${data.adminError}`, width - 4), theme.warning, theme)}`);
  }
  if (data.error) lines.push(`  ${paint(truncateVisible(data.error, width - 4), theme.danger, theme)}`);
  return lines;
}

function serviceLines(state, width, height, theme, colors, glyphs) {
  const lines = [];
  const data = state.viewData?.service;
  lines.push(paint(`${glyphs.diamond} Startup service`, theme.bold + theme.accent, theme));
  lines.push(paint(glyphs.horizontal.repeat(Math.min(width, 56)), theme.border, theme));
  lines.push('');
  if (!data) {
    lines.push(`  ${paint('Reading service and worker state…', theme.dim, theme)}`);
    return lines;
  }
  if (data.error) lines.push(`  ${paint(truncateVisible(data.error, width - 4), theme.danger, theme)}`);
  const service = data.service || {};
  kvLine(lines, width, theme, 'startup', service.installed ? (service.running ? 'installed · running' : 'installed · stopped') : 'not installed', service.installed ? (service.running ? theme.success : theme.warning) : theme.dim);
  kvLine(lines, width, theme, 'manager', `${service.platform || process.platform}  ·  ${service.name || 'RACoN CLI Worker'}`, theme.text);
  kvLine(lines, width, theme, 'detail', service.detail || '', theme.muted);
  const worker = service.worker || {};
  if (worker.present) {
    kvLine(lines, width, theme, 'node', `${worker.node_id || '?'}  ·  ${worker.trust_state || 'unknown'}`, worker.trust_state === 'approved' ? theme.success : theme.warning);
    kvLine(lines, width, theme, 'engine', `${worker.engine || 'none'}  ·  ${(worker.models || []).length} models`, theme.text);
    kvLine(lines, width, theme, 'tasks', `${worker.completed_tasks || 0} done  ·  ${worker.failed_tasks || 0} failed  ·  current ${worker.current_task || '—'}`, theme.text);
    kvLine(lines, width, theme, 'heartbeat', worker.last_heartbeat ? formatAge(Date.now() / 1000 - worker.last_heartbeat) : 'never', theme.muted);
    if (worker.last_error) kvLine(lines, width, theme, 'last error', worker.last_error, theme.warning);
  } else {
    kvLine(lines, width, theme, 'node', 'not enrolled yet — start the service to join this PC', theme.dim);
  }
  if (service.log) kvLine(lines, width, theme, 'log', service.log, theme.dim);
  lines.push('');
  lines.push(`  ${paint('Actions', theme.bold + theme.text, theme)}`);
  lines.push(`  ${paint('[i]', theme.bold + theme.success, theme)} install   ${paint('[x]', theme.bold + theme.danger, theme)} uninstall   ${paint('[s]', theme.bold + theme.accent, theme)} start   ${paint('[t]', theme.bold + theme.warning, theme)} stop   ${paint('[r]', theme.bold + theme.dim, theme)} refresh`);
  lines.push('');
  lines.push(`  ${paint('Install registers a sign-in task that keeps this PC enrolled as a network worker.', theme.dim, theme)}`);
  return lines;
}

function viewLines(view, state, width, height, theme, colors, glyphs) {
  if (view === 'dashboard') return dashboardLines(state, width, height, theme, colors, glyphs);
  if (view === 'models') return modelsLines(state, width, height, theme, colors, glyphs);
  if (view === 'workers') return workersLines(state, width, height, theme, colors, glyphs);
  if (view === 'service') return serviceLines(state, width, height, theme, colors, glyphs);
  return [];
}

function viewHintLine(view, width, theme, colors) {
  const text = view === 'models'
    ? '↑/↓ select · enter use model · r refresh · ctrl+n/p switch view'
    : view === 'service'
      ? 'i install · x uninstall · s start · t stop · r refresh · ctrl+n/p switch'
      : view === 'dashboard' || view === 'workers'
        ? 'r refresh · ctrl+n/p switch view · ctrl+o help'
        : 'enter send · / commands · ctrl+o help';
  return paint(truncateVisible(text, width), theme.dim, theme);
}

function helpLines(width, theme, colors, state, glyphs) {
  const lines = [];
  const title = `${glyphs.flag} RACoN ${state.version || ''} — keys, commands, and tools`;
  lines.push(paint(truncateVisible(title, width), theme.bold + theme.accent, theme));
  lines.push('');
  lines.push(paint('Keys', theme.bold + theme.text, theme));
  const keys = [
    ['Enter', 'send'],
    ['Ctrl+J', 'newline'],
    ['Tab', 'complete command'],
    ['Up / Down', 'history or move lines'],
    ['PgUp / PgDn', 'scroll transcript'],
    ['Mouse wheel', 'scroll transcript · Shift+drag selects text'],
    ['Shift+↑ / ↓', 'scroll one line'],
    ['Ctrl+↑ / ↓', 'scroll five lines'],
    ['Ctrl+B / Ctrl+F', 'scroll five lines'],
    ['Ctrl+G', 'jump to latest'],
    ['Ctrl+End', 'jump to latest'],
    ['Ctrl+O', 'toggle help'],
    ['Ctrl+L', 'clear transcript view'],
    ['Ctrl+T', 'expand tool output'],
    ['Ctrl+N / Ctrl+P', 'next / previous view'],
    ['Ctrl+Y', 'copy the last assistant answer'],
    ['Drag select', 'select and copy transcript text'],
    ['Ctrl+C', 'cancel request, clear composer, or exit'],
    ['Ctrl+D', 'exit when composer is empty']
  ];
  for (const [key, detail] of keys) {
    lines.push(`  ${paint(key.padEnd(12), theme.accent, theme)}${paint(detail, theme.muted, theme)}`);
  }
  lines.push('');
  lines.push(paint('Commands', theme.bold + theme.text, theme));
  for (const [name, detail] of COMMANDS) {
    lines.push(`  ${paint(name.padEnd(12), theme.teal, theme)}${paint(detail, theme.muted, theme)}`);
  }
  lines.push('');
  lines.push(paint('Views', theme.bold + theme.text, theme));
  lines.push(`  ${paint('chat · dashboard · models · workers · service', theme.teal, theme)}`);
  lines.push(`  ${paint('Click a tab, press Ctrl+N / Ctrl+P, or use /dashboard /models /workers /service.', theme.muted, theme)}`);
  lines.push('');
  lines.push(paint('Clipboard', theme.bold + theme.text, theme));
  lines.push(`  ${paint('Drag over the transcript to select and copy. Ctrl+Y copies the last answer.', theme.muted, theme)}`);
  lines.push(`  ${paint('/mouse off releases the mouse so the terminal can select text natively.', theme.muted, theme)}`);
  lines.push('');
  lines.push(paint('Worker service', theme.bold + theme.text, theme));
  lines.push(`  ${paint('racon-cli service install    run this PC as a worker at sign-in', theme.muted, theme)}`);
  lines.push(`  ${paint('racon-cli service status | start | stop | uninstall', theme.muted, theme)}`);
  lines.push(`  ${paint('racon-cli worker             run the worker in this terminal', theme.muted, theme)}`);
  lines.push('');
  lines.push(paint('Local tools', theme.bold + theme.text, theme));
  lines.push(`  ${paint(state.toolsEnabled ? 'enabled' : 'disabled', state.toolsEnabled ? theme.success : theme.dim, theme)}`);
  lines.push(`  ${paint('list_files  read_file  search_files  write_file  edit_file  run_command', theme.muted, theme)}`);
  lines.push(`  ${paint('Reads run automatically. Writes and commands ask for approval.', theme.dim, theme)}`);
  lines.push(`  ${paint('Everything is limited to the workspace and cannot escape it.', theme.dim, theme)}`);
  lines.push('');
  lines.push(paint('Session', theme.bold + theme.text, theme));
  lines.push(`  ${paint('mode', theme.muted, theme)} ${paint(state.mode, theme.text, theme)}   ${paint('model', theme.muted, theme)} ${paint(state.model, theme.text, theme)}   ${paint('workspace', theme.muted, theme)} ${paint(state.workspace, theme.text, theme)}`);
  if (state.endpoint) lines.push(`  ${paint('endpoint', theme.muted, theme)} ${paint(state.endpoint, theme.text, theme)}`);
  lines.push('');
  lines.push(paint('Press Esc or Ctrl+O to close help.', theme.dim, theme));
  return lines;
}

function welcomeLines(width, height, theme, colors, state, glyphs) {
  const lines = [];
  lines.push('');
  const logo = glyphs.ascii ? BRAND_LOGO_ASCII : BRAND_LOGO;
  const logoWidth = Math.max(...logo.map(line => displayWidth(line)));
  if (width >= logoWidth + 4 && height >= 20) {
    const pad = ' '.repeat(Math.max(0, Math.floor((width - logoWidth) / 2)));
    const shades = [
      theme.accentStrong, theme.accent, theme.accent,
      theme.accentSoft, theme.accentGlow, theme.teal
    ];
    logo.forEach((line, index) => {
      lines.push(pad + paint(line, theme.bold + (shades[index % shades.length] || theme.accent), theme));
    });
  } else {
    const mark = state.version ? `R A C o N  v${String(state.version).replace(/^v/i, '')}` : 'R A C o N';
    lines.push(' '.repeat(Math.max(0, Math.floor((width - displayWidth(mark)) / 2))) + paint(mark, theme.bold + theme.accent, theme));
  }
  lines.push('');
  const tagline = 'Resource-Aware Collaborative Network · terminal agent';
  lines.push(' '.repeat(Math.max(0, Math.floor((width - displayWidth(tagline)) / 2))) + paint(truncateVisible(tagline, width), theme.dim, theme));
  lines.push('');

  const examples = [
    'Build a FastAPI service with tests and a README',
    'Explain the architecture of this repository',
    '/task Summarize every document in docs/'
  ];
  const cardWidth = Math.min(Math.max(38, width - 8), 68);
  const inner = Math.max(12, cardWidth - 4);
  const pad = ' '.repeat(Math.max(0, Math.floor((width - cardWidth) / 2)));
  if (width >= 48 && height >= 18) {
    const title = `${paint(glyphs.spark, theme.teal, theme)} ${paint('Try a prompt', theme.bold + theme.text, theme)}`;
    lines.push(`${pad}${paint(glyphs.topLeft + glyphs.horizontal.repeat(2), theme.borderStrong, theme)} ${title} ${paint(glyphs.horizontal.repeat(Math.max(0, cardWidth - 5 - displayWidth(title) - 1)) + glyphs.topRight, theme.borderStrong, theme)}`);
    for (const example of examples) {
      const body = `${paint(glyphs.chevron, theme.accent, theme)} ${paint(truncateVisible(example, Math.max(8, inner - 2)), theme.muted, theme)}`;
      lines.push(`${pad}${paint(glyphs.vertical, theme.borderStrong, theme)} ${padEndVisible(body, inner)} ${paint(glyphs.vertical, theme.borderStrong, theme)}`);
    }
    lines.push(`${pad}${paint(glyphs.bottomLeft + glyphs.horizontal.repeat(Math.max(0, cardWidth - 2)) + glyphs.bottomRight, theme.borderStrong, theme)}`);
  } else {
    lines.push(`  ${paint('Try', theme.bold + theme.text, theme)}`);
    for (const example of examples.slice(0, 2)) {
      lines.push(`    ${paint(glyphs.select + ' ', theme.accent, theme)}${paint(truncateVisible(example, Math.max(8, width - 6)), theme.muted, theme)}`);
    }
  }
  const hints = `${paint('/ for commands', theme.teal, theme)}${paint('  ·  ', theme.border, theme)}${paint('Ctrl+O for keys', theme.teal, theme)}${paint('  ·  ', theme.border, theme)}${paint('Ctrl+T tool output', theme.teal, theme)}`;
  lines.push(' '.repeat(Math.max(0, Math.floor((width - displayWidth(hints)) / 2))) + truncateVisible(hints, width));
  return lines;
}

function taskLines(state, width, theme, colors, glyphs) {
  if (!state.tasks?.size) return [];
  const lines = [paint('Tasks', theme.bold + theme.text, theme)];
  for (const task of state.tasks.values()) {
    const status = String(task.status || 'queued');
    const running = status === 'running' || status === 'queued';
    const mark = running ? glyphs.spinner[Math.floor(Date.now() / 120) % glyphs.spinner.length]
      : status === 'completed' ? glyphs.check : status === 'failed' ? glyphs.cross : '·';
    const style = status === 'failed' ? theme.danger : status === 'completed' ? theme.success : running ? theme.accent : theme.dim;
    const detail = [
      sanitizeText(task.title || task.task_id),
      task.worker_id ? `@${sanitizeText(task.worker_id)}` : '',
      task.model ? sanitizeText(task.model) : '',
      task.duration_ms ? `${(Number(task.duration_ms) / 1000).toFixed(1)}s` : ''
    ].filter(Boolean).join('  ');
    lines.push(`  ${paint(`${mark} `, style, theme)}${paint(truncateVisible(detail, Math.max(4, width - 4)), running ? theme.text : style, theme)}`);
  }
  return lines;
}

function slashMenuLines(state, width, theme, colors, glyphs) {
  const matches = slashMatches(state.composer);
  if (!matches.length || String(state.composer).includes('\n')) return [];
  const selected = Math.min(Math.max(0, state.slashIndex || 0), matches.length - 1);
  const start = Math.max(0, Math.min(selected - 2, matches.length - 6));
  const visible = matches.slice(start, start + 6);
  const lines = [paint('Commands', theme.bold + theme.text, theme)];
  visible.forEach(([name, detail], offset) => {
    const index = start + offset;
    const active = index === selected;
    const marker = active ? `${glyphs.select} ` : '  ';
    const label = name.padEnd(10);
    lines.push(
      `  ${paint(marker, active ? theme.accent : theme.dim, theme)}` +
      `${paint(label, active ? theme.bold + theme.accent : theme.muted, theme)}` +
      `${paint(truncateVisible(detail, Math.max(4, width - 15)), active ? theme.text : theme.dim, theme)}`
    );
  });
  return lines;
}

function permissionLines(state, width, theme, colors, glyphs) {
  const permission = state.permission;
  if (!permission) return [];
  const inner = Math.max(8, width - 4);
  const lines = [];
  lines.push(`${glyphs.topLeft}${glyphs.horizontal.repeat(Math.max(0, width - 2))}${glyphs.topRight}`);
  const title = `${glyphs.flag} Approval needed · ${sanitizeText(permission.tool)}`;
  lines.push(`${glyphs.vertical} ${fitCell(paint(title, theme.bold + theme.warning, theme), width - 4)} ${glyphs.vertical}`);
  const detail = sanitizeText(permission.path || permission.command || '');
  if (detail) {
    for (const line of wrapText(detail, inner, { hard: true })) {
      lines.push(`${glyphs.vertical} ${fitCell(paint(line, theme.text, theme), width - 4)} ${glyphs.vertical}`);
    }
  }
  if (permission.command && permission.cwd) {
    lines.push(`${glyphs.vertical} ${fitCell(paint(`cwd ${permission.cwd}`, theme.dim, theme), width - 4)} ${glyphs.vertical}`);
  }
  if (permission.content) {
    const contentLines = codeLines(permission.content).slice(0, 5);
    for (const line of contentLines) {
      lines.push(`${glyphs.vertical} ${fitCell(paint('+ ', theme.success, theme) + paint(truncateVisible(line, inner - 2), theme.muted, theme), width - 4)} ${glyphs.vertical}`);
    }
    const total = codeLines(permission.content).length;
    if (total > contentLines.length) {
      lines.push(`${glyphs.vertical} ${fitCell(paint(`… +${total - contentLines.length} lines`, theme.dim, theme), width - 4)} ${glyphs.vertical}`);
    }
  } else if (permission.old_text || permission.new_text) {
    for (const line of codeLines(permission.old_text).slice(0, 4)) {
      lines.push(`${glyphs.vertical} ${fitCell(paint('- ', theme.danger, theme) + paint(truncateVisible(line, inner - 2), theme.muted, theme), width - 4)} ${glyphs.vertical}`);
    }
    for (const line of codeLines(permission.new_text).slice(0, 4)) {
      lines.push(`${glyphs.vertical} ${fitCell(paint('+ ', theme.success, theme) + paint(truncateVisible(line, inner - 2), theme.muted, theme), width - 4)} ${glyphs.vertical}`);
    }
  }
  const options = `${paint('[y]', theme.bold + theme.success, theme)} once   ${paint('[a]', theme.bold + theme.accent, theme)} always   ${paint('[n]', theme.bold + theme.danger, theme)} deny   ${paint('Esc', theme.bold + theme.dim, theme)} deny`;
  lines.push(`${glyphs.vertical} ${fitCell(options, width - 4)} ${glyphs.vertical}`);
  lines.push(`${glyphs.bottomLeft}${glyphs.horizontal.repeat(Math.max(0, width - 2))}${glyphs.bottomRight}`);
  return lines;
}

function composerInner(width) {
  return Math.max(4, width - 6);
}

function composerHeight(state, width) {
  const lines = wrapExact(state.composer, composerInner(width));
  return Math.max(1, Math.min(8, lines.length)) + 2;
}

export function composerCursor(state, width) {
  const inner = composerInner(width);
  const before = String(state.composer || '').slice(0, state.cursor);
  const lines = wrapExact(before, inner);
  const line = Math.max(0, lines.length - 1);
  const col = displayWidth(lines[line] || '');
  return { line, col: Math.min(inner - 1, col) };
}

function boxLine(text, width, glyphs, theme = null) {
  const cell = Math.max(0, width - 4);
  const edge = theme ? paint(glyphs.vertical, theme.border, theme) : glyphs.vertical;
  return `${edge} ${padEndVisible(truncateVisible(text, cell), cell)} ${edge}`;
}

function fitCell(text, width) {
  return padEndVisible(truncateVisible(text, width), width);
}

function composerBlock(state, width, theme, colors, glyphs) {
  const inner = composerInner(width);
  const empty = !String(state.composer || '').length;
  const wrapped = wrapExact(sanitizeText(state.composer), inner).map(line => paint(line, theme.text, theme));
  const cursor = composerCursor(state, width);
  const height = composerHeight(state, width);
  const contentHeight = height - 2;
  const start = Math.max(0, cursor.line - contentHeight + 1);
  const visible = wrapped.slice(start, start + contentHeight);
  while (visible.length < contentHeight) visible.push('');
  const label = ' ask ';
  const top = width > 16
    ? `${paint(glyphs.topLeft + glyphs.horizontal, theme.borderStrong, theme)}${paint(label, theme.bold + theme.accentSoft, theme)}${paint(glyphs.horizontal.repeat(Math.max(0, width - 3 - displayWidth(label))) + glyphs.topRight, theme.borderStrong, theme)}`
    : paint(`${glyphs.topLeft}${glyphs.horizontal.repeat(Math.max(0, width - 2))}${glyphs.topRight}`, theme.borderStrong, theme);
  const rows = [top];
  visible.forEach((line, index) => {
    const first = index === 0 && start === 0;
    const prompt = first ? paint('> ', theme.bold + theme.accent, theme) : '  ';
    const body = empty && first
      ? paint('Message RACoN…  type / for commands', theme.dim, theme)
      : line;
    rows.push(boxLine(`${prompt}${body}`, width, glyphs, theme));
  });
  rows.push(paint(`${glyphs.bottomLeft}${glyphs.horizontal.repeat(Math.max(0, width - 2))}${glyphs.bottomRight}`, theme.borderStrong, theme));
  return rows;
}

function statusLine(state, width, theme, colors, glyphs) {
  const toolsOn = state.toolsEnabled;
  const left = [
    paint(glyphs.tabActive, theme.success, theme),
    paint(` ${state.mode} `, theme.bold + theme.accentSoft + theme.selectedBg, theme),
    paint(` ${state.model} `, theme.text + theme.pillBg, theme),
    paint('tools', theme.dim, theme),
    paint(toolsOn ? 'on' : 'off', toolsOn ? theme.success : theme.dim, theme)
  ].join(' ');
  let right = '';
  if (state.busy) {
    const seconds = ((Date.now() - state.busySince) / 1000).toFixed(1);
    const activity = state.activity ? `  ${truncateVisible(sanitizeText(state.activity), Math.max(8, Math.floor(width / 3)))}` : '';
    right = `${paint(state.spinner || glyphs.spinner[0], theme.warning, theme)} ${paint(`working ${seconds}s`, theme.warning, theme)}${paint(activity, theme.dim, theme)}`;
  } else if (state.usage && (state.usage.prompt_tokens || state.usage.completion_tokens)) {
    const format = value => Number(value) >= 1000 ? `${(Number(value) / 1000).toFixed(1)}k` : String(Number(value) || 0);
    right = `${paint(`${glyphs.up} ${format(state.usage.prompt_tokens || 0)}`, theme.teal, theme)}${paint('  ', theme.dim, theme)}${paint(`${glyphs.down} ${format(state.usage.completion_tokens || 0)}`, theme.violet, theme)}${paint(' tokens', theme.dim, theme)}`;
  } else {
    right = paint(`${glyphs.chevron} Ctrl+O help`, theme.dim, theme);
  }
  const gap = Math.max(1, width - displayWidth(left) - displayWidth(right));
  return truncateVisible(left, Math.max(0, width - displayWidth(right) - 1)) + ' '.repeat(gap) + truncateVisible(right, Math.max(0, width - displayWidth(left) - 1));
}

function hintLine(width, theme, colors, glyphs) {
  const render = parts => parts
    .map(([key, action]) => `${paint(key, theme.accentSoft, theme)}${paint(` ${action}`, theme.dim, theme)}`)
    .join(paint('  ·  ', theme.border, theme));
  const full = [['enter', 'send'], ['ctrl+j', 'newline'], ['/', 'commands'], ['ctrl+o', 'help'], ['ctrl+c', 'cancel'], ['ctrl+d', 'exit']];
  const short = [['enter', 'send'], ['/', 'commands'], ['ctrl+o', 'help']];
  const text = width >= displayWidth(render(full)) + 2 ? render(full) : render(short);
  return paint(truncateVisible(text, width), theme.dim, theme);
}

function headerLines(state, width, theme, colors, glyphs) {
  const versionBadge = state.version
    ? ` ${paint(`v${String(state.version).replace(/^v/i, '')} `, theme.bold + theme.accentSoft + theme.tabBg, theme)}`
    : '';
  const brand = `${paint(glyphs.diamond, theme.accentGlow, theme)} ${paint('RACoN', theme.bold + theme.accent, theme)}${versionBadge}`;
  const endpointText = state.endpoint ? state.endpoint.replace(/^https?:\/\//, '') : '';
  const right = endpointText
    ? `${paint(glyphs.tabActive, theme.success, theme)} ${paint(endpointText, theme.dim, theme)}`
    : '';
  const gap = Math.max(1, width - displayWidth(brand) - displayWidth(right));
  const row1 = truncateVisible(brand, Math.max(0, width - displayWidth(right) - 1)) +
    ' '.repeat(gap) +
    truncateVisible(right, Math.max(0, width - displayWidth(brand) - 1));
  const workspaceLabel = `${paint(glyphs.chevron, theme.teal, theme)} ${paint('workspace', theme.dim, theme)}`;
  const path = paint(truncateVisible(state.workspace || '', Math.max(8, width - displayWidth(workspaceLabel) - 2)), theme.muted, theme);
  return [row1, truncateVisible(`${workspaceLabel} ${path}`, width)];
}

export function renderFrame(state, { width = 80, height = 24, colors = true, ascii = false } = {}) {
  const theme = makeTheme(colors, truecolorEnabled(colors ? { isTTY: true } : null));
  const glyphs = glyphsFor(ascii);
  const header = headerLines(state, width, theme, colors, glyphs);
  const tabs = tabBarLines(state, width, theme, colors, glyphs);
  const helpOpen = Boolean(state.showHelp);
  const view = VIEWS.includes(state.view) ? state.view : 'chat';
  const chat = !helpOpen && view === 'chat';
  const notice = state.notice
    ? [paint(truncateVisible(sanitizeText(state.notice), width), theme.warning, theme)]
    : [];
  const jump = chat && state.scroll > 0
    ? [paint('↓ Jump to latest (Ctrl+End) · mouse wheel scrolls', theme.dim, theme)]
    : [];
  const tasks = chat ? taskLines(state, width, theme, colors, glyphs) : [];
  const slash = chat && !state.permission ? slashMenuLines(state, width, theme, colors, glyphs) : [];
  const permission = chat ? permissionLines(state, width, theme, colors, glyphs) : [];
  const composer = chat && !state.permission ? composerBlock(state, width, theme, colors, glyphs) : [];
  const bottom = helpOpen
    ? [
        ...notice,
        statusLine(state, width, theme, colors, glyphs),
        paint('PgUp/PgDn or ↑/↓ scroll · Esc or Ctrl+O close', theme.dim, theme)
      ]
    : chat
      ? [
          ...jump,
          ...tasks,
          ...slash,
          ...permission,
          ...composer,
          ...notice,
          statusLine(state, width, theme, colors, glyphs),
          hintLine(width, theme, colors, glyphs)
        ]
      : [
          ...notice,
          statusLine(state, width, theme, colors, glyphs),
          viewHintLine(view, width, theme, colors)
        ];

  const welcome = !state.messages?.some(message => ['user', 'assistant', 'tool'].includes(message.role));
  let body;
  if (helpOpen) {
    body = helpLines(width, theme, colors, state, glyphs);
  } else if (view !== 'chat') {
    body = viewLines(view, state, width, height, theme, colors, glyphs);
  } else if (welcome) {
    body = welcomeLines(width, height, theme, colors, state, glyphs);
  } else {
    body = buildTranscript(state, width, theme, colors, glyphs);
  }

  const bodyHeight = Math.max(1, height - header.length - tabs.length - bottom.length);
  const pad = lines => {
    const output = lines.slice(0, bodyHeight);
    while (output.length < bodyHeight) output.push('');
    return output;
  };
  const maxScroll = Math.max(0, body.length - bodyHeight);
  let visible;
  let offset = 0;
  if (helpOpen) {
    offset = Math.min(Math.max(0, Number(state.helpScroll) || 0), maxScroll);
    visible = pad(body.slice(offset, offset + bodyHeight));
  } else if (view !== 'chat' || welcome) {
    visible = pad(body);
  } else if (state.scroll > 0) {
    offset = Math.max(0, body.length - bodyHeight - Math.min(state.scroll, maxScroll));
    visible = pad(body.slice(offset, offset + bodyHeight));
  } else {
    offset = Math.max(0, body.length - bodyHeight);
    visible = pad(body.slice(offset));
  }

  if (chat && state.selection) {
    visible = applySelection(visible, offset, state.selection);
  }
  state._layout = {
    bodyTop: header.length + tabs.length,
    bodyHeight,
    offset,
    view,
    chat
  };
  state._visible = visible.map(line => stripAnsi(line));

  return [...header, ...tabs, ...visible, ...bottom].slice(-height).map(line => truncateVisible(line, width));
}

export function composerReduce(state, key, pageSize = 10) {
  const result = {};
  const text = String(state.composer || '');
  const hasNewline = text.includes('\n');

  const insert = value => {
    state.composer = text.slice(0, state.cursor) + value + text.slice(state.cursor);
    state.cursor += value.length;
  };
  const deleteBefore = count => {
    state.composer = text.slice(0, Math.max(0, state.cursor - count)) + text.slice(state.cursor);
    state.cursor = Math.max(0, state.cursor - count);
  };

  if (key === 'enter') {
    if (state.busy) return { notice: 'Wait for the current response or press Ctrl+C.' };
    if (!text.trim()) return {};
    result.submit = text;
    return result;
  }
  if (key === 'ctrl+j') { insert('\n'); return result; }
  if (key === 'ctrl+c') {
    if (state.busy) return { cancel: true };
    if (text) { state.composer = ''; state.cursor = 0; state.historyIndex = null; return {}; }
    return { exit: true };
  }
  if (key === 'ctrl+d') {
    if (!text && !state.busy) return { exit: true };
    return {};
  }
  if (key === 'ctrl+o') {
    state.showHelp = !state.showHelp;
    state.helpScroll = 0;
    state.scroll = 0;
    return result;
  }
  if (key === 'ctrl+l') { result.clear = true; return result; }
  if (key === 'ctrl+t') { state.expandTools = !state.expandTools; return result; }
  if (key === 'escape') { state.showHelp = false; state.slashIndex = 0; state.scroll = 0; return result; }
  if (key === 'pageup') { state.scroll += pageSize; return result; }
  if (key === 'pagedown') { state.scroll = Math.max(0, state.scroll - pageSize); return result; }
  if (key === 'ctrl+end') { state.scroll = 0; return result; }
  if (key === 'backspace') { if (state.cursor > 0) deleteBefore(1); return result; }
  if (key === 'delete') {
    state.composer = text.slice(0, state.cursor) + text.slice(state.cursor + 1);
    return result;
  }
  if (key === 'left') { state.cursor = Math.max(0, state.cursor - 1); return result; }
  if (key === 'right') { state.cursor = Math.min(text.length, state.cursor + 1); return result; }
  if (key === 'home' || key === 'ctrl+a') {
    state.cursor = text.lastIndexOf('\n', Math.max(0, state.cursor - 1)) + 1;
    return result;
  }
  if (key === 'end' || key === 'ctrl+e') {
    const next = text.indexOf('\n', state.cursor);
    state.cursor = next === -1 ? text.length : next;
    return result;
  }
  if (key === 'ctrl+u') {
    const start = text.lastIndexOf('\n', Math.max(0, state.cursor - 1)) + 1;
    state.composer = text.slice(0, start) + text.slice(state.cursor);
    state.cursor = start;
    return result;
  }
  if (key === 'ctrl+w') {
    const before = text.slice(0, state.cursor);
    const match = /(\s+)(\S+)$|\S+$/.exec(before);
    if (match) deleteBefore(match[0].length);
    return result;
  }
  if (key === 'up' || key === 'down') {
    if (!hasNewline && state.history?.length) {
      if (state.historyIndex === null) state.draft = text;
      if (key === 'up') {
        state.historyIndex = Math.min(state.history.length - 1, (state.historyIndex ?? -1) + 1);
        state.composer = state.history[state.history.length - 1 - state.historyIndex] || '';
      } else if (state.historyIndex !== null) {
        state.historyIndex -= 1;
        state.composer = state.historyIndex < 0 ? state.draft || '' : state.history[state.history.length - 1 - state.historyIndex] || '';
        if (state.historyIndex < 0) state.historyIndex = null;
      }
      state.cursor = state.composer.length;
      return result;
    }
    const lineStart = text.lastIndexOf('\n', Math.max(0, state.cursor - 1)) + 1;
    const column = state.cursor - lineStart;
    if (key === 'up') {
      if (lineStart === 0) return result;
      const previousStart = text.lastIndexOf('\n', Math.max(0, lineStart - 2)) + 1;
      state.cursor = Math.min(previousStart + column, lineStart - 1);
    } else {
      const lineEnd = text.indexOf('\n', state.cursor);
      if (lineEnd === -1) return result;
      const nextStart = lineEnd + 1;
      const nextEnd = text.indexOf('\n', nextStart);
      state.cursor = Math.min(nextStart + column, nextEnd === -1 ? text.length : nextEnd);
    }
    return result;
  }
  if (key === 'tab') {
    const matches = slashMatches(text);
    if (matches.length) {
      state.composer = `${matches[Math.min(state.slashIndex || 0, matches.length - 1)][0]} `;
      state.cursor = state.composer.length;
    }
    return result;
  }
  if (key.length === 1 || [...key].length === 1) {
    insert(key);
  }
  return result;
}

function knownSequence(buffer) {
  const sequences = [
    ['\x1b[1;5F', 'ctrl+end'], ['\x1b[1;5H', 'ctrl+home'],
    ['\x1b[1;2F', 'ctrl+end'], ['\x1b[1;2H', 'ctrl+home'],
    ['\x1b[1;2A', 'shift+up'], ['\x1b[1;2B', 'shift+down'],
    ['\x1b[1;3A', 'alt+up'], ['\x1b[1;3B', 'alt+down'],
    ['\x1b[1;5A', 'ctrl+up'], ['\x1b[1;5B', 'ctrl+down'],
    ['\x1b[5~', 'pageup'], ['\x1b[6~', 'pagedown'],
    ['\x1b[3~', 'delete'], ['\x1b[2~', 'insert'],
    ['\x1b[H', 'home'], ['\x1b[F', 'end'],
    ['\x1bOH', 'home'], ['\x1bOF', 'end'],
    ['\x1bOA', 'up'], ['\x1bOB', 'down'], ['\x1bOC', 'right'], ['\x1bOD', 'left'],
    ['\x1b[A', 'up'], ['\x1b[B', 'down'], ['\x1b[C', 'right'], ['\x1b[D', 'left'],
    ['\x1b[Z', 'shift+tab']
  ];
  return sequences.find(([sequence]) => buffer.startsWith(sequence));
}

function controlKey(char) {
  return {
    '\r': 'enter', '\n': 'ctrl+j', '\t': 'tab', '\x7f': 'backspace', '\x08': 'backspace',
    '\x03': 'ctrl+c', '\x04': 'ctrl+d', '\x0f': 'ctrl+o', '\x0c': 'ctrl+l',
    '\x15': 'ctrl+u', '\x17': 'ctrl+w', '\x01': 'ctrl+a', '\x05': 'ctrl+e',
    '\x14': 'ctrl+t', '\x02': 'ctrl+b', '\x06': 'ctrl+f', '\x07': 'ctrl+g',
    '\x0e': 'ctrl+n', '\x10': 'ctrl+p', '\x19': 'ctrl+y'
  }[char];
}

export function createTui({
  input = stdin,
  output = stdout,
  version = '',
  mode = 'network',
  model = 'racon',
  workspace = process.cwd(),
  endpoint = '',
  toolsEnabled = true,
  onSubmit,
  onCancel,
  onExit,
  onReset,
  onClear,
  onToolsChanged,
  onModelChanged,
  onViewChange,
  onRefresh,
  onService,
  onCopy,
  colors,
  ascii = false
}) {
  const theme = makeTheme(colorEnabled(output, colors), truecolorEnabled(output));
  const glyphs = glyphsFor(ascii);
  const state = {
    version,
    mode,
    model,
    workspace,
    endpoint,
    toolsEnabled,
    view: 'chat',
    viewData: { dashboard: null, models: null, workers: null, service: null },
    modelsIndex: 0,
    mouseEnabled: true,
    selection: null,
    messages: [],
    composer: '',
    cursor: 0,
    history: [],
    historyIndex: null,
    draft: '',
    slashIndex: 0,
    busy: false,
    busySince: Date.now(),
    spinner: glyphs.spinner[0],
    activity: '',
    tasks: new Map(),
    usage: null,
    scroll: 0,
    showHelp: false,
    helpScroll: 0,
    expandTools: false,
    notice: '',
    permission: null,
    permissionResolve: null
  };
  state.messages.push({
    role: 'status',
    text: `${mode} · model ${model} · local tools ${toolsEnabled ? 'on' : 'off'} · ${workspace}`
  });

  let closed = false;
  let paintTimer = null;
  let previousLines = [];
  let previousSize = '';
  let escapeTimer = null;
  let inputBuffer = '';
  let resolveExit;
  const done = new Promise(resolve => { resolveExit = resolve; });
  const useColors = theme.enabled;

  const render = () => {
    if (closed) return;
    const { width, height } = terminalSize(output);
    const frame = renderFrame(state, { width, height, colors: useColors, ascii });
    const sizeKey = `${width}x${height}`;
    if (sizeKey !== previousSize) {
      output.write(`${ESC}2J${ESC}H`);
      previousSize = sizeKey;
      previousLines = [];
    }
    for (let row = 0; row < frame.length; row += 1) {
      if (frame[row] !== previousLines[row]) {
        output.write(`${ESC}${row + 1};1H${ESC}2K${frame[row]}`);
      }
    }
    previousLines = frame;
    const chat = !state.showHelp && state.view === 'chat';
    if (state.permission || !chat) {
      output.write(`${ESC}?25l`);
    } else {
      const noticeCount = state.notice ? 1 : 0;
      const taskCount = state.tasks.size ? 1 + state.tasks.size : 0;
      const jumpCount = state.scroll > 0 ? 1 : 0;
      const slashCount = slashMenuLines(state, width, theme, useColors, glyphs).length;
      const block = composerBlock(state, width, theme, useColors, glyphs);
      const bodyHeight = Math.max(1, height - 3 - noticeCount - taskCount - jumpCount - slashCount - block.length - 2);
      const composerTop = 3 + bodyHeight + jumpCount + taskCount + slashCount;
      const cursor = composerCursor(state, width);
      const row = Math.min(height - 1, composerTop + 1 + cursor.line + 1);
      const col = Math.min(Math.max(1, width - 1), 5 + cursor.col);
      output.write(`${ESC}${row};${col}H${ESC}?25h`);
    }
  };

  const schedule = () => {
    if (paintTimer) return;
    paintTimer = setTimeout(() => {
      paintTimer = null;
      render();
    }, 30);
  };

  const scrollBy = amount => {
    state.selection = null;
    state.scroll = Math.max(0, (state.scroll || 0) + amount);
    schedule();
  };

  const scrollHelpBy = amount => {
    state.helpScroll = Math.max(0, (state.helpScroll || 0) + amount);
    schedule();
  };

  const deliverCopy = text => {
    const value = String(text ?? '').trim();
    if (!value) {
      state.notice = 'Nothing to copy.';
      schedule();
      return;
    }
    if (typeof onCopy !== 'function') {
      output.write(`\x1b]52;c;${Buffer.from(value, 'utf8').toString('base64')}\x07`);
      state.notice = `Copied ${value.length} chars.`;
      schedule();
      return;
    }
    Promise.resolve(onCopy(value))
      .then(result => {
        const ok = result === true || result?.ok;
        const method = result?.method ? ` via ${result.method}` : '';
        state.notice = ok
          ? `Copied ${value.length} chars${method}.`
          : `Copy failed${result?.error ? `: ${result.error}` : ''} — try Shift+drag or /mouse off.`;
        schedule();
      })
      .catch(error => {
        state.notice = `Copy failed: ${error.message || error}`;
        schedule();
      });
  };

  const copyLastAssistant = () => {
    const message = [...(state.messages || [])].reverse()
      .find(item => item.role === 'assistant' && String(item.text || '').trim());
    deliverCopy(message?.text || '');
  };

  const copySelection = () => {
    if (!state.selection || !state._visible) return;
    const layout = state._layout || { offset: 0 };
    deliverCopy(selectionText(state._visible, layout.offset, state.selection));
  };

  const switchView = (view, notify = true) => {
    if (!VIEWS.includes(view)) return;
    state.view = view;
    state.selection = null;
    state.showHelp = false;
    state.scroll = 0;
    state.helpScroll = 0;
    state.slashIndex = 0;
    if (notify) onViewChange?.(view);
    schedule();
  };

  const cycleView = direction => {
    const index = VIEWS.indexOf(state.view);
    const next = VIEWS[(index + direction + VIEWS.length) % VIEWS.length];
    switchView(next);
  };

  const setMouse = enabled => {
    state.mouseEnabled = Boolean(enabled);
    output.write(enabled
      ? `${ESC}?1002h${ESC}?1006h`
      : `${ESC}?1002l${ESC}?1006l`);
    state.notice = enabled
      ? 'Mouse capture on: drag selects and copies, wheel scrolls.'
      : 'Mouse capture off: select text natively; use PgUp/PgDn or Ctrl+B/F to scroll.';
    schedule();
  };

  const runServiceAction = action => {
    if (typeof onService !== 'function') return;
    state.notice = `${action} requested…`;
    schedule();
    Promise.resolve(onService(action))
      .then(result => {
        state.notice = result?.message || `${action} finished.`;
        onRefresh?.('service');
        schedule();
      })
      .catch(error => {
        state.notice = `${action} failed: ${error.message || error}`;
        schedule();
      });
  };

  const finish = code => {
    if (closed) return;
    closed = true;
    if (state.permissionResolve) {
      const resolve = state.permissionResolve;
      state.permission = null;
      state.permissionResolve = null;
      resolve('deny');
    }
    clearInterval(spinnerTimer);
    if (paintTimer) clearTimeout(paintTimer);
    if (escapeTimer) clearTimeout(escapeTimer);
    input.off?.('data', onData);
    try { input.setRawMode(false); } catch {}
    try { input.pause(); } catch {}
    output.write(`${ESC}?25h${ESC}?2004l${ESC}?1006l${ESC}?1002l${ESC}?1049l`);
    resolveExit?.(code);
    onExit?.(code);
  };

  const spinnerTimer = setInterval(() => {
    state.spinner = glyphs.spinner[Math.floor(Date.now() / 100) % glyphs.spinner.length];
    if (state.busy) schedule();
  }, 120);
  spinnerTimer.unref?.();

  const applyResult = result => {
    if (!result) return;
    if (result.notice) { state.notice = result.notice; schedule(); return; }
    if (result.cancel) { onCancel?.(); return; }
    if (result.clear) { state.messages = []; state.scroll = 0; onClear?.(); schedule(); return; }
    if (result.exit) { finish(0); return; }
    if (result.submit !== undefined) {
      const text = result.submit.trim();
      if (!text) return;
      state.composer = '';
      state.cursor = 0;
      state.historyIndex = null;
      state.history.push(text);
      state.scroll = 0;
      state.notice = '';
      if (text.startsWith('/')) {
        handleCommand(text);
      } else {
        state.messages.push({ role: 'user', text });
        schedule();
        onSubmit?.(text);
      }
    }
  };

  const handleCommand = text => {
    const [name, ...rest] = text.split(/\s+/);
    const argument = rest.join(' ').trim();
    switch (name.toLowerCase()) {
      case '/exit': finish(0); return;
      case '/help': state.showHelp = true; state.helpScroll = 0; schedule(); return;
      case '/clear': state.messages = []; state.scroll = 0; onClear?.(); schedule(); return;
      case '/status': {
        state.messages.push({
          role: 'status',
          text: `mode ${state.mode}  model ${state.model}  workspace ${state.workspace}  tools ${state.toolsEnabled ? 'on' : 'off'}  messages ${state.messages.filter(item => item.role === 'user').length}${state.endpoint ? `  endpoint ${state.endpoint}` : ''}`
        });
        schedule();
        return;
      }
      case '/reset':
        state.messages = [];
        state.tasks.clear();
        state.usage = null;
        state.scroll = 0;
        onReset?.();
        schedule();
        return;
      case '/tools': {
        const value = argument.toLowerCase();
        if (value === 'on') state.toolsEnabled = true;
        else if (value === 'off') state.toolsEnabled = false;
        else state.toolsEnabled = !state.toolsEnabled;
        onToolsChanged?.(state.toolsEnabled);
        state.messages.push({ role: 'status', text: `Local tools ${state.toolsEnabled ? 'enabled' : 'disabled'}.` });
        schedule();
        return;
      }
      case '/model': {
        if (!argument) {
          state.messages.push({ role: 'status', text: `Current model: ${state.model}` });
        } else {
          state.model = argument;
          onModelChanged?.(argument);
          state.messages.push({ role: 'status', text: `Model set to ${argument}.` });
        }
        schedule();
        return;
      }
      case '/task': {
        if (!argument) { state.messages.push({ role: 'status', text: 'Usage: /task <prompt>' }); schedule(); return; }
        state.messages.push({ role: 'user', text: argument });
        state.scroll = 0;
        schedule();
        onSubmit?.(argument, { task: true });
        return;
      }
      case '/chat':
      case '/dashboard':
      case '/models':
      case '/workers':
      case '/service':
        switchView(name.slice(1));
        return;
      case '/copy':
        copyLastAssistant();
        return;
      case '/mouse':
        setMouse(argument.toLowerCase() !== 'off');
        return;
      default:
        state.messages.push({ role: 'status', text: `Unknown command: ${name}. Try /help.` });
        schedule();
    }
  };

  const onKey = key => {
    if (state.permission) {
      const answer = [...String(key)][0].toLowerCase();
      if (answer === 'y' || answer === 'a' || answer === 'n' || key === 'escape' || key === 'ctrl+c') {
        const verdict = answer === 'y' ? 'once' : answer === 'a' ? 'always' : 'deny';
        const resolve = state.permissionResolve;
        state.permission = null;
        state.permissionResolve = null;
        resolve?.(verdict);
        schedule();
      }
      return;
    }
    if (state.showHelp) {
      if (key === 'ctrl+o' || key === 'escape' || key === 'enter' || key === 'ctrl+c') {
        state.showHelp = false;
        schedule();
        return;
      }
      const page = Math.max(4, terminalSize(output).height - 8);
      if (key === 'pageup' || key === 'shift+up' || key === 'alt+up') { scrollHelpBy(-(key === 'pageup' ? page : 1)); return; }
      if (key === 'pagedown' || key === 'shift+down' || key === 'alt+down') { scrollHelpBy(key === 'pagedown' ? page : 1); return; }
      if (key === 'ctrl+up') { scrollHelpBy(-5); return; }
      if (key === 'ctrl+down') { scrollHelpBy(5); return; }
      if (key === 'home' || key === 'ctrl+end') { state.helpScroll = 0; schedule(); return; }
      return;
    }
    if (key === 'ctrl+o') { state.showHelp = true; state.helpScroll = 0; schedule(); return; }
    if (key === 'ctrl+t') { state.expandTools = !state.expandTools; schedule(); return; }
    if (key === 'ctrl+n') { cycleView(1); return; }
    if (key === 'ctrl+p') { cycleView(-1); return; }
    if (key === 'ctrl+y') { copyLastAssistant(); return; }
    if (state.view !== 'chat') {
      if (key === 'escape') { state.selection = null; schedule(); return; }
      if (key === 'r') {
        onRefresh?.(state.view);
        state.notice = 'Refreshing…';
        schedule();
        return;
      }
      if (state.view === 'models') {
        const ids = state.viewData?.models?.ids || [];
        if (key === 'up') { state.modelsIndex = Math.max(0, (state.modelsIndex || 0) - 1); schedule(); return; }
        if (key === 'down') { state.modelsIndex = Math.min(Math.max(0, ids.length - 1), (state.modelsIndex || 0) + 1); schedule(); return; }
        if (key === 'enter' && ids.length) {
          const selected = ids[Math.min(state.modelsIndex || 0, ids.length - 1)];
          state.model = selected;
          onModelChanged?.(selected);
          state.notice = `Model set to ${selected}.`;
          schedule();
          return;
        }
      }
      if (state.view === 'service') {
        if (key === 'i') { runServiceAction('install'); return; }
        if (key === 'x') { runServiceAction('uninstall'); return; }
        if (key === 's') { runServiceAction('start'); return; }
        if (key === 't') { runServiceAction('stop'); return; }
      }
      if (key === 'ctrl+c') { finish(0); return; }
      return;
    }
    if (key === 'ctrl+c' && state.busy) { onCancel?.(); return; }
    if (key === 'escape') state.selection = null;
    if (key === 'shift+up' || key === 'alt+up') { scrollBy(1); return; }
    if (key === 'shift+down' || key === 'alt+down') { scrollBy(-1); return; }
    if (key === 'ctrl+up' || key === 'ctrl+b') { scrollBy(5); return; }
    if (key === 'ctrl+down' || key === 'ctrl+f') { scrollBy(-5); return; }
    if (key === 'ctrl+g') { state.scroll = 0; state.selection = null; schedule(); return; }
    if (state.scroll > 0 && (key === 'up' || key === 'down')) {
      scrollBy(key === 'up' ? 1 : -1);
      return;
    }
    if (key === 'ctrl+l') { state.messages = []; state.scroll = 0; onClear?.(); schedule(); return; }
    if (key === 'pageup' || key === 'pagedown' || key === 'ctrl+end') {
      applyResult(composerReduce(state, key, Math.max(4, terminalSize(output).height - 8)));
      schedule();
      return;
    }
    const matches = slashMatches(state.composer);
    if (matches.length && (key === 'up' || key === 'down' || key === 'tab')) {
      if (key === 'tab') {
        const selected = Math.min(state.slashIndex || 0, matches.length - 1);
        state.composer = `${matches[selected][0]} `;
        state.cursor = state.composer.length;
        schedule();
        return;
      }
      state.slashIndex = (state.slashIndex + (key === 'up' ? -1 : 1) + matches.length) % matches.length;
      schedule();
      return;
    }
    const result = composerReduce(state, key, Math.max(4, terminalSize(output).height - 8));
    if (result.submit !== undefined && state.composer.startsWith('/')) {
      const pending = slashMatches(state.composer);
      if (pending.length && state.slashIndex < pending.length && !state.composer.includes(' ')) {
        state.composer = `${pending[state.slashIndex][0]} `;
        state.cursor = state.composer.length;
        schedule();
        return;
      }
    }
    applyResult(result);
    schedule();
  };

  const processBuffer = () => {
    while (inputBuffer) {
      if (inputBuffer.startsWith('\x1b[200~')) {
        const end = inputBuffer.indexOf('\x1b[201~', 6);
        if (end === -1) return;
        const pasted = sanitizeText(inputBuffer.slice(6, end)).replace(/\r\n?/g, '\n');
        inputBuffer = inputBuffer.slice(end + 6);
        if (pasted) {
          state.composer = state.composer.slice(0, state.cursor) + pasted + state.composer.slice(state.cursor);
          state.cursor += pasted.length;
        }
        schedule();
        continue;
      }
      if (inputBuffer.startsWith('\x1b[<')) {
        const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(inputBuffer);
        if (!mouse) {
          if (inputBuffer.length < 32) return;
          inputBuffer = '';
          continue;
        }
        inputBuffer = inputBuffer.slice(mouse[0].length);
        const code = Number(mouse[1]);
        const x = Math.max(0, Number(mouse[2]) - 1);
        const y = Math.max(0, Number(mouse[3]) - 1);
        const released = mouse[4] === 'm';
        const motion = (code & 32) === 32;
        const button = code & ~32;
        const layout = state._layout;
        if (released) {
          if (state.selection) copySelection();
          continue;
        }
        if (button === 64 || button === 65) {
          const direction = button === 64 ? 1 : -1;
          if (state.showHelp) scrollHelpBy(-direction * 3);
          else if (state.view === 'chat') scrollBy(direction * 3);
          continue;
        }
        if (button !== 0) continue;
        if (motion) {
          if (state.selection && layout?.chat) {
            const top = layout.bodyTop;
            const bottom = layout.bodyTop + layout.bodyHeight - 1;
            const clamped = Math.min(bottom, Math.max(top, y));
            state.selection.end = { line: layout.offset + (clamped - top), col: x };
            schedule();
          }
          continue;
        }
        if (state._tabRow !== undefined && y === state._tabRow) {
          const span = (state._tabSpans || []).find(item => x >= item.start && x <= item.end);
          if (span) switchView(span.view);
          continue;
        }
        if (layout?.chat) {
          const inside = y >= layout.bodyTop && y < layout.bodyTop + layout.bodyHeight;
          if (inside) {
            const line = layout.offset + (y - layout.bodyTop);
            state.selection = { start: { line, col: x }, end: { line, col: x } };
            state.notice = '';
          } else {
            state.selection = null;
          }
          schedule();
        }
        continue;
      }
      if (inputBuffer.startsWith('\x1b')) {
        const match = knownSequence(inputBuffer);
        if (match) {
          inputBuffer = inputBuffer.slice(match[0].length);
          onKey(match[1]);
          continue;
        }
        const knownPrefix = ['\x1b[1;5F', '\x1b[1;5H', '\x1b[1;2F', '\x1b[1;2H', '\x1b[5~', '\x1b[6~', '\x1b[3~', '\x1b[2~', '\x1b[']
          .some(sequence => sequence.startsWith(inputBuffer));
        if (knownPrefix) {
          if (escapeTimer) clearTimeout(escapeTimer);
          escapeTimer = setTimeout(() => {
            escapeTimer = null;
            inputBuffer = inputBuffer.slice(1);
            onKey('escape');
            processBuffer();
          }, 25);
          return;
        }
        inputBuffer = inputBuffer.slice(1);
        onKey('escape');
        continue;
      }
      const char = [...inputBuffer][0];
      inputBuffer = inputBuffer.slice(char.length);
      const mapped = controlKey(char);
      if (mapped) onKey(mapped);
      else onKey(char);
    }
  };

  const onData = chunk => {
    inputBuffer += chunk;
    processBuffer();
  };

  try { input.setRawMode(true); } catch {}
  input.setEncoding?.('utf8');
  input.resume();
  output.write(`${ESC}?1049h${ESC}?2004h${ESC}?25l${ESC}?1002h${ESC}?1006h`);
  input.on('data', onData);
  output.on?.('resize', schedule);
  render();

  return {
    state,
    done,
    render: schedule,
    setView(view) { switchView(view, false); onViewChange?.(view); },
    setViewData(kind, data) {
      if (kind in state.viewData) state.viewData[kind] = data;
      schedule();
    },
    copyLastAssistant,
    appendUser(text) { state.messages.push({ role: 'user', text }); state.scroll = 0; schedule(); },
    startAssistant() { state.messages.push({ role: 'assistant', text: '', complete: false }); schedule(); },
    appendAssistant(text) {
      const last = [...state.messages].reverse().find(message => message.role === 'assistant' && !message.complete);
      if (last) last.text += text;
      else state.messages.push({ role: 'assistant', text });
      if (state.scroll === 0) schedule();
    },
    finishAssistant() {
      const last = [...state.messages].reverse().find(message => message.role === 'assistant' && !message.complete);
      if (last) {
        last.complete = true;
        if (!String(last.text).trim()) state.messages.splice(state.messages.indexOf(last), 1);
      }
      schedule();
    },
    appendStatus(text, level = 'info') { if (text) { state.messages.push({ role: 'status', text, level }); schedule(); } },
    appendTool(text, failed = false) {
      state.messages.push({ role: 'tool', name: '', args: '', output: String(text ?? ''), failed, pending: false });
      schedule();
    },
    toolStart(name, args) {
      state.messages.push({ role: 'tool', name: String(name ?? 'tool'), args, output: '', failed: false, pending: true });
      schedule();
    },
    toolResult(name, args, output) {
      const message = [...state.messages].reverse().find(item => item.role === 'tool' && item.pending);
      if (message) {
        message.pending = false;
        message.output = String(output ?? '');
        message.failed = /^Error:/.test(message.output) || message.output.includes('Permission denied');
        if (name) message.name = String(name);
        if (args !== undefined) message.args = args;
      } else {
        state.messages.push({
          role: 'tool',
          name: String(name ?? 'tool'),
          args,
          output: String(output ?? ''),
          failed: /^Error:/.test(String(output ?? '')),
          pending: false
        });
      }
      schedule();
    },
    setBusy(value, activity = '') { state.busy = Boolean(value); state.activity = activity; if (value) state.busySince = Date.now(); schedule(); },
    setActivity(activity) { state.activity = activity || ''; schedule(); },
    setUsage(usage) { state.usage = usage || state.usage; schedule(); },
    setNotice(text) { state.notice = text || ''; schedule(); },
    setMode(value) { state.mode = value; schedule(); },
    setModel(value) { state.model = value; schedule(); },
    setTools(value) { state.toolsEnabled = Boolean(value); schedule(); },
    setTasks(tasks) {
      state.tasks.clear();
      for (const task of tasks || []) state.tasks.set(task.task_id || task.id, task);
      schedule();
    },
    upsertTask(task) {
      if (!task) return;
      const key = task.task_id || task.id;
      if (!key) return;
      state.tasks.set(key, { ...(state.tasks.get(key) || {}), ...task });
      schedule();
    },
    requestPermission(details) {
      if (closed) return Promise.resolve('deny');
      state.permission = details;
      return new Promise(resolve => {
        state.permissionResolve = resolve;
        schedule();
      });
    },
    clear() { state.messages = []; state.tasks.clear(); state.scroll = 0; schedule(); },
    close(code = 0) { finish(code); },
    writeRaw(text) { output.write(text); }
  };
}
