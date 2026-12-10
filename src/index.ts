import { HttpClient, type ClientOptions, type RequestOptions, DEFAULT_BASE_URL, USER_AGENT } from './client.js';
import { newTraceId, telemetryEnabled, track } from './telemetry.js';
import { VERSION } from './version.js';
import { Bots, isSpeakerTimelineDownload } from './resources/bots.js';
import { Transcripts } from './resources/transcripts.js';
import { Calendar } from './resources/calendar.js';
import { Mia } from './resources/mia.js';
import { GoogleLogins, TeamsLogins, Zoom, Storage } from './resources/integrations.js';
import { Billing } from './resources/billing.js';
import { ZoomRtms } from './resources/zoom-rtms.js';
import { MeetingDirectConnect } from './resources/meeting-direct-connect.js';

/**
 * The MeetStream client.
 *
 * ```ts
 * import { MeetStream } from '@meetstream/sdk';
 *
 * const meetstream = new MeetStream(); // reads MEETSTREAM_API_KEY
 *
 * const bot = await meetstream.bots.create({
 *   meeting_link: 'https://meet.google.com/qhv-rnzw-ktp',
 *   bot_name: 'Notetaker',
 *   recording_config: {
 *     transcript: { provider: { deepgram: { model: 'nova-3', language: 'en' } } },
 *   },
 * });
 *
 * const segments = await meetstream.transcripts.waitFor(bot.transcript_id!);
 * for (const s of segments as TranscriptSegment[]) console.log(segmentSpeaker(s), segmentText(s));
 * ```
 */
export class MeetStream {
  /** Low-level transport, if you need an endpoint the SDK does not wrap yet. */
  readonly http: HttpClient;

  readonly bots: Bots;
  readonly transcripts: Transcripts;
  readonly calendar: Calendar;
  readonly mia: Mia;
  readonly googleLogins: GoogleLogins;
  readonly teamsLogins: TeamsLogins;
  readonly zoom: Zoom;
  readonly storage: Storage;
  readonly billing: Billing;
  /** Zoom RTMS connection: record a Zoom meeting with no bot in it (`/zoom_rtms`). */
  readonly zoomRtms: ZoomRtms;
  /**
   * @deprecated Renamed to `zoomRtms` in 1.6.0. Same methods, calls the same
   * `/zoom_rtms` routes, and warns once per process.
   */
  readonly meetingDirectConnect: MeetingDirectConnect;

  constructor(options: ClientOptions = {}) {
    this.http = new HttpClient(options);
    // Telemetry is off unless turned on; when off, resources are not wrapped.
    const traceId = telemetryEnabled(options.telemetry) ? newTraceId() : '';
    const t = traceId
      ? <R extends object>(r: R, name: string): R => track(r, name, traceId)
      : <R extends object>(r: R): R => r;
    this.bots = t(new Bots(this.http), 'bots');
    this.transcripts = t(new Transcripts(this.http), 'transcripts');
    this.calendar = t(new Calendar(this.http), 'calendar');
    this.mia = t(new Mia(this.http), 'mia');
    this.googleLogins = t(new GoogleLogins(this.http), 'googleLogins');
    this.teamsLogins = t(new TeamsLogins(this.http), 'teamsLogins');
    this.zoom = t(new Zoom(this.http), 'zoom');
    this.storage = t(new Storage(this.http), 'storage');
    this.billing = t(new Billing(this.http), 'billing');
    this.zoomRtms = t(new ZoomRtms(this.http), 'zoomRtms');
    this.meetingDirectConnect = t(new MeetingDirectConnect(this.http), 'meetingDirectConnect');
  }
}

export default MeetStream;

export { HttpClient, DEFAULT_BASE_URL, USER_AGENT, VERSION };
export type { ClientOptions, RequestOptions };

export {
  MeetStreamError,
  ConnectionError,
  TimeoutError,
  BadRequestError,
  AuthenticationError,
  PermissionError,
  NotFoundError,
  ConflictError,
  RateLimitError,
  ServerError,
  NotReadyError,
  TranscriptFailedError,
  BalanceUnavailableError,
  isInbuiltKeysUnavailable,
} from './errors.js';

export {
  verifyWebhookSignature,
  parseWebhook,
  isTerminal,
  stopReason,
  describeStop,
  PARTICIPANT_HAND_EVENTS,
  handEvent,
  isFinalSegment,
  BOT_ID_HEADER,
  AGENT_ID_HEADER,
  parseCustomFunctionCall,
} from './webhooks.js';
export type { VerifyWebhookOptions, HeaderSource, ParsedCustomFunctionCall } from './webhooks.js';
export { isSpeakerTimelineDownload };
export { segmentSpeaker, segmentText, segmentStart } from './transcript.js';
export type { CalendarProvider } from './resources/calendar.js';
export type { ErrorOptions } from './errors.js';

export type {
  VideoLayout,
  Bot,
  BotStatus,
  BotErrorReason,
  FailureReason,
  StopStatus,
  CreateBotParams,
  ZoomJoinOptions,
  RealtimeEndpoint,
  RealtimeEvent,
  SmallestTranscriptionConfig,
  SmallestStreamingTranscriptionConfig,
  SpeakerTimeline,
  SpeakerTimelineInline,
  SpeakerTimelineDownload,
  Screenshot,
  ScreenshotsPage,
  ListScreenshotsParams,
  BotCommand,
  SendCommandParams,
  SendCommandResponse,
  CommandResponse,
  HandCommandResponse,
  ScreenshotCommandResponse,
  ChatCommandResponse,
  RecordingCommandResponse,
  UpdateLiveMiaParams,
  UpdateLiveMiaResponse,
  MiaLlmProvider,
  CreateMiaParams,
  CreateMiaResponse,
  UpdateMiaConfigParams,
  AgentConfig,
  KeySource,
  LocalAgentAccess,
  MiaLocalAgentConfig,
  MiaVoiceConfig,
  MiaBuiltInTool,
  LocalAgentCheck,
  BillingBalance,
  FailedTranscriptBody,
  GoogleMeetSignInOptions,
  TeamsSignInOptions,
  RecordingConfig,
  AutomaticLeaveConfig,
  TranscriptSegment,
  TranscriptWord,
  TranscriptParticipant,
  TranscriptTimestamp,
  TranscriptProviderConfig,
  TranscriptionProvider,
  PostCallTranscriptionProvider,
  StreamingTranscriptionProvider,
  StreamingTranscriptionConfig,
  TranscriptionMode,
  LiveTranscriptPayload,
  LiveCaptionPayload,
  CustomFunction,
  CustomFunctionCall,
  ZoomRtmsStream,
  ZoomRtmsStartParams,
  ZoomRtmsSession,
  MiaModelConfig,
  MiaAgentConfig,
  MiaTranscriberConfig,
  WebhookEvent,
  WebhookPayload,
  ParticipantEventPayload,
  StopReason,
} from './types.js';
