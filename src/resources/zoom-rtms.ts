import type { HttpClient, RequestOptions } from '../client.js';

/**
 * Zoom RTMS connection: record a Zoom meeting with no bot in it.
 *
 * Zoom streams the meeting to MeetStream through your own Zoom app (Zoom's
 * Realtime Media Streams). A session is a normal bot with
 * `platform: "ZoomRTMS"`, so every `bots.*` and `transcripts.*` read works
 * with its `bot_id`. Sessions are receive-only: commands, chat, images, raise
 * hand and voice agents answer 400 with code `unsupported_on_zoom_rtms`.
 *
 * Docs: https://docs.meetstream.ai
 */
export class ZoomRtms {
  constructor(private readonly http: HttpClient) {}

  /**
   * Start a session from Zoom's `meeting.rtms_started` webhook
   * (`POST /zoom_rtms`). `params` needs `zoom_rtms` (`meeting_uuid`,
   * `rtms_stream_id`, `server_urls` and your `signature`). Your Zoom client
   * secret stays on your server.
   */
  create(params: Record<string, unknown>, opts: RequestOptions = {}): Promise<unknown> {
    return this.http.post('/zoom_rtms', params, opts);
  }

  /** Session status, history and recording links (`GET /zoom_rtms/{bot_id}`). */
  get(botId: string, opts: RequestOptions = {}): Promise<unknown> {
    return this.http.get(`/zoom_rtms/${encodeURIComponent(botId)}`, opts);
  }

  /** Stop recording the session. Post-call processing then runs as usual. */
  leave(botId: string, opts: RequestOptions = {}): Promise<unknown> {
    return this.http.post(`/zoom_rtms/${encodeURIComponent(botId)}/leave`, {}, opts);
  }
}
