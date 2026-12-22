import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LoopGuardDetector, compressedRatio, guardStream, normalizeSettings } from './guard.js';
import { apply } from './index.js';

function chunkText(chunks) {
  return chunks
    .filter(c => c.type === 'text-delta' || c.type === 'reasoning-delta')
    .map(c => c.text)
    .join('');
}

async function* fromArray(items) {
  for (const item of items) yield item;
}

const settings = normalizeSettings({
  windowChars: 3000,
  minChars: 1200,
  checkEveryChars: 256,
  compressionThreshold: 0.12,
  lowRatioChecks: 2,
  maxOutputChars: 100000,
});

// 1. Natural, non-repeating prose/code (real project text) must pass.
const prose = readFileSync(new URL('./README.md', import.meta.url), 'utf8') +
  readFileSync(new URL('./guard.js', import.meta.url), 'utf8');
assert.ok(compressedRatio(prose) > settings.compressionThreshold, `prose ratio too low: ${compressedRatio(prose)}`);

const proseChunks = [];
for (let i = 0; i < prose.length; i += 40) proseChunks.push({ type: 'reasoning-delta', index: 0, text: prose.slice(i, i + 40) });
let gotProse = [];
for await (const chunk of guardStream(fromArray(proseChunks), settings)) gotProse.push(chunk);
assert.equal(gotProse.at(-1).type, 'reasoning-delta');
assert.equal(gotProse.filter(c => c.type === 'finish').length, 0);

// 2. Endless repeated closing loop must trip, append a notice, and end with stop.
const loop = 'Final. - Done. Let\'s send. - End. '.repeat(800);
const loopChunks = [];
for (let i = 0; i < loop.length; i += 40) loopChunks.push({ type: 'reasoning-delta', index: 0, text: loop.slice(i, i + 40) });
let sawTrip = null;
let gotLoop = [];
for await (const chunk of guardStream(fromArray(loopChunks), settings, { onTrip: (reason, stats) => { sawTrip = { reason, stats }; } })) gotLoop.push(chunk);
assert.equal(sawTrip?.reason, 'low-information', JSON.stringify(sawTrip));
assert.ok(gotLoop.some(c => c.type === 'text-delta' && c.text.includes('已收敛')));
assert.equal(gotLoop.at(-1).type, 'finish');
assert.equal(gotLoop.at(-1).reason.kind, 'stop');
assert.ok(chunkText(gotLoop).length < loop.length, 'must stop before the entire loop');

// 3. A tool call disables the guard for this stream (never cut a half-built call).
const toolCallChunks = [
  { type: 'reasoning-delta', index: 0, text: loop.slice(0, 3000) },
  { type: 'block-start', index: 1, blockType: 'tool-call' },
  { type: 'tool-call-delta', index: 1, id: 'call-1', name: 'demo', argumentsDelta: '{"x":' },
  { type: 'tool-call-delta', index: 1, id: 'call-1', argumentsDelta: '1}' },
  { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call-1', name: 'demo', arguments: '{"x":1}' } },
  { type: 'finish', reason: { kind: 'tool-calls' } },
];
let gotTool = [];
for await (const chunk of guardStream(fromArray(toolCallChunks), settings)) gotTool.push(chunk);
assert.equal(gotTool.length, toolCallChunks.length);
assert.equal(gotTool.at(-1).reason.kind, 'tool-calls');

// 4. Hard cap trips even for varied content.
const capSettings = normalizeSettings({ ...settings, maxOutputChars: 2000 });
const varied = Array.from({ length: 500 }, (_, i) => `item-${i}-${(i * 2654435761 >>> 0).toString(36)} `).join('');
let sawCap = false;
let gotCap = [];
for await (const chunk of guardStream(fromArray([{ type: 'text-delta', index: 0, text: varied }]), capSettings, { onTrip: r => { sawCap = r === 'max-output'; } })) gotCap.push(chunk);
assert.ok(sawCap, 'hard cap must trip');
assert.ok(gotCap.at(-1).type === 'finish');

console.log('loop-guard tests passed');
console.log('prose ratio:', compressedRatio(prose).toFixed(3));
console.log('loop ratio:', compressedRatio(loop.slice(0, 3000)).toFixed(3));

// 5. apply() wiring: a fake Cordis ctx registers on llm/stream and wraps next().
let registered = null;
const ctx = { on(event, listener) { registered = { event, listener }; } };
apply(ctx, settings);
assert.equal(registered?.event, 'llm/stream');
const wired = [];
for await (const chunk of registered.listener({ purpose: 'test' }, () => fromArray(loopChunks))) wired.push(chunk);
assert.ok(wired.some(c => c.type === 'text-delta' && c.text.includes('已收敛')));
assert.equal(wired.at(-1).type, 'finish');
