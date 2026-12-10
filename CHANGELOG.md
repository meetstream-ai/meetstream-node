# Changelog

All notable changes to `@meetstream/sdk`.

## 1.6.2 (2026-12-11)

### Fixed

- `sendEvent()` in the telemetry module sent an event whenever it was called, even with telemetry off. It now sends nothing unless telemetry is on (`MEETSTREAM_TELEMETRY=1` or a client built with `telemetry: true`). The same gap in the Python SDK let a tool put 34 junk `sdk_request` events in our analytics. No API call was ever affected.
- Telemetry stays off when `CI` is set, as it already did under the Node test runner, even when turned on. Set `MEETSTREAM_TELEMETRY_TEST=1` to test the sender itself.

### Changed

- Opt-in telemetry (still off by default): every `sdk_request` property is checked against a fixed allow-list before sending. `method` is always an SDK method name or `other`, never a property key or caller input; `status_class` is one of `2xx`, `3xx`, `4xx`, `5xx`, `network`, `timeout` or `unknown`. Events now also carry `ok`, `error_type`, `http_status`, `duration_ms` and a per-client random `trace_id`, and network and timeout failures are recorded. Nothing else is sent (MS-2675).

## 1.6.1 (2026-12-11)

### Changed

- README and changelog wording only. No code change.

## 1.6.0 (2026-12-08)

### Added

- `zoomRtms.create`, `get` and `leave`: the Zoom RTMS connection, on `POST /api/v1/zoom_rtms`, `GET /api/v1/zoom_rtms/{bot_id}` and `POST /api/v1/zoom_rtms/{bot_id}/leave`. The request body is unchanged (`zoom_rtms` block plus session options). Same surface as `meetstream-sdk` 1.6.0 (`zoom_rtms`).
- `ZoomRtmsStream`, `ZoomRtmsStartParams` and `ZoomRtmsSession` types.

### Deprecated

- `meetingDirectConnect`. It is now an alias of `zoomRtms`: it calls the new `/api/v1/zoom_rtms` routes instead of the deprecated `/api/v1/meeting_direct_connect` routes, and emits one `DeprecationWarning` per process (code `MEETSTREAM_MEETING_DIRECT_CONNECT`; `console.warn` where `process.emitWarning` is not available). It carries a JSDoc `@deprecated` tag. Same methods, arguments and return values, so existing code keeps working. Rename to `zoomRtms`; the alias will be removed in a future major version.

## 1.5.1 (2026-12-03)

### Added

- Anonymous usage telemetry (PostHog), **off by default**. Turn it on with `MEETSTREAM_TELEMETRY=1` (or `true` / `on`) or `new MeetStream({ telemetry: true })`; `DO_NOT_TRACK=1` always turns it off. When on, the first call of each resource method in a process sends one `sdk_request` event with only `sdk`, `sdk_version`, `runtime_version`, `os`, `method`, `status_class` and `$lib`, and an anonymous `distinct_id`. No bodies, URLs, ids, keys, meeting links, transcripts or headers. Sent with the global `fetch`, never awaited, 2 second timeout, never throws. No new dependency. When off, resources are not wrapped and nothing changes.
- `USER_AGENT` and `VERSION` exports.

### Changed

- The `User-Agent` header is now `@meetstream/sdk/<version> node/<node version> (<platform>)` instead of `@meetstream/sdk`. A caller's `User-Agent` (in `defaultHeaders` or per call, any letter case) still replaces it.
- The version is read from `package.json`: `npm run build` writes `src/version.ts` with `scripts/gen-version.mjs`.

## 1.5.0 (2026-11-27)

### Added

- `verifyWebhookSignature` and `parseWebhook` take an optional fourth argument `{ timestamp, toleranceSeconds, now }`. With `toleranceSeconds` set, the delivery is rejected when the signed body's `timestamp` field (ISO 8601 UTC) is missing, cannot be parsed, or is outside the window, or when the `X-MeetStream-Timestamp` header is passed and does not match it. The window uses the body because the HMAC covers the body, not the header. Off by default; existing calls are unchanged.
- Live transcription types: `sarvam_streaming` (streaming) and `aws_transcribe` (post-call) provider keys, `TranscriptionMode` (`raw` | `sentence` | `word_level`) as `transcription_mode` on the `*_streaming` provider configs (`StreamingTranscriptionConfig`), `LiveTranscriptPayload` and `LiveCaptionPayload` (`meeting_captions`).
- `isFinalSegment(payload)`: true for `sentence` and `word_level` POSTs and for `raw` POSTs with `is_final: true` or `end_of_turn: true`; false for interim results.
- MIA custom functions: `CustomFunction` and `CustomFunctionCall` types, `BOT_ID_HEADER` (`X-Bot-ID`) and `AGENT_ID_HEADER` (`X-Agent-ID`), and `parseCustomFunctionCall(body, headers, { payloadArgsOnly })`, which returns `{ name, botId, agentId, args }`. The caller states the body shape (envelope by default); it is never guessed from the content. `botId` comes from `X-Bot-ID` first, and from `bot.bot_id` only in envelope mode. Every field, `X-Bot-ID` included, is unauthenticated unless the endpoint checks its own secret. `MiaAgentConfig.custom_functions` stays `unknown[]`.
- `handEvent(event)` and `PARTICIPANT_HAND_EVENTS`, matching the Python SDK's `hand_event`.
- `sendCommand({ command: 'sendmsg' })` accepts `msg` next to `message`.

### Changed

- README: only workspace webhook endpoints are signed. Per-bot `callback_url` deliveries and live transcript POSTs are never signed; the README shows the token-in-URL pattern (`MEETSTREAM_WEBHOOK_SECRET`) for them, the optional timestamp window, live `transcription_mode` with `isFinalSegment`, and custom function calls.

## 1.4.4 (2026-11-23)

### Changed

- `bots.summary()` now emits a one-time `DeprecationWarning` (`process.emitWarning`, code `MEETSTREAM_BOTS_SUMMARY`; `console.warn` outside Node) in addition to the `@deprecated` JSDoc. The API has no summary endpoint (it is not in https://docs.meetstream.ai/openapi.json) and the call returns 404. Fetch the transcript (`transcripts.getByBotId()`, `transcripts.get()` with the `transcript_id` from `bots.detail()`, or `GET /bots/{bot_id}/get_transcript`) and summarize it with your own LLM. The method and its HTTP call are unchanged.
- Type and docstring comments for `model.provider: "local_agent"` no longer name the Agent Kit. The local agent (your own coding agent as MIA's brain) runs through the `meetstream` CLI (`meetstream setup` and `meetstream agent serve`) over the MeetStream relay: coming soon. `local_agent.url` is documented as the tunnel address used by the legacy tunnel transport. No type or behaviour change.

## 1.4.3 (2026-11-23)

### Changed

- README and AGENTS.md point to the new `meetstream` CLI (one binary from github.com/meetstream-ai/cli; install with `npm install -g @meetstream/cli`, `pipx install meetstream-cli` or `brew install meetstream-ai/tap/meetstream`). Track 3d (coming soon) now names `meetstream setup` and `meetstream agent serve` over the MeetStream relay instead of the Agent Kit. No code change.

## 1.4.2 (2026-11-22)

### Changed

- README and AGENTS.md use the build tracks: 1. recording bot (1a post-call, 1b live), 2. bridge server (your own stack, local, with free local speech-to-text, LLM and text-to-speech options and a tunnel note), 3. Agents API infra (3a MeetStream's own default keys, 3b bring your own agent infra with LiveKit: coming soon, 3c bring your own keys, 3d local agent: coming soon). The local agent (`model.provider: "local_agent"`, Agent Kit) is no longer shown as available, and the README has no setup steps for it. No code change.

## 1.4.1 (2026-11-21)

### Fixed

- Transcript shape. `get_transcript` segments name the speaker in `participant.name` and hold the text in `words[].text`; the docs said `speaker` / `transcript`. `TranscriptSegment` now types these fields. New `TranscriptWord`, `TranscriptParticipant` and `TranscriptTimestamp` types; `transcripts.get()` / `getByBotId()` are typed as a segment list. New `segmentSpeaker()`, `segmentText()` and `segmentStart()` helpers read this shape and the flat `speaker` / `transcript` shape. Tests cover both.
- Zoom wording in docstrings and type comments: Zoom bots join through your Zoom app (Meeting SDK) with an OBF token (`obf_url`) or a ZAK token (`zak_url`). The text no longer says Zoom needs no setup. `zoom.use_own_app` is unchanged.
- README and AGENTS.md state: "Inbuilt keys work in pipeline mode only: Deepgram (speech-to-text) and OpenAI (LLM and voice). Realtime mode runs on OpenAI and needs your own OpenAI key. Any other provider: bring your own key." `key_source: "meetstream"` works in pipeline mode only.

## 1.4.0 (2026-11-21)

Matches MeetStream API v1.10.0.

### Added

- Agents API: `mia.get(agentConfigId)`, `mia.checkLocalAgent(agentConfigId)` (`GET /mia?check=local_agent`), and `mia.updateLive(botId, params)` (same call as `bots.updateMia`, with `wait_for_ack`). `mia.create` returns a typed `CreateMiaResponse`.
- `KeySource` (`"meetstream"` | `"user"`) as `key_source` on `transcriber`, `model` and `voice`, for MeetStream's inbuilt keys or your own keys.
- `isInbuiltKeysUnavailable(err)` detects the `400` the API returns while inbuilt keys are not on for an account.
- `model.provider: "local_agent"` (needs the local agent feature on for the account) with a typed `model.local_agent` block (`url`, `label`, `access`, `require_code`, `owner_only`, `owner_names`, `owner_ids`, `timeout_s`) and `LocalAgentCheck`.
- Agent options: `agent.tools` (`current_time`, `weather_now`, `screen`), `agent.desktop`, `agent.chat_input`, `agent.quiet_actions`, `agent.speak_only_when_asked`, `agent.custom_functions`. `transcriber.language` is documented (unset, `multi` or `auto` = automatic detection). New `MiaVoiceConfig` type.
- `TranscriptFailedError`: a `422` from `get_transcript` carries `status`, `transcriptStatus`, `transcriptId` and `reason`. It is not retried, and `transcripts.waitFor` stops at once.
- `billing.balance()` for `GET /billing/balance` (`customer_type`, `balance_usd`, `currency`). Available when the endpoint is on for the account; a `404` raises `BalanceUnavailableError` (with `billingUrl`), not retried.
- `meetingDirectConnect.create`, `get` and `leave` (Zoom RTMS connection; renamed to `zoomRtms` in 1.6.0), as in the Python SDK.

### Changed

- README opens with the two ways to integrate (Bot API, Agents API), a fastest path for each, the voice agent setups with prices, and a "Latest docs" section.

## 1.3.0 (2026-11-17)

- `bots.raiseHand`, `bots.lowerHand` and `bots.sendCommand` (typed per command), `bots.updateMia` with `wait_for_ack`.
- MIA with Claude: `model.provider: "anthropic"` in pipeline mode, `reasoning_effort` and `tool_choice` typed.
- New create fields typed: `zoom.use_own_app`, `bot_camera_stream`, `storage_id`, `initial_audio`, the `smallest` and `smallest_streaming` providers, `grid_view_default` and `speaker_view_default` layouts, `realtime_endpoints` with participant hand events, `recording_permission_denied_timeout` up to 600 seconds.
- `speakerTimeline()` returns a union; `isSpeakerTimelineDownload()` detects the download-link shape.
- Endpoints added: `bots.get`, `bots.stopStatus`, `bots.screenshot`, `transcripts.getByBotId`, `googleLogins.get`, `calendar.listConnections`, `calendar.getConnection`, `calendar.deleteConnection`.
- Route fixes: `bots.screenshots()` calls `/screenshots` (with paging), `calendar.list()` calls `/calendar/calendars`, `calendar.disconnect()` is a `DELETE`.
- Errors carry `retryAfter` and `code`; `RateLimitError` carries `limit` and `window`. An in-progress `409` on create is retried with the same key.
- Deprecated: `bots.summary()` and `calendar.toggleRecurrence()`. The API has no route for either.

## 1.2.1 and earlier

See the git history.
