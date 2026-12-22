// index.js — dsh-loop-guard
// Host-only DSH plugin: guard model output streams against low-information loops.

import { guardStream, normalizeSettings } from './guard.js';

export const name = 'dsh-loop-guard';

export function apply(ctx, config) {
  const settings = normalizeSettings(config ?? {});
  if (!settings.enabled) return;

  ctx.on('llm/stream', (options, next) => {
    const inner = next();
    if (!inner || typeof inner[Symbol.asyncIterator] !== 'function') {
      console.warn('[dsh-loop-guard] llm/stream did not return an async iterable; passing through unchanged.');
      return inner;
    }

    return guardStream(inner, settings, {
      onTrip(reason, stats) {
        const label = options?.purpose ? ` purpose=${options.purpose}` : '';
        console.warn(`[dsh-loop-guard] stopped model stream: ${reason}${label} ${JSON.stringify(stats)}`);
      },
    });
  });
}
