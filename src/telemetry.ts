/**
 * Anonymous usage telemetry (PostHog). OFF by default.
 *
 * Turn it on with `MEETSTREAM_TELEMETRY=1` (or `true` / `on`) or
 * `new MeetStream({ telemetry: true })`. `DO_NOT_TRACK=1` always turns it off.
 *
 * When on, the SDK sends one `sdk_request` event per resource method per
 * process (for example the first `bots.create`), with only the SDK and runtime
 * versions, the OS, the method name and the status class. It never sends
 * request or response bodies, URLs, ids, API keys, meeting links, transcripts
 * or headers. The send is fire and forget: it is never awaited, it times out
 * after 2 seconds and it never throws.
 */
import { createHash } from 'node:crypto';
import { homedir, hostname, platform, userInfo } from 'node:os';

import { VERSION } from './version.js';

/** The PostHog project's public key (write-only, safe to ship). */
export const TELEMETRY_KEY = 'phc_oFCXdmvQVdgxSwQoCG2GCwupkmt3UqGovj4feMp5ZuCq';

/** PostHog capture endpoint. Mutable so tests can point it elsewhere. */
export const telemetryConfig = { endpoint: 'https://us.i.posthog.com/capture/', timeoutMs: 2000 };

const sent = new Set<string>();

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
  if (env['NODE_TEST_CONTEXT'] && !env['MEETSTREAM_TELEMETRY_TEST']) return false;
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

/** `2xx` / `4xx` / `5xx` for an HTTP status, otherwise undefined. */
export function statusClass(status: number | undefined): string | undefined {
  if (typeof status !== 'number' || status < 200 || status > 599) return undefined;
  return `${Math.floor(status / 100)}xx`;
}

/** The event properties. Only these keys are ever sent. */
export function eventProperties(method: string, status: string): Record<string, string> {
  return {
    $lib: 'meetstream-sdk-node',
    sdk: 'node',
    sdk_version: VERSION,
    runtime_version: typeof process !== 'undefined' ? process.versions?.node ?? '' : '',
    os: platform(),
    method,
    status_class: status,
  };
}

/** Send one event without waiting for it. Never throws. */
export function sendEvent(method: string, status: string): void {
  try {
    const f = globalThis.fetch;
    if (!f) return;
    const body = JSON.stringify({
      api_key: TELEMETRY_KEY,
      event: 'sdk_request',
      distinct_id: anonId(),
      properties: eventProperties(method, status),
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

/** Record the first call of `method` in this process. */
function record(method: string, status: number | undefined): void {
  const cls = statusClass(status);
  if (!cls || sent.has(method)) return;
  sent.add(method);
  sendEvent(method, cls);
}

/**
 * Wrap a resource so the first call of each async method records one event
 * after the call settles. The caller gets the original promise back, so the
 * API call itself is never delayed.
 */
export function track<T extends object>(resource: T, name: string): T {
  return new Proxy(resource, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string' || prop === 'constructor') return value;
      const method = `${name}.${prop}`;
      return function (this: unknown, ...args: unknown[]) {
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!sent.has(method) && result && typeof (result as Promise<unknown>).then === 'function') {
          (result as Promise<unknown>).then(
            () => record(method, 200),
            (e: unknown) => record(method, (e as { status?: number } | null)?.status),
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
}
