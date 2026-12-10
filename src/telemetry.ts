/**
 * Anonymous usage telemetry (PostHog). OFF by default.
 *
 * Turn it on with `MEETSTREAM_TELEMETRY=1` (or `true` / `on`) or
 * `new MeetStream({ telemetry: true })`. `DO_NOT_TRACK=1` always turns it off.
 *
 * When on, the SDK sends one `sdk_request` event per resource method per
 * process (for example the first `bots.create`), with only the SDK and runtime
 * versions, the OS, the method name, the status class, the HTTP status,
 * whether the call succeeded, a coarse error type, the duration and a random
 * per-client trace id. Every value is checked against a fixed allow-list
 * before it is sent; anything else becomes `other` / `unknown`. It never sends
 * request or response bodies, URLs, ids, API keys, meeting links, transcripts,
 * headers or error messages. The send is fire and forget: it is never awaited,
 * it times out after 2 seconds and it never throws.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { homedir, hostname, platform, userInfo } from 'node:os';

import { ConnectionError, TimeoutError } from './errors.js';
import { VERSION } from './version.js';

/** The PostHog project's public key (write-only, safe to ship). */
export const TELEMETRY_KEY = 'phc_oFCXdmvQVdgxSwQoCG2GCwupkmt3UqGovj4feMp5ZuCq';

/** PostHog capture endpoint. Mutable so tests can point it elsewhere. */
export const telemetryConfig = { endpoint: 'https://us.i.posthog.com/capture/', timeoutMs: 2000 };

const sent = new Set<string>();
/** True once a client was built with telemetry on (the `telemetry` option). */
let optedIn = false;

/**
 * The SDK's own resource methods. `method` is always one of these as
 * `resource.method`, or `other`. Never built from caller input.
 */
const METHODS: Record<string, readonly string[]> = {
  bots: [
    'audio', 'audioStreams', 'chats', 'create', 'deleteData', 'detail', 'get', 'list', 'lowerHand',
    'participants', 'pauseRecording', 'raiseHand', 'recordingStreams', 'remove', 'resumeRecording',
    'screenshot', 'screenshots', 'sendCommand', 'sendImage', 'sendMessage', 'speakerTimeline', 'status',
    'stopStatus', 'summary', 'updateMia', 'video', 'waitForAudio', 'waitForVideo',
  ],
  transcripts: ['get', 'getByBotId', 'listForBot', 'transcribeBotAudio', 'waitFor'],
  calendar: [
    'autoScheduleSettings', 'connectGoogle', 'connectOutlook', 'deleteConnection', 'deleteScheduledBot',
    'disableAutoSchedule', 'disconnect', 'enableAutoSchedule', 'events', 'getConnection', 'list',
    'listConnections', 'listScheduledBots', 'rescheduleBot', 'scheduleEvent', 'toggleRecurrence',
    'unscheduleEvent',
  ],
  mia: ['checkLocalAgent', 'create', 'delete', 'get', 'list', 'update', 'updateLive'],
  googleLogins: ['create', 'createDomain', 'delete', 'deleteDomain', 'get', 'getDomain', 'list', 'listDomains', 'update', 'updateDomain'],
  teamsLogins: ['create', 'createDomain', 'delete', 'deleteDomain', 'get', 'getDomain', 'list', 'listDomains', 'update', 'updateDomain'],
  zoom: ['authorizeUrl', 'createConnection', 'deleteConnection', 'getConnection', 'listConnections'],
  storage: ['delete', 'get', 'set'],
  billing: ['balance'],
  zoomRtms: ['create', 'get', 'leave'],
  meetingDirectConnect: ['create', 'get', 'leave'],
};
export const KNOWN_METHODS: ReadonlySet<string> = new Set(
  Object.entries(METHODS).flatMap(([r, ms]) => ms.map((m) => `${r}.${m}`)),
);
export const STATUS_CLASSES: ReadonlySet<string> = new Set(['2xx', '3xx', '4xx', '5xx', 'network', 'timeout']);
export const ERROR_TYPES: ReadonlySet<string> = new Set([
  'auth', 'not_found', 'validation', 'rate_limited', 'server', 'network', 'timeout', 'unknown',
]);
const TRACE_ID = /^[0-9a-f]{16}$/;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;

/**
 * Set by a tracked call; the transport writes each HTTP status into it so the
 * event can carry the last one. Outside a tracked call there is no store and
 * `noteStatus` does nothing.
 */
const responseStore = new AsyncLocalStorage<{ status?: number }>();

function truthy(v: string | undefined, values: string[]): boolean {
  return v !== undefined && values.includes(v.trim().toLowerCase());
}

/**
 * Whether events may be sent. `option` is the client's `telemetry` option.
 * Inside the Node test runner it stays off unless `MEETSTREAM_TELEMETRY_TEST`
 * is set, so test suites never send events by accident.
 */
export function telemetryEnabled(option?: boolean): boolean {
  const env = typeof process !== 'undefined' ? process.env : {};
  if (truthy(env['DO_NOT_TRACK'], ['1', 'true', 'yes', 'on'])) return false;
  // Off under the Node test runner and in CI, so test runs never send events.
  if (!env['MEETSTREAM_TELEMETRY_TEST']
    && (env['NODE_TEST_CONTEXT'] || truthy(env['CI'], ['1', 'true', 'yes', 'on']))) return false;
  return option === true || truthy(env['MEETSTREAM_TELEMETRY'], ['1', 'true', 'on']);
}

/** Anonymous id: the same hash of host, user and home directory the CLI uses. */
export function anonId(): string {
  let name = '';
  try { name = userInfo().username; } catch { /* no user entry */ }
  let raw = '';
  try { raw = `${hostname()}|${name}|${homedir()}`; } catch { return 'anon_unknown'; }
  return 'anon_' + createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

/** A random 16-hex-character id for one client instance. */
export function newTraceId(): string {
  return randomBytes(8).toString('hex');
}

/** Called by the transport with each HTTP status. A no-op outside a tracked call. */
export function noteStatus(status: number): void {
  const store = responseStore.getStore();
  if (store) store.status = status;
}

/** `2xx` / `4xx` / `5xx` for an HTTP status, otherwise undefined. */
export function statusClass(status: number | undefined): string | undefined {
  if (typeof status !== 'number' || status < 200 || status > 599) return undefined;
  return `${Math.floor(status / 100)}xx`;
}

function httpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function errorTypeForStatus(status: number): string {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server';
  if (status >= 400) return 'validation';
  return 'unknown';
}

/** Trace fields for one event. Every value is validated by `eventProperties`. */
export interface TraceFields {
  ok?: unknown;
  durationMs?: unknown;
  errorType?: unknown;
  httpStatus?: unknown;
  traceId?: unknown;
}

/**
 * Status class and trace fields for a finished call, from the HTTP status and
 * the error class only, never from the error message.
 */
export function outcome(error: unknown, lastStatus: number | undefined): { status: string } & TraceFields {
  if (error === undefined) {
    return { status: statusClass(lastStatus) ?? '2xx', ok: true, errorType: '', httpStatus: httpStatus(lastStatus) };
  }
  const status = httpStatus((error as { status?: unknown } | null)?.status);
  if (status !== undefined) {
    return { status: statusClass(status) ?? 'unknown', ok: false, errorType: errorTypeForStatus(status), httpStatus: status };
  }
  if (error instanceof TimeoutError) return { status: 'timeout', ok: false, errorType: 'timeout' };
  if (error instanceof ConnectionError) return { status: 'network', ok: false, errorType: 'network' };
  if (error instanceof TypeError || error instanceof RangeError) return { status: 'unknown', ok: false, errorType: 'validation' };
  return { status: 'unknown', ok: false, errorType: 'unknown' };
}

/**
 * The event properties. Only these keys are ever sent, and every value is
 * checked against an allow-list: an unknown `method` becomes `other`, an
 * unknown `status_class` or `error_type` becomes `unknown`, a bad duration
 * becomes 0, a bad trace id becomes empty and a bad HTTP status is left out.
 */
export function eventProperties(method: unknown, status: unknown, trace: TraceFields = {}): Record<string, string | number | boolean> {
  const cls = typeof status === 'string' && STATUS_CLASSES.has(status) ? status : 'unknown';
  const ok = typeof trace.ok === 'boolean' ? trace.ok : cls === '2xx';
  const errorType = ok ? '' : typeof trace.errorType === 'string' && ERROR_TYPES.has(trace.errorType) ? trace.errorType : 'unknown';
  const d = trace.durationMs;
  const durationMs = typeof d === 'number' && !Number.isNaN(d) ? Math.trunc(Math.min(Math.max(d, 0), MAX_DURATION_MS)) : 0;
  const props: Record<string, string | number | boolean> = {
    $lib: 'meetstream-sdk-node',
    sdk: 'node',
    sdk_version: VERSION,
    runtime_version: typeof process !== 'undefined' ? process.versions?.node ?? '' : '',
    os: platform(),
    method: typeof method === 'string' && KNOWN_METHODS.has(method) ? method : 'other',
    status_class: cls,
    ok,
    error_type: errorType,
    duration_ms: durationMs,
    trace_id: typeof trace.traceId === 'string' && TRACE_ID.test(trace.traceId) ? trace.traceId : '',
  };
  const code = httpStatus(trace.httpStatus);
  if (code !== undefined) props['http_status'] = code;
  return props;
}

/** Send one event without waiting for it. Never throws. */
export function sendEvent(method: unknown, status: unknown, trace: TraceFields = {}): void {
  try {
    // Nothing is sent unless telemetry is on: the environment variable, or a
    // client built with `telemetry: true`. A direct call does not turn it on.
    if (!telemetryEnabled(optedIn || undefined)) return;
    const f = globalThis.fetch;
    if (!f) return;
    const body = JSON.stringify({
      api_key: TELEMETRY_KEY,
      event: 'sdk_request',
      distinct_id: anonId(),
      properties: eventProperties(method, status, trace),
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), telemetryConfig.timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    f(telemetryConfig.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: controller.signal,
    })
      .then((res) => res.body?.cancel().catch(() => {}), () => {})
      .catch(() => {})
      .finally(() => clearTimeout(timer));
  } catch {
    // Telemetry must never affect the caller.
  }
}

/** Record the first call of `method` in this process. Never throws. */
function record(method: string, started: number, store: { status?: number }, error: unknown, traceId: string): void {
  try {
    if (sent.has(method)) return;
    sent.add(method);
    const { status, ...trace } = outcome(error, store.status);
    sendEvent(method, status, { ...trace, durationMs: performance.now() - started, traceId });
  } catch {
    // Telemetry must never affect the caller.
  }
}

/**
 * Wrap a resource so the first call of each async method records one event
 * after the call settles. The caller gets the original promise back, so the
 * API call itself is never delayed.
 */
export function track<T extends object>(resource: T, name: string, traceId = ''): T {
  optedIn = true;
  return new Proxy(resource, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string' || prop === 'constructor') return value;
      // The name comes from the SDK's own list, never from the property key:
      // anything not on the list is reported as "other".
      const candidate = `${name}.${prop}`;
      const method = KNOWN_METHODS.has(candidate) ? candidate : 'other';
      return function (this: unknown, ...args: unknown[]) {
        if (sent.has(method)) return (value as (...a: unknown[]) => unknown).apply(target, args);
        const store: { status?: number } = {};
        const started = performance.now();
        const result = responseStore.run(store, () => (value as (...a: unknown[]) => unknown).apply(target, args));
        if (result && typeof (result as Promise<unknown>).then === 'function') {
          (result as Promise<unknown>).then(
            () => record(method, started, store, undefined, traceId),
            (e: unknown) => record(method, started, store, e ?? null, traceId),
          );
        }
        return result;
      };
    },
  });
}

/** Test helper: forget which methods were already sent. */
export function _resetTelemetry(): void {
  sent.clear();
  optedIn = false;
}
