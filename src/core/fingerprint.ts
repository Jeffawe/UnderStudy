/**
 * A step's fingerprint: `sha1(action|role|name|url_pattern)`.
 *
 * Two runs doing the same step produce the same fingerprint, which is how a
 * run's steps are recognised across runs, and how a lesson asks whether the
 * KIND of step it guards has ever failed (`foldLessons`, memory/notes.ts).
 */

import { createHash } from 'node:crypto';
import { urlPattern } from './sig.js';
import type { RawEvent } from './recording.js';

export function stepFingerprint(event: RawEvent): string {
  return createHash('sha1')
    .update([event.action, event.role ?? '', event.name ?? '', urlPattern(event.url)].join('|'))
    .digest('hex')
    .slice(0, 16);
}
