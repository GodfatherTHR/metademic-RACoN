import { createInterface } from 'node:readline';
import { stdin, stdout } from 'node:process';

const ESC = '\x1b[';
const RESET = `${ESC}0m`;
const BOLD = `${ESC}1m`;
const DIM = `${ESC}2m`;
const ITALIC = `${ESC}3m`;
const UNDERLINE = `${ESC}4m`;
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(value) {
  return String(value ?? '').replace(ANSI_RE, '');
}

export function visibleWidth(value) {
  let width = 0;
  for (const char of stripAnsi(value)) {
    const code = char.codePointAt(0) || 0;
    const wide = (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1faff);
    width += wide ? 2 : 1;
  }
  return width;
}

export function truncatePlain(value, width) {
  const text = String(value ?? '');
  if (visibleWidth(text) <= width) return text;
  let output = '';
  let used = 0;
  for (const char of text) {
    const size = visibleWidth(char);
    if (used + size > Math.max(0, width - 1)) break;
    output += char;
    used += size;
  }
  return `${output}…`;
}

function colorEnabled(stream, option) {
  if (option === false || process.env.NO_COLOR !== undefined || process.env.TERM === 'dumb') return false;
  if (option === true) return true;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0') return true;
  return Boolean(stream?.isTTY);
}

function truecolorEnabled(stream) {
  return Boolean(stream?.isTTY) &&
    (/truecolor|24bit/i.test(process.env.COLORTERM || '') || /-truecolor$/i.test(process.env.TERM || ''));
}

function hexToRgb(hex) {
  const value = String(hex || '').replace('#', '');
  return `${parseInt(value.slice(0, 2), 16)};${parseInt(value.slice(2, 4), 16)};${parseInt(value.slice(4, 6), 16)}`;
}

export function createUi({ input = stdin, output = stdout, colors, ascii = false } = {}) {
  const enabled = colorEnabled(output, colors);
  const truecolor = enabled && truecolorEnabled(output);
  const fg = (hex, index) => truecolor ? `${ESC}38;2;${hexToRgb(hex)}m` : `${ESC}38;5;${index}m`;
  const bg = (hex, index) => truecolor ? `${ESC}48;2;${hexToRgb(hex)}m` : `${ESC}48;5;${index}m`;
  const theme = enabled ? {
    enabled: true,
    accent: fg('#5b9dff', 75),
    accentStrong: fg('#3b82f6', 69),
    accentSoft: fg('#8ab4ff', 111),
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
    badgeBg: bg('#1b2b45', 236),
    selectedBg: bg('#20395f', 237),
    bold: BOLD,
    dimStyle: DIM,
    italic: ITALIC,
    underline: UNDERLINE
  } : {
    enabled: false,
    accent: '', accentStrong: '', accentSoft: '', teal: '', violet: '',
    text: '', muted: '', dim: '', border: '', borderStrong: '',
    success: '', warning: '', danger: '', badgeBg: '', selectedBg: '',
    bold: '', dimStyle: '', italic: '', underline: ''
  };
  const glyphs = ascii ? {
    topLeft: '+', topRight: '+', bottomLeft: '+', bottomRight: '+',
    horizontal: '-', vertical: '|', diamond: '*', arrow: '>', bullet: '-',
    check: 'ok', cross: 'x', warn: '!', info: 'i', dot: '*'
  } : {
    topLeft: '╭', topRight: '╮', bottomLeft: '╰', bottomRight: '╯',
    horizontal: '─', vertical: '│', diamond: '◆', arrow: '›', bullet: '•',
    check: '✓', cross: '✗', warn: '!', info: 'i', dot: '●'
  };

  const paint = (text, ...styles) => {
    const active = styles.filter(Boolean);
    if (!active.length) return String(text ?? '');
    return `${active.join('')}${text}${RESET}`;
  };
  const columns = () => Math.max(40, Math.min(78, Number(output.columns) || 80) - 2);
  const write = text => output.write(text);
  const line = (text = '') => write(`${text}\n`);

  // A single readline session keeps buffered lines in order when several prompts
  // are answered quickly (paste/script/PTY). Readline is closed explicitly with close().
  let reader = null;
  let readerClosed = false;
  const queuedLines = [];
  const waiting = [];
  function ensureReader() {
    if (reader) return reader;
    reader = createInterface({
      input,
      output,
      terminal: Boolean(input?.isTTY && output?.isTTY)
    });
    reader.on('line', value => {
      const resolve = waiting.shift();
      if (resolve) resolve(String(value ?? ''));
      else queuedLines.push(String(value ?? ''));
    });
    reader.on('close', () => {
      readerClosed = true;
      while (waiting.length) waiting.shift()('');
    });
    return reader;
  }

  function close() {
    if (!reader) return;
    try { reader.close(); } catch {}
    reader = null;
  }

  function question(promptText) {
    ensureReader();
    write(promptText);
    if (queuedLines.length) return Promise.resolve(queuedLines.shift());
    if (readerClosed) return Promise.resolve('');
    return new Promise(resolve => waiting.push(resolve));
  }

  function box(title, bodyLines, { accent = theme.accent } = {}) {
    const width = columns();
    const inner = Math.max(8, width - 4);
    const plainTitle = truncatePlain(stripAnsi(title), Math.max(4, inner - 4));
    const heading = `${paint(glyphs.diamond, accent)} ${paint(plainTitle, theme.bold + accent)}`;
    const rule = title
      ? `${glyphs.horizontal.repeat(2)} ${heading} ${paint(glyphs.horizontal.repeat(Math.max(0, width - visibleWidth(heading) - 5)), theme.border)}`
      : paint(glyphs.horizontal.repeat(Math.max(0, width - 2)), theme.border);
    const rows = [paint(`${glyphs.topLeft}${glyphs.horizontal.repeat(Math.max(0, width - 2))}${glyphs.topRight}`, theme.border)];
    if (title) rows.push(`${paint(glyphs.vertical, theme.border)} ${truncateVisible(heading, inner)}${' '.repeat(Math.max(0, inner - visibleWidth(heading)))} ${paint(glyphs.vertical, theme.border)}`);
    for (const body of bodyLines || []) {
      const text = String(body ?? '');
      const plain = stripAnsi(text);
      const trimmed = plain.length > inner ? truncateVisible(text, inner) : text;
      const gap = Math.max(0, inner - visibleWidth(trimmed));
      rows.push(`${paint(glyphs.vertical, theme.border)} ${trimmed}${' '.repeat(gap)} ${paint(glyphs.vertical, theme.border)}`);
    }
    rows.push(paint(`${glyphs.bottomLeft}${glyphs.horizontal.repeat(Math.max(0, width - 2))}${glyphs.bottomRight}`, theme.border));
    return rows;
  }

  function truncateVisible(value, width) {
    const text = String(value ?? '');
    if (visibleWidth(text) <= width) return text;
    const plain = truncatePlain(stripAnsi(text), width);
    return paint(plain, theme.text);
  }

  function banner(title, subtitle = '') {
    const rows = box(title, subtitle ? [paint(subtitle, theme.muted)] : [], { accent: theme.accent });
    write(`${rows.join('\n')}\n`);
  }

  function panel(title, rows) {
    const body = (rows || []).map(([label, value, style]) => {
      const labelText = String(label ?? '');
      const valueText = String(value ?? '');
      const available = Math.max(12, columns() - labelText.length - 8);
      return `${paint(labelText.padEnd(14), theme.dim)} ${paint(truncatePlain(valueText, available), style || theme.text)}`;
    });
    write(`${box(title, body).join('\n')}\n`);
  }

  function status(kind, message) {
    const map = {
      ok: { icon: glyphs.check, style: theme.success },
      error: { icon: glyphs.cross, style: theme.danger },
      warn: { icon: glyphs.warn, style: theme.warning },
      info: { icon: glyphs.info, style: theme.accent }
    };
    const item = map[kind] || map.info;
    line(`  ${paint(item.icon, theme.bold + item.style)} ${paint(message, item.style === theme.accent ? theme.text : theme.muted)}`);
  }

  function info(message) { status('info', message); }
  function success(message) { status('ok', message); }
  function warn(message) { status('warn', message); }
  function error(message) { status('error', message); }

  function rule() {
    line(paint(glyphs.horizontal.repeat(columns()), theme.border));
  }

  async function ask(promptText, { defaultValue = '' } = {}) {
    const hint = defaultValue ? paint(`  [${defaultValue}]`, theme.dim) : '';
    const answer = await question(`${paint(promptText, theme.accent)}${hint}${paint(glyphs.arrow, theme.dim)} `);
    const value = String(answer ?? '').trim();
    return value || defaultValue;
  }

  async function confirm(promptText, defaultValue = true) {
    const suffix = defaultValue ? 'Y/n' : 'y/N';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const answer = (await ask(`${promptText} (${suffix})`)).toLowerCase();
      if (!answer) return defaultValue;
      if (['y', 'yes'].includes(answer)) return true;
      if (['n', 'no'].includes(answer)) return false;
      warn('Please answer y or n.');
    }
    return defaultValue;
  }

  async function menu({ title, subtitle = '', options = [], defaultIndex = 0, footer = '' } = {}) {
    const choices = (options || []).map(option => (
      typeof option === 'string' ? { label: option, value: option } : { ...option }
    )).filter(option => option && option.label);
    if (!choices.length) throw new Error('No choices available.');
    const fallback = Math.min(Math.max(0, Number(defaultIndex) || 0), choices.length - 1);
    line('');
    line(`  ${paint(glyphs.diamond, theme.accent)} ${paint(title, theme.bold + theme.accent)}`);
    if (subtitle) line(`    ${paint(subtitle, theme.muted)}`);
    line('');
    choices.forEach((option, index) => {
      const selected = index === fallback;
      const marker = selected ? paint(glyphs.arrow, theme.bold + theme.accent) : ' ';
      const number = paint(String(index + 1).padStart(2), selected ? theme.bold + theme.accent : theme.dim);
      const recommended = option.recommended ? ` ${paint('recommended', theme.teal)}` : '';
      const labelStyle = selected ? theme.bold + theme.text : theme.text;
      line(`  ${marker} ${number}  ${paint(option.label, labelStyle)}${recommended}`);
      if (option.hint) line(`        ${paint(truncatePlain(String(option.hint), Math.max(12, columns() - 10)), theme.dim)}`);
    });
    if (footer) line(`\n  ${paint(footer, theme.dim)}`);
    line('');
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const prompt = `  ${paint('Select', theme.accent)} ${paint(`[1-${choices.length}]`, theme.dim)}${paint(glyphs.arrow, theme.dim)} `;
      const answer = String(await question(prompt) ?? '').trim();
      if (!answer) return choices[fallback].value;
      const number = Number(answer);
      if (Number.isInteger(number) && number >= 1 && number <= choices.length) {
        return choices[number - 1].value;
      }
      const lowered = answer.toLowerCase();
      const match = choices.find(option =>
        String(option.value ?? '').toLowerCase() === lowered ||
        String(option.label ?? '').toLowerCase() === lowered
      );
      if (match) return match.value;
      warn(`Choose a number between 1 and ${choices.length}.`);
    }
    return choices[fallback].value;
  }

  return {
    enabled,
    theme,
    glyphs,
    paint,
    line,
    write,
    question,
    banner,
    panel,
    status,
    info,
    success,
    warn,
    error,
    rule,
    ask,
    confirm,
    menu,
    close,
    box,
    columns,
    truncate: truncatePlain,
    width: visibleWidth,
    ascii
  };
}

export default createUi;
