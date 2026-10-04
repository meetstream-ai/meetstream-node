import { createHmac } from 'node:crypto';
import type { HttpClient, RequestOptions } from '../client.js';
import type {
  CreateMeetingDirectConnectParams,
  CreateZoomAppParams,
  MeetingDirectConnectSession,
  ZoomApp,
  ZoomAppList,
  ZoomAppRtmsSettings,
} from '../types.js';

/**
 * Sign a Zoom RTMS stream for `meetingDirectConnect.create`.
 *
 * Returns the lowercase hex HMAC-SHA256 of `"{clientId},{meetingUuid},{rtmsStreamId}"`
 * keyed by your Zoom app's client secret. `meeting_uuid` and `rtms_stream_id`
 * come from the `meeting.rtms_started` webhook payload. Compute it on your
 * server; the client secret never goes to MeetStream.
 */
export function rtmsSignature(
  clientId: string,
  clientSecret: string,
  meetingUuid: string,
  rtmsStreamId: string,
): string {
  return createHmac('sha256', clientSecret)
    .update(`${clientId},${meetingUuid},${rtmsStreamId}`, 'utf8')
    .digest('hex');
}

/**
 * Zoom apps registered with MeetStream for Zoom RTMS (botless recording).
 *
 * In Zoom Marketplace, create a General app with the RTMS scopes, turn on
 * Event Subscription with the **RTMS started** and **RTMS stopped** events, and
 * copy the Client ID, Client Secret and Secret Token. Register them with
 * `create`, then paste the returned `webhook_url` into the Zoom app's Event
 * Subscription endpoint URL. Zoom validates it, and from then on MeetStream
 * receives `meeting.rtms_started` and starts a session (with the app's `rtms`
 * defaults) for every meeting the app is set to auto-start on.
 */
export class ZoomApps {
  constructor(private readonly http: HttpClient) {}

  /** Returns `{ apps, count }`. */
  list(opts: RequestOptions = {}): Promise<ZoomAppList> {
    return this.http.get<ZoomAppList>('/zoom/oauth/apps', opts);
  }

  /**
   * Register a Zoom app. The response `webhook_url` is the endpoint to paste
   * into the Zoom app's Event Subscription. Secrets are write-only.
   */
  create(params: CreateZoomAppParams, opts: RequestOptions = {}): Promise<ZoomApp> {
    return this.http.post<ZoomApp>('/zoom/oauth/apps', params, opts);
  }

  get(appId: string, opts: RequestOptions = {}): Promise<ZoomApp> {
    return this.http.get<ZoomApp>(`/zoom/oauth/apps/${encodeURIComponent(appId)}`, opts);
  }

  /**
   * Replace the app's RTMS defaults. `{ enabled: false }` pauses RTMS.
   * Credentials are not editable: delete and re-register to rotate them.
   */
  update(appId: string, rtms: ZoomAppRtmsSettings, opts: RequestOptions = {}): Promise<ZoomApp> {
    return this.http.patch<ZoomApp>(`/zoom/oauth/apps/${encodeURIComponent(appId)}`, { rtms }, opts);
  }

  /** Resolves on 204. Rejects with `ConflictError` (409) while the app is in use. */
  delete(appId: string, opts: RequestOptions = {}): Promise<void> {
    return this.http.delete<void>(`/zoom/oauth/apps/${encodeURIComponent(appId)}`, opts);
  }
}

/**
 * Self-forwarded Zoom RTMS sessions.
 *
 * Your server receives Zoom's `meeting.rtms_started` webhook, signs the stream
 * with {@link rtmsSignature}, and calls `create`. The session is a bot with
 * `platform: 'ZoomRTMS'`: read it with `meetstream.bots` and receive the usual
 * `callback_url` webhooks. It is receive-only, so write calls such as
 * `bots.sendMessage` return 400 (`code: 'unsupported_on_zoom_rtms'`).
 */
export class MeetingDirectConnect {
  constructor(private readonly http: HttpClient) {}

  /**
   * Start recording a Zoom RTMS stream. Rejects with `ConflictError` (409)
   * while a session for the same `rtms_stream_id` is still active; the error
   * body's `id` is the existing session.
   */
  create(params: CreateMeetingDirectConnectParams, opts: RequestOptions = {}): Promise<MeetingDirectConnectSession> {
    return this.http.post<MeetingDirectConnectSession>('/meeting_direct_connect', params, opts);
  }

  /** Session view: status, status_changes, recordings, transcripts, links. */
  get(sessionId: string, opts: RequestOptions = {}): Promise<MeetingDirectConnectSession> {
    return this.http.get<MeetingDirectConnectSession>(`/meeting_direct_connect/${encodeURIComponent(sessionId)}`, opts);
  }

  /** Stop a live session. Same as `bots.remove`; a finished session stays done. */
  leave(sessionId: string, opts: RequestOptions = {}): Promise<unknown> {
    return this.http.post(`/meeting_direct_connect/${encodeURIComponent(sessionId)}/leave`, undefined, opts);
  }
}
