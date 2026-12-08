import type { RequestOptions } from '../client.js';
import { ZoomRtms } from './zoom-rtms.js';

let renameWarned = false;

/** Emit the `meetingDirectConnect` rename warning once per process. */
function warnRenamed(): void {
  if (renameWarned) return;
  renameWarned = true;
  const message = 'meetingDirectConnect is deprecated and will be removed in a future major version; '
    + 'use zoomRtms instead (same methods, calls /api/v1/zoom_rtms).';
  const proc = (globalThis as { process?: { emitWarning?: (msg: string, opts: { type: string; code: string }) => void } }).process;
  if (proc && typeof proc.emitWarning === 'function') {
    proc.emitWarning(message, { type: 'DeprecationWarning', code: 'MEETSTREAM_MEETING_DIRECT_CONNECT' });
  } else {
    console.warn(`DeprecationWarning: ${message}`);
  }
}

/**
 * @deprecated Renamed to {@link ZoomRtms} (`meetstream.zoomRtms`) in 1.6.0.
 * Calls the same `/zoom_rtms` routes and warns once per process.
 */
export class MeetingDirectConnect extends ZoomRtms {
  /** @deprecated Use `meetstream.zoomRtms.create()`. */
  override create(params: Record<string, unknown>, opts: RequestOptions = {}): Promise<unknown> {
    warnRenamed();
    return super.create(params, opts);
  }

  /** @deprecated Use `meetstream.zoomRtms.get()`. */
  override get(botId: string, opts: RequestOptions = {}): Promise<unknown> {
    warnRenamed();
    return super.get(botId, opts);
  }

  /** @deprecated Use `meetstream.zoomRtms.leave()`. */
  override leave(botId: string, opts: RequestOptions = {}): Promise<unknown> {
    warnRenamed();
    return super.leave(botId, opts);
  }
}
