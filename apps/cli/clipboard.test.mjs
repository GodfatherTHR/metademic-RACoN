import assert from 'node:assert/strict';
import test from 'node:test';
import { clipboardCommands, copyText, osc52 } from './clipboard.mjs';

test('osc52 encodes the payload for the terminal clipboard', () => {
  assert.equal(osc52('hello'), '\x1b]52;c;aGVsbG8=\x07');
});

test('copyText falls back to OSC 52 when native clipboard tools are missing', async () => {
  const writes = [];
  const output = { write: value => writes.push(value) };
  const result = await copyText('hello', 'linux', { output });

  assert.equal(result.ok, true);
  assert.equal(result.method, 'osc52');
  assert.equal(result.length, 5);
  assert.deepEqual(writes, [osc52('hello')]);
});

test('clipboard commands cover Windows, macOS and Linux', () => {
  assert.deepEqual(clipboardCommands('win32'), [['clip', []]]);
  assert.deepEqual(clipboardCommands('darwin'), [['pbcopy', []]]);
  assert.deepEqual(
    clipboardCommands('linux').map(([command]) => command),
    ['wl-copy', 'xclip', 'xsel']
  );
});
