/**
 * Streaming low-information detector for DSH's llm/stream waterfall.
 *
 * A small, dependency-free "convergence gate": stop a model call when the
 * same material keeps being produced without adding new information.
 * It does not try to read the model's intentions.
 */

import { deflateSync } from 'node:zlib';

export const DEFAULTS = Object.freeze({
  enabled: true,
  windowChars: 6000,
  minChars: 2200,
  checkEveryChars: 512,
  compressionThreshold: 0.12,
  lowRatioChecks: 2,
  maxOutputChars: 120000,
  notice: '（已收敛：检测到重复空转，已停止本次生成。）',
});

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

export function normalizeSettings(input = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  return {
    enabled: raw.enabled !== false,
    windowChars: Math.round(clampNumber(raw.windowChars, DEFAULTS.windowChars, 1000, 50000)),
    minChars: Math.round(clampNumber(raw.minChars, DEFAULTS.minChars, 500, 50000)),
    checkEveryChars: Math.round(clampNumber(raw.checkEveryChars, DEFAULTS.checkEveryChars, 64, 10000)),
    compressionThreshold: clampNumber(raw.compressionThreshold, DEFAULTS.compressionThreshold, 0.02, 0.5),
    lowRatioChecks: Math.round(clampNumber(raw.lowRatioChecks, DEFAULTS.lowRatioChecks, 1, 10)),
    maxOutputChars: Math.round(clampNumber(raw.maxOutputChars, DEFAULTS.maxOutputChars, 2000, 2000000)),
    notice: typeof raw.notice === 'string' && raw.notice.trim() !== '' ? raw.notice : DEFAULTS.notice,
  };
}

function normalizedSample(text) {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Lower is more repetitive. Natural prose is normally well above 0.2;
 * a repeated short phrase/paragraph falls far below 0.1.
 */
export function compressedRatio(text) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length === 0) return 1;
  return deflateSync(bytes, { level: 3 }).length / bytes.length;
}

export class LoopGuardDetector {
  constructor(settings) {
    this.settings = settings;
    this.monitor = settings.enabled;
    this.tail = '';
    this.totalChars = 0;
    this.sinceCheck = 0;
    this.lowStreak = 0;
    this.checks = 0;
    this.lastRatio = 1;
    this.reason = null;
  }

  disable() {
    this.monitor = false;
  }

  observe(text) {
    if (this.reason || !this.monitor || typeof text !== 'string' || text.length === 0) return;

    this.totalChars += text.length;
    this.tail += text;
    // Keep enough raw tail for one full window after trimming.
    const keep = this.settings.windowChars * 2;
    if (this.tail.length > keep) this.tail = this.tail.slice(-keep);

    if (this.totalChars >= this.settings.maxOutputChars) {
      this.reason = 'max-output';
      return;
    }

    this.sinceCheck += text.length;
    if (this.sinceCheck < this.settings.checkEveryChars) return;
    this.sinceCheck = 0;

    const sample = normalizedSample(this.tail.slice(-this.settings.windowChars));
    if (sample.length < this.settings.minChars) return;

    this.lastRatio = compressedRatio(sample);
    this.checks += 1;
    if (this.lastRatio < this.settings.compressionThreshold) this.lowStreak += 1;
    else this.lowStreak = 0;

    if (this.lowStreak >= this.settings.lowRatioChecks) this.reason = 'low-information';
  }

  snapshot() {
    return {
      reason: this.reason,
      totalChars: this.totalChars,
      checks: this.checks,
      lastRatio: Number(this.lastRatio.toFixed(4)),
      lowStreak: this.lowStreak,
    };
  }
}

/**
 * Wrap one model stream.
 *
 * On a trip we stop reading upstream, append a short visible text block,
 * and close with a normal "stop" finish. We stop monitoring as soon as a
 * tool call appears: cutting a stream mid-tool-call could make the agent
 * dispatch a half-built call.
 */
export async function* guardStream(inner, settings, hooks = {}) {
  const detector = new LoopGuardDetector(settings);
  let nextIndex = 0;

  for await (const chunk of inner) {
    if (chunk && typeof chunk === 'object') {
      if (Number.isInteger(chunk.index)) nextIndex = Math.max(nextIndex, chunk.index + 1);

      const isToolCallChunk =
        chunk.type === 'tool-call-delta' ||
        (chunk.type === 'block-start' && chunk.blockType === 'tool-call') ||
        (chunk.type === 'block-end' && chunk.block?.type === 'tool-call');
      if (isToolCallChunk) detector.disable();
    }

    yield chunk;

    if (chunk?.type === 'reasoning-delta' || chunk?.type === 'text-delta') {
      detector.observe(chunk.text);
      if (!detector.reason) continue;

      if (typeof hooks.onTrip === 'function') {
        try {
          hooks.onTrip(detector.reason, detector.snapshot());
        } catch {
          // Logging must never change the guard's control flow.
        }
      }

      const text = detector.reason === 'max-output'
        ? '（已达输出上限，已停止本次生成。）'
        : settings.notice;

      yield { type: 'block-start', index: nextIndex, blockType: 'text' };
      yield { type: 'text-delta', index: nextIndex, text };
      yield { type: 'block-end', index: nextIndex, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }
  }
}
