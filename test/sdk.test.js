// Tests run against the built ESM output. No API key and no network required:
// every request is served by an injected fetch stub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import {
  MeetStream,
  NotReadyError,
  AuthenticationError,
  PermissionError,
  ConflictError,
  RateLimitError,
  BadRequestError,
  NotFoundError,
  ServerError,
  MeetStreamError,
  verifyWebhookSignature,
  parseWebhook,
  isTerminal,
  stopReason,
  describeStop,
  isSpeakerTimelineDownload,
  TranscriptFailedError,
  BalanceUnavailableError,
  isInbuiltKeysUnavailable,
  segmentSpeaker,
  segmentText,
  segmentStart,
  PARTICIPANT_HAND_EVENTS,
  handEvent,
  isFinalSegment,
  BOT_ID_HEADER,
  AGENT_ID_HEADER,
  parseCustomFunctionCall,
} from '../dist/esm/index.js';

/** Build a fetch stub that records calls and replays queued responses. */
function stubFetch(responses) {
  const calls = [];
  const queue = Array.isArray(responses) ? [...responses] : [responses];
  const fetchImpl = async (url, init) => {
    calls.push({ url: url.toString(), init });
    const next = queue.length > 1 ? queue.shift() : queue[0];
    const { status = 200, body = {}, headers = {} } = next;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  };
  return { fetchImpl, calls };
}

function client(responses, opts = {}) {
  const { fetchImpl, calls } = stubFetch(responses);
  return { ms: new MeetStream({ apiKey: 'ms_test', fetch: fetchImpl, maxRetries: 0, ...opts }), calls };
}

test('requires an API key', () => {
  const saved = process.env.MEETSTREAM_API_KEY;
  delete process.env.MEETSTREAM_API_KEY;
  try {
    assert.throws(() => new MeetStream(), MeetStreamError);
  } finally {
    if (saved !== undefined) process.env.MEETSTREAM_API_KEY = saved;
  }
});

test('REST auth uses the Token scheme, not Bearer', async () => {
  const { ms, calls } = client({ body: { bot_id: 'b1' } });
  await ms.bots.create({ meeting_link: 'https://meet.google.com/a-b-c' });
  assert.equal(calls[0].init.headers.Authorization, 'Token ms_test');
});

test('createBot posts meeting_link to the right path', async () => {
  const { ms, calls } = client({ status: 201, body: { bot_id: 'b1', transcript_id: 't1' } });
  const bot = await ms.bots.create({ meeting_link: 'https://zoom.us/j/1', bot_name: 'Notetaker' });
  assert.equal(bot.bot_id, 'b1');
  assert.match(calls[0].url, /\/api\/v1\/bots\/create_bot$/);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(JSON.parse(calls[0].init.body).meeting_link, 'https://zoom.us/j/1');
});

test('507 is an idempotent replay and resolves as success', async () => {
  const { ms } = client({ status: 507, body: { bot_id: 'original' } });
  const bot = await ms.bots.create(
    { meeting_link: 'https://zoom.us/j/1' },
    { idempotencyKey: 'fixed-uuid' },
  );
  assert.equal(bot.bot_id, 'original');
});

test('idempotency key is sent as a header', async () => {
  const { ms, calls } = client({ body: {} });
  await ms.bots.create({ meeting_link: 'x' }, { idempotencyKey: 'abc-123' });
  assert.equal(calls[0].init.headers['Idempotency-Key'], 'abc-123');
});

test('202 raises NotReadyError rather than looking like success', async () => {
  const { ms } = client({ status: 202, body: { message: 'processing' } });
  await assert.rejects(() => ms.transcripts.get('t1'), NotReadyError);
});

test('status codes map onto distinct error types', async () => {
  const cases = [
    [400, BadRequestError], [401, AuthenticationError], [403, PermissionError],
    [404, NotFoundError], [409, ConflictError], [429, RateLimitError], [503, ServerError],
  ];
  for (const [status, Type] of cases) {
    const { ms } = client({ status, body: { message: `fail ${status}` } });
    await assert.rejects(() => ms.bots.status('b1'), (e) => {
      assert.ok(e instanceof Type, `${status} should be ${Type.name}, got ${e.constructor.name}`);
      assert.equal(e.status, status);
      assert.equal(e.message, `fail ${status}`);
      return true;
    });
  }
});

test('removeBot is a GET, deleteData is a DELETE', async () => {
  const { ms, calls } = client({ body: {} });
  await ms.bots.remove('b1');
  await ms.bots.deleteData('b1');
  assert.equal(calls[0].init.method, 'GET');
  assert.match(calls[0].url, /\/bots\/b1\/remove_bot$/);
  assert.equal(calls[1].init.method, 'DELETE');
  assert.match(calls[1].url, /\/bots\/b1\/delete$/);
});

test('transcript is fetched by transcript_id on the transcript route', async () => {
  const { ms, calls } = client({ body: { transcript: [{ speaker: 'Sid', transcript: 'hello' }] } });
  const out = await ms.transcripts.get('t-42');
  assert.equal(out.transcript[0].transcript, 'hello');
  assert.match(calls[0].url, /\/transcript\/t-42\/get_transcript\?raw=false$/);
});

test('waitFor gives up rather than polling a streaming-only bot forever', async () => {
  const { ms } = client({ status: 202, body: {} });
  await assert.rejects(
    () => ms.transcripts.waitFor('t1', { timeoutMs: 60, intervalMs: 10 }),
    (e) => {
      assert.ok(e instanceof NotReadyError);
      assert.match(e.message, /streaming-only/);
      return true;
    },
  );
});

test('retries transient failures then succeeds', async () => {
  const { fetchImpl, calls } = stubFetch([
    { status: 503, body: { message: 'unavailable' } },
    { status: 200, body: { ok: true } },
  ]);
  const ms = new MeetStream({ apiKey: 'ms_test', fetch: fetchImpl, maxRetries: 3 });
  const out = await ms.bots.status('b1');
  assert.equal(out.ok, true);
  assert.equal(calls.length, 2);
});

test('does not retry a 400', async () => {
  const { fetchImpl, calls } = stubFetch({ status: 400, body: { message: 'meeting_link is required.' } });
  const ms = new MeetStream({ apiKey: 'ms_test', fetch: fetchImpl, maxRetries: 3 });
  await assert.rejects(() => ms.bots.create({}), BadRequestError);
  assert.equal(calls.length, 1);
});

test('mia create returns agent_config_id and update sends PUT', async () => {
  const { ms, calls } = client({ body: { agent_config_id: 'agent-1' } });
  const cfg = await ms.mia.create({ agent_name: 'Assistant', mode: 'pipeline' });
  assert.equal(cfg.agent_config_id, 'agent-1');
  await ms.mia.update({ agent_config_id: 'agent-1', agent_name: 'Renamed' });
  assert.equal(calls[1].init.method, 'PUT');
});

test('mia delete passes agent_config_id as a query param', async () => {
  const { ms, calls } = client({ body: {} });
  await ms.mia.delete('agent-1');
  assert.equal(calls[0].init.method, 'DELETE');
  assert.match(calls[0].url, /\/mia\?agent_config_id=agent-1$/);
});

test('rescheduleBot uses scheduled_join_time', async () => {
  const { ms, calls } = client({ body: {} });
  await ms.calendar.rescheduleBot('b1', { scheduled_join_time: '2026-09-01T10:00:00Z' });
  assert.equal(calls[0].init.method, 'PATCH');
  assert.equal(JSON.parse(calls[0].init.body).scheduled_join_time, '2026-09-01T10:00:00Z');
});

test('storage.set targets admin/configs with config_type=storage', async () => {
  const { ms, calls } = client({ body: {} });
  await ms.storage.set({ provider: 'aws', bucket_name: 'b' });
  assert.equal(calls[0].init.method, 'PUT');
  assert.match(calls[0].url, /\/admin\/configs\?config_type=storage$/);
});

test('baseUrl override is honoured', async () => {
  const { fetchImpl, calls } = stubFetch({ body: {} });
  const ms = new MeetStream({ apiKey: 'k', fetch: fetchImpl, baseUrl: 'https://staging.example.com/api/v1' });
  await ms.bots.list();
  assert.match(calls[0].url, /^https:\/\/staging\.example\.com\/api\/v1\/bots$/);
});

/* ---------------------------------------------------- signed-in logins */

const req = (call) => {
  const u = new URL(call.url);
  return {
    method: call.init.method,
    path: u.pathname.replace(/^\/api\/v1/, ''),
    query: Object.fromEntries(u.searchParams),
    body: call.init.body ? JSON.parse(call.init.body) : undefined,
  };
};

test('teamsLogins domain methods hit /teams-login-domains', async () => {
  const { ms, calls } = client({ body: {} });
  await ms.teamsLogins.createDomain({ domain: 'bots.acme.com', name: 'Acme', login_mode: 'always' });
  await ms.teamsLogins.listDomains();
  await ms.teamsLogins.getDomain('bots.acme.com');
  await ms.teamsLogins.updateDomain('bots.acme.com', { name: 'Renamed' });
  await ms.teamsLogins.deleteDomain('bots.acme.com');
  assert.deepEqual(calls.map(req), [
    { method: 'POST', path: '/teams-login-domains', query: {}, body: { domain: 'bots.acme.com', name: 'Acme', login_mode: 'always' } },
    { method: 'GET', path: '/teams-login-domains', query: {}, body: undefined },
    { method: 'GET', path: '/teams-login-domains/bots.acme.com', query: {}, body: undefined },
    { method: 'PATCH', path: '/teams-login-domains/bots.acme.com', query: {}, body: { name: 'Renamed' } },
    { method: 'DELETE', path: '/teams-login-domains/bots.acme.com', query: {}, body: undefined },
  ]);
});

test('teamsLogins login methods hit /teams-logins', async () => {
  const { ms, calls } = client({ body: {} });
  await ms.teamsLogins.create({ domain: 'bots.acme.com', email: 'bot1@bots.acme.com', password: 'placeholder' });
  await ms.teamsLogins.list('bots.acme.com');
  await ms.teamsLogins.get('login-1');
  await ms.teamsLogins.update('login-1', { is_active: false });
  await ms.teamsLogins.delete('login-1');
  assert.deepEqual(calls.map(req), [
    { method: 'POST', path: '/teams-logins', query: {}, body: { domain: 'bots.acme.com', email: 'bot1@bots.acme.com', password: 'placeholder' } },
    { method: 'GET', path: '/teams-logins', query: { domain: 'bots.acme.com' }, body: undefined },
    { method: 'GET', path: '/teams-logins/login-1', query: {}, body: undefined },
    { method: 'PATCH', path: '/teams-logins/login-1', query: {}, body: { is_active: false } },
    { method: 'DELETE', path: '/teams-logins/login-1', query: {}, body: undefined },
  ]);
});

test('googleLogins.list accepts an optional domain filter', async () => {
  const { ms, calls } = client({ body: {} });
  await ms.googleLogins.list();
  await ms.googleLogins.list('acme.com');
  await ms.googleLogins.list({ timeout: 5000 });
  assert.deepEqual(calls.map(req).map(({ method, path, query }) => ({ method, path, query })), [
    { method: 'GET', path: '/google-logins', query: {} },
    { method: 'GET', path: '/google-logins', query: { domain: 'acme.com' } },
    { method: 'GET', path: '/google-logins', query: {} },
  ]);
});

test('bots.create passes a teams sign-in block through unchanged', async () => {
  const { ms, calls } = client({ status: 201, body: { bot_id: 'b1' } });
  const teams = { login_required: true, teams_login_domain: 'bots.acme.com', sign_in_email: 'bot1@bots.acme.com', strict_email: false };
  await ms.bots.create({ meeting_link: 'https://teams.microsoft.com/l/meetup-join/x', teams });
  assert.deepEqual(JSON.parse(calls[0].init.body).teams, teams);
});

/* ------------------------------------------------------------- webhooks */

const SECRET = 'whsec_test';
const BODY = JSON.stringify({ event: 'bot.stopped', bot_event: 'bot.notallowed', bot_id: 'b1', bot_status: 'NotAllowed', status_code: 500, timestamp: '2026-06-16T06:28:14.445Z' });
const SIG = createHmac('sha256', SECRET).update(BODY, 'utf8').digest('hex');

test('valid webhook signature verifies, in both bare and prefixed form', () => {
  assert.equal(verifyWebhookSignature(BODY, SIG, SECRET), true);
  assert.equal(verifyWebhookSignature(BODY, `sha256=${SIG}`, SECRET), true);
  assert.equal(verifyWebhookSignature(Buffer.from(BODY), SIG, SECRET), true);
});

test('tampered body or wrong secret fails verification', () => {
  assert.equal(verifyWebhookSignature(BODY + ' ', SIG, SECRET), false);
  assert.equal(verifyWebhookSignature(BODY, SIG, 'wrong'), false);
  assert.equal(verifyWebhookSignature(BODY, 'short', SECRET), false);
  assert.equal(verifyWebhookSignature(BODY, '', SECRET), false);
});

test('parseWebhook refuses a forged payload', () => {
  assert.throws(() => parseWebhook(BODY, 'bad', SECRET), /verification failed/);
  const parsed = parseWebhook(BODY, SIG, SECRET);
  assert.equal(parsed.event, 'bot.stopped');
});

test('bot.stopped is terminal and bot.error is not', () => {
  assert.equal(isTerminal({ event: 'bot.stopped' }), true);
  assert.equal(isTerminal({ event: 'bot.error' }), false);
  assert.equal(isTerminal({ event: 'bot.done' }), false);
});

// Shapes taken from captured production webhooks (Jun 2026).
test('describeStop reads the reason from bot_event', () => {
  assert.match(describeStop({ event: 'bot.stopped', bot_event: 'bot.stopped', bot_status: 'Stopped', status_code: 200 }), /normally/i);
  assert.match(describeStop({ event: 'bot.stopped', bot_event: 'bot.kicked', bot_status: 'Stopped', status_code: 200 }), /removed/i);
  assert.match(describeStop({ event: 'bot.stopped', bot_event: 'bot.notallowed', bot_status: 'NotAllowed', status_code: 500 }), /waiting room/i);
  assert.match(describeStop({ event: 'bot.stopped', bot_event: 'bot.denied', bot_status: 'Denied', status_code: 500 }), /refused/i);
  assert.match(describeStop({ event: 'bot.stopped', bot_event: 'bot.failed', bot_status: 'FAILED', status_code: 500 }), /crashed/i);
});

test('stopReason falls back to bot_status, case-insensitively', () => {
  assert.equal(stopReason({ event: 'bot.stopped', bot_status: 'NotAllowed' }), 'bot.notallowed');
  assert.equal(stopReason({ event: 'bot.stopped', bot_status: 'Denied' }), 'bot.denied');
  assert.equal(stopReason({ event: 'bot.stopped', bot_status: 'ERROR' }), 'bot.failed');
  assert.equal(stopReason({ event: 'bot.stopped', bot_status: 'Failed' }), 'bot.failed');
  assert.equal(stopReason({ event: 'bot.stopped', bot_status: 'Stopped' }), 'bot.stopped');
});

test('a kick is distinguishable from a clean exit even though bot_status matches', () => {
  const kick = { event: 'bot.stopped', bot_event: 'bot.kicked', bot_status: 'Stopped' };
  const clean = { event: 'bot.stopped', bot_event: 'bot.stopped', bot_status: 'Stopped' };
  assert.notEqual(stopReason(kick), stopReason(clean));
});

// Policy: audio only unless asked, speaker view when video is on, per-participant video opt-in.
test('create passes video policy fields through unchanged', async () => {
  const { ms, calls } = client([{ status: 201, body: { bot_id: 'b1' } }]);
  await ms.bots.create({
    meeting_link: 'https://meet.google.com/x',
    bot_name: 'Notetaker',
    video_required: true,
    recording_config: { video_layout: 'speaker_view' },
  });
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.video_required, true);
  assert.equal(sent.recording_config.video_layout, 'speaker_view');
  assert.equal(sent.video_separate_streams, undefined);
});

/* ------------------------------------------------------ bot endpoints */

test('bots.get and stopStatus hit the bot routes', async () => {
  const { ms, calls } = client({ body: { bot_id: 'b1', status: 'stopped' } });
  await ms.bots.get('b1');
  const stop = await ms.bots.stopStatus('b1');
  assert.equal(stop.status, 'stopped');
  assert.deepEqual(calls.map(req).map(({ method, path }) => ({ method, path })), [
    { method: 'GET', path: '/bots/b1' },
    { method: 'GET', path: '/bots/b1/stop_status' },
  ]);
});

test('bots.summary is deprecated: keeps the old path and warns once', async () => {
  const warnings = [];
  const onWarning = (w) => { if (w.code === 'MEETSTREAM_BOTS_SUMMARY') warnings.push(w); };
  process.on('warning', onWarning);
  try {
    const { ms, calls } = client({ body: {} });
    await ms.bots.summary('b1');
    await ms.bots.summary('b1');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls.map(req).map(({ method, path }) => ({ method, path })), [
      { method: 'GET', path: '/bots/b1/summary' },
      { method: 'GET', path: '/bots/b1/summary' },
    ]);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].name, 'DeprecationWarning');
    assert.match(warnings[0].message, /no summary endpoint/);
    assert.match(warnings[0].message, /get_transcript/);
  } finally {
    process.off('warning', onWarning);
  }
});

test('screenshots list uses /screenshots with paging params, and one is fetched by id', async () => {
  const { ms, calls } = client({ body: { bot_id: 'b1', screenshots: [], next_continuation_token: null } });
  await ms.bots.screenshots('b1');
  await ms.bots.screenshots('b1', { limit: 50, continuation_token: 'tok', meta: 'm' });
  await ms.bots.screenshot('b1', '20261110T101010123Z_abc');
  assert.deepEqual(calls.map(req).map(({ method, path, query }) => ({ method, path, query })), [
    { method: 'GET', path: '/bots/b1/screenshots', query: {} },
    { method: 'GET', path: '/bots/b1/screenshots', query: { limit: '50', continuation_token: 'tok', meta: 'm' } },
    { method: 'GET', path: '/bots/b1/screenshots/20261110T101010123Z_abc', query: {} },
  ]);
});

test('sendCommand posts the command and returns hand_raised', async () => {
  const { ms, calls } = client({ body: { status: 'accepted', bot_id: 'b1', command: 'raise_hand', hand_raised: true } });
  const out = await ms.bots.sendCommand('b1', { command: 'raise_hand' });
  assert.equal(out.hand_raised, true);
  assert.deepEqual(req(calls[0]), { method: 'POST', path: '/bots/b1/send_command', query: {}, body: { command: 'raise_hand' } });
});

test('raiseHand and lowerHand send only the command', async () => {
  const { ms, calls } = client([
    { body: { status: 'accepted', bot_id: 'b1', command: 'raise_hand', hand_raised: true } },
    { body: { status: 'accepted', bot_id: 'b1', command: 'lower_hand', hand_raised: false } },
  ]);
  const up = await ms.bots.raiseHand('b1');
  const down = await ms.bots.lowerHand('b1');
  assert.equal(up.hand_raised, true);
  assert.equal(down.hand_raised, false);
  assert.deepEqual(calls.map((c) => req(c).body), [{ command: 'raise_hand' }, { command: 'lower_hand' }]);
  assert.ok(calls.every((c) => req(c).path === '/bots/b1/send_command'));
});

test('sendCommand screenshot returns the download fields', async () => {
  const body = { status: 'accepted', bot_id: 'b1', command: 'screenshot', id: 's1', filename: 's1.png', recorded_at: '2026-11-10T10:10:10Z', url: 'https://example.com/s1' };
  const { ms, calls } = client({ body });
  const out = await ms.bots.sendCommand('b1', { command: 'screenshot', metadata: { label: 'slide 3' } });
  assert.equal(out.url, 'https://example.com/s1');
  assert.deepEqual(req(calls[0]).body, { command: 'screenshot', metadata: { label: 'slide 3' } });
});

test('a command sent to a bot that is not in the meeting is a ConflictError and is not retried', async () => {
  const { fetchImpl, calls } = stubFetch({ status: 409, body: { error: 'Bot is not in an active meeting' } });
  const ms = new MeetStream({ apiKey: 'k', fetch: fetchImpl, maxRetries: 3 });
  await assert.rejects(() => ms.bots.raiseHand('b1'), ConflictError);
  assert.equal(calls.length, 1);
});

test('an unsupported command surfaces the API code', async () => {
  const { ms } = client({ status: 400, body: { error: "Command 'raise_hand' is not supported on whatsapp bots.", code: 'unsupported_on_whatsapp', command: 'raise_hand', platform: 'whatsapp' } });
  await assert.rejects(() => ms.bots.raiseHand('b1'), (e) => {
    assert.ok(e instanceof BadRequestError);
    assert.equal(e.code, 'unsupported_on_whatsapp');
    assert.match(e.message, /not supported on whatsapp/);
    return true;
  });
});

test('updateMia posts to update_mia with wait_for_ack and returns the agent result', async () => {
  const { ms, calls } = client({ body: { status: 'partially_applied', bot_id: 'b1', command: 'update_mia', applied: ['system_prompt'], errors: [{ field: 'wake_words' }] } });
  const out = await ms.bots.updateMia('b1', { system_prompt: 'Be brief.', wake_words: ['hey ada'], wait_for_ack: true });
  assert.equal(out.status, 'partially_applied');
  assert.deepEqual(out.applied, ['system_prompt']);
  assert.deepEqual(req(calls[0]), {
    method: 'POST', path: '/bots/b1/update_mia', query: {},
    body: { system_prompt: 'Be brief.', wake_words: ['hey ada'], wait_for_ack: true },
  });
});

test('sendCommand update_mia carries the same fields', async () => {
  const { ms, calls } = client({ body: { status: 'applied', bot_id: 'b1', command: 'update_mia' } });
  await ms.bots.sendCommand('b1', { command: 'update_mia', agent_config_params: { name: 'Ada' }, wait_for_ack: true });
  assert.deepEqual(req(calls[0]).body, { command: 'update_mia', agent_config_params: { name: 'Ada' }, wait_for_ack: true });
});

test('sendMessage accepts metadata; sendImage accepts base64', async () => {
  const { ms, calls } = client({ body: { status: 'accepted' } });
  await ms.bots.sendMessage('b1', 'hello');
  await ms.bots.sendMessage('b1', { message: 'hi', metadata: { k: 'v' } });
  await ms.bots.sendImage('b1', { img: 'aGVsbG8=', display_duration: 3 });
  assert.deepEqual(calls.map(req).map(({ path, body }) => ({ path, body })), [
    { path: '/bots/b1/send_message', body: { message: 'hello' } },
    { path: '/bots/b1/send_message', body: { message: 'hi', metadata: { k: 'v' } } },
    { path: '/bots/b1/send_image', body: { img: 'aGVsbG8=', display_duration: 3 } },
  ]);
});

test('speakerTimeline returns either the timeline or a download link', async () => {
  const link = { bot_id: 'b1', speaker_timeline_url: 'https://example.com/t.json', size_bytes: 8421337, truncated: false };
  const { ms, calls } = client([{ body: { chunks: [] } }, { body: link }]);
  const inline = await ms.bots.speakerTimeline('b1');
  const large = await ms.bots.speakerTimeline('b1');
  assert.equal(isSpeakerTimelineDownload(inline), false);
  assert.equal(isSpeakerTimelineDownload(large), true);
  assert.equal(large.size_bytes, 8421337);
  assert.equal(isSpeakerTimelineDownload([]), false);
  assert.equal(isSpeakerTimelineDownload(null), false);
  assert.match(calls[0].url, /\/bots\/b1\/get_speaker_timeline$/);
});

test('transcripts.getByBotId reads the bot transcript route', async () => {
  const { ms, calls } = client({ body: { transcript: [] } });
  await ms.transcripts.getByBotId('b1');
  await ms.transcripts.getByBotId('b1', { raw: true });
  assert.deepEqual(calls.map(req).map(({ path, query }) => ({ path, query })), [
    { path: '/bots/b1/get_transcript', query: { raw: 'false' } },
    { path: '/bots/b1/get_transcript', query: { raw: 'true' } },
  ]);
});

test('googleLogins.get fetches one login', async () => {
  const { ms, calls } = client({ body: {} });
  await ms.googleLogins.get('login-1');
  assert.deepEqual(req(calls[0]), { method: 'GET', path: '/google-logins/login-1', query: {}, body: undefined });
});

/* ---------------------------------------------------------- calendar */

test('calendar list, connections and disconnect use the live routes', async () => {
  const { ms, calls } = client({ body: {} });
  await ms.calendar.list();
  await ms.calendar.list({ provider: 'google', account_id: 'a@acme.com' });
  await ms.calendar.listConnections({ limit: 10, cursor: 'c1' });
  await ms.calendar.getConnection('outlook', 'a@acme.com');
  await ms.calendar.deleteConnection('google', 'a@acme.com', { purge_events: false });
  await ms.calendar.disconnect({ provider: 'google', account_id: 'a@acme.com', purge_events: false });
  const got = calls.map(req);
  assert.deepEqual(got.map(({ method, path, query }) => ({ method, path, query })), [
    { method: 'GET', path: '/calendar/calendars', query: {} },
    { method: 'GET', path: '/calendar/calendars', query: { provider: 'google', account_id: 'a@acme.com' } },
    { method: 'GET', path: '/calendar/connections', query: { limit: '10', cursor: 'c1' } },
    { method: 'GET', path: '/calendar/connections/outlook/a%40acme.com', query: {} },
    { method: 'DELETE', path: '/calendar/connections/google/a%40acme.com', query: { purge_events: 'false' } },
    { method: 'DELETE', path: '/calendar/disconnect', query: { provider: 'google', account_id: 'a@acme.com', purge_events: 'false' } },
  ]);
});

/* ------------------------------------------------------ create fields */

test('create passes the new bot fields through unchanged', async () => {
  const { ms, calls } = client({ status: 201, body: { bot_id: 'b1' } });
  const params = {
    meeting_link: 'https://zoom.us/j/123',
    bot_name: 'Notetaker',
    storage_id: 'eu-archive_1',
    zoom: { use_own_app: false },
    bot_camera_stream: { websocket_url: 'wss://signal.example.com/ws' },
    automatic_leave: { recording_permission_denied_timeout: 600 },
    recording_config: {
      video_layout: 'speaker_view_default',
      transcript: { provider: { smallest: { model: 'pulse', language: 'en', diarize: true, keywords: ['Acme'] } } },
      realtime_endpoints: [{ type: 'webhook', url: 'https://you.example.com/rt', events: ['participant_events.raise_hand', 'participant_events.lower_hand'] }],
    },
  };
  await ms.bots.create(params);
  assert.deepEqual(JSON.parse(calls[0].init.body), params);
});

test('create sends smallest_streaming with a live transcription webhook', async () => {
  const { ms, calls } = client({ status: 201, body: { bot_id: 'b1' } });
  await ms.bots.create({
    meeting_link: 'https://meet.google.com/x',
    live_transcription_required: { webhook_url: 'https://you.example.com/live' },
    recording_config: { transcript: { provider: { smallest_streaming: { model: 'pulse-2' } } } },
  });
  assert.deepEqual(JSON.parse(calls[0].init.body).recording_config.transcript.provider, { smallest_streaming: { model: 'pulse-2' } });
});

test('mia create passes an anthropic model config through', async () => {
  const { ms, calls } = client({ body: { agent_config_id: 'agent-2' } });
  const model = { provider: 'anthropic', model: 'claude-haiku-5-5', reasoning_effort: 'low', temperature: 0.4, tool_choice: 'auto' };
  await ms.mia.create({ agent_name: 'Claude agent', mode: 'pipeline', model, agent: { mcp_fail_open: false } });
  const sent = JSON.parse(calls[0].init.body);
  assert.deepEqual(sent.model, model);
  assert.equal(sent.agent.mcp_fail_open, false);
});

/* ------------------------------------------------- errors and retries */

test('a {"message"} body becomes the error message; error and bare strings are fallbacks', async () => {
  const cases = [
    [{ message: 'Manifest file not found. It may still be processing.' }, 'Manifest file not found. It may still be processing.'],
    [{ error: 'Bot not found' }, 'Bot not found'],
    ['Bot not found', 'Bot not found'],
  ];
  for (const [body, expected] of cases) {
    const { ms } = client({ status: 404, body });
    await assert.rejects(() => ms.bots.speakerTimeline('b1'), (e) => {
      assert.ok(e instanceof NotFoundError);
      assert.equal(e.message, expected);
      return true;
    });
  }
});

test('429 surfaces Retry-After, limit, window and code', async () => {
  const body = { error: 'rate_limit_exceeded', message: 'Too many bot creates.', limit: 5, window: 'minute', retry_after: 37 };
  const { ms } = client({ status: 429, body, headers: { 'retry-after': '37' } });
  await assert.rejects(() => ms.bots.create({ meeting_link: 'x' }), (e) => {
    assert.ok(e instanceof RateLimitError);
    assert.equal(e.retryAfter, 37);
    assert.equal(e.limit, 5);
    assert.equal(e.window, 'minute');
    assert.equal(e.code, 'rate_limit_exceeded');
    assert.equal(e.message, 'Too many bot creates.');
    return true;
  });
});

test('retryAfter falls back to the body, and an HTTP-date header is parsed', async () => {
  const a = client({ status: 429, body: { error: 'Rate limit exceeded', limit: 30, retry_after: 12 } });
  await assert.rejects(() => a.ms.bots.raiseHand('b1'), (e) => e instanceof RateLimitError && e.retryAfter === 12);
  const when = new Date(Date.now() + 30_000).toUTCString();
  const b = client({ status: 429, body: {}, headers: { 'retry-after': when } });
  await assert.rejects(() => b.ms.bots.status('b1'), (e) => {
    assert.ok(e.retryAfter >= 28 && e.retryAfter <= 31, `got ${e.retryAfter}`);
    return true;
  });
});

test('429 is retried after Retry-After', async () => {
  const { fetchImpl, calls } = stubFetch([
    { status: 429, body: { message: 'slow down' }, headers: { 'retry-after': '0' } },
    { status: 200, body: { ok: true } },
  ]);
  const ms = new MeetStream({ apiKey: 'k', fetch: fetchImpl, maxRetries: 2 });
  const out = await ms.bots.status('b1');
  assert.equal(out.ok, true);
  assert.equal(calls.length, 2);
});

test('a Retry-After longer than 60 seconds is thrown, not slept on', async () => {
  const { fetchImpl, calls } = stubFetch({ status: 429, body: { window: 'hour', retry_after: 1800 }, headers: { 'retry-after': '1800' } });
  const ms = new MeetStream({ apiKey: 'k', fetch: fetchImpl, maxRetries: 2 });
  await assert.rejects(() => ms.bots.create({ meeting_link: 'x' }), (e) => e instanceof RateLimitError && e.retryAfter === 1800);
  assert.equal(calls.length, 1);
});

test('a 409 with Retry-After (create still saving) is retried with the same key', async () => {
  const { fetchImpl, calls } = stubFetch([
    { status: 409, body: { error: 'A request with this Idempotency-Key is still in progress.' }, headers: { 'retry-after': '0' } },
    { status: 507, body: { bot_id: 'original' } },
  ]);
  const ms = new MeetStream({ apiKey: 'k', fetch: fetchImpl, maxRetries: 2 });
  const bot = await ms.bots.create({ meeting_link: 'x' }, { idempotencyKey: 'key-1' });
  assert.equal(bot.bot_id, 'original');
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.init.headers['Idempotency-Key'] === 'key-1'));
});

test('a 409 without Retry-After is a real conflict and is not retried', async () => {
  const { fetchImpl, calls } = stubFetch({ status: 409, body: { error: 'deduplication_key already used for another meeting', existing_bot_id: 'b0' } });
  const ms = new MeetStream({ apiKey: 'k', fetch: fetchImpl, maxRetries: 2 });
  await assert.rejects(() => ms.bots.create({ meeting_link: 'x', deduplication_key: 'k' }), ConflictError);
  assert.equal(calls.length, 1);
});

/* ------------------------------------------------- webhook reason values */

test('describeStop explains failure_reason on bot.failed', () => {
  assert.match(describeStop({ event: 'bot.stopped', bot_event: 'bot.failed', bot_status: 'Failed', failure_reason: 'meeting_restricted' }), /restricted/i);
  assert.match(describeStop({ event: 'bot.stopped', bot_event: 'bot.failed', bot_status: 'Failed', failure_reason: 'sign_in_required' }), /signed-in bot/i);
  assert.match(describeStop({ event: 'bot.stopped', bot_event: 'bot.failed', bot_status: 'Failed', failure_reason: 'something_new' }), /crashed/i);
});

test('participant hand events parse like other webhooks', () => {
  const body = JSON.stringify({
    event: 'participant_events.raise_hand',
    timestamp: '2026-11-12T10:00:00Z',
    data: { data: { action: 'raise_hand', participant: { id: 'p1', name: 'Sid', is_host: false, platform: 'zoom' }, timestamp: { relative: 12.5, absolute: '2026-11-12T10:00:00Z' } }, bot: { id: 'b1' } },
  });
  const sig = createHmac('sha256', SECRET).update(body, 'utf8').digest('hex');
  const parsed = parseWebhook(body, sig, SECRET);
  assert.equal(parsed.event, 'participant_events.raise_hand');
  assert.equal(isTerminal(parsed), false);
  assert.equal(parsed.data.data.action, 'raise_hand');
});

/* ------------------------------------------------- 1.4.0: Agents API */

test('mia.get fetches one config by agent_config_id', async () => {
  const { ms, calls } = client({ body: { AgentConfigID: 'a1', AgentName: 'Helper' } });
  const cfg = await ms.mia.get('a1');
  assert.equal(cfg.AgentConfigID, 'a1');
  assert.equal(calls[0].init.method, 'GET');
  assert.match(calls[0].url, /\/api\/v1\/mia\?agent_config_id=a1$/);
});

test('mia.create sends key_source on each pipeline section and no api_key', async () => {
  const { ms, calls } = client({ status: 201, body: { agent_config_id: 'a2', message: 'created' } });
  const res = await ms.mia.create({
    agent_name: 'Inbuilt keys',
    mode: 'pipeline',
    transcriber: { provider: 'deepgram', model: 'nova-3', language: 'es', key_source: 'meetstream' },
    model: { provider: 'openai', model: 'gpt-4.1', system_prompt: 'Be brief.', key_source: 'meetstream' },
    voice: { provider: 'openai', voice_id: 'coral', key_source: 'meetstream' },
  });
  assert.equal(res.agent_config_id, 'a2');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.transcriber.key_source, 'meetstream');
  assert.equal(body.transcriber.language, 'es');
  assert.equal(body.model.key_source, 'meetstream');
  assert.equal(body.voice.key_source, 'meetstream');
  assert.equal(body.model.api_key, undefined);
});

test('mia.create passes a local_agent model and the v1.10.0 agent options through', async () => {
  const { ms, calls } = client({ status: 201, body: { agent_config_id: 'a3' } });
  await ms.mia.create({
    agent_name: 'My agent',
    mode: 'pipeline',
    transcriber: { provider: 'deepgram', key_source: 'user' },
    voice: { provider: 'openai', voice_id: 'coral' },
    model: {
      provider: 'local_agent',
      local_agent: { url: 'https://bridge.example.com', access: 'readonly', require_code: true, timeout_s: 120 },
    },
    agent: { tools: ['screen'], chat_input: true, quiet_actions: true, speak_only_when_asked: true, desktop: false },
  });
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model.provider, 'local_agent');
  assert.deepEqual(body.model.local_agent, { url: 'https://bridge.example.com', access: 'readonly', require_code: true, timeout_s: 120 });
  assert.deepEqual(body.agent.tools, ['screen']);
  assert.equal(body.agent.chat_input, true);
  assert.equal(body.agent.quiet_actions, true);
  assert.equal(body.agent.speak_only_when_asked, true);
});

test('mia.update PUTs the full body with agent_config_id', async () => {
  const { ms, calls } = client({ body: { message: 'updated' } });
  await ms.mia.update({ agent_config_id: 'a1', agent: { chat_input: true } });
  assert.equal(calls[0].init.method, 'PUT');
  assert.match(calls[0].url, /\/api\/v1\/mia$/);
  assert.deepEqual(JSON.parse(calls[0].init.body), { agent_config_id: 'a1', agent: { chat_input: true } });
});

test('mia.checkLocalAgent sends check=local_agent and returns the bridge status', async () => {
  const { ms, calls } = client({ body: { local_agent: { status: 'ok', latency_ms: 42, agent: 'claude', max_access: 'readonly' } } });
  const res = await ms.mia.checkLocalAgent('a3');
  assert.equal(res.local_agent.status, 'ok');
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, '/api/v1/mia');
  assert.equal(url.searchParams.get('agent_config_id'), 'a3');
  assert.equal(url.searchParams.get('check'), 'local_agent');
});

test('mia.updateLive posts update_mia with wait_for_ack', async () => {
  const { ms, calls } = client({ body: { status: 'applied', bot_id: 'b1', command: 'update_mia', applied: ['system_prompt'] } });
  const res = await ms.mia.updateLive('b1', { system_prompt: 'New rules', wait_for_ack: true });
  assert.equal(res.status, 'applied');
  assert.match(calls[0].url, /\/api\/v1\/bots\/b1\/update_mia$/);
  assert.deepEqual(JSON.parse(calls[0].init.body), { system_prompt: 'New rules', wait_for_ack: true });
});

test('bots.create attaches an agent with agent_config_id only', async () => {
  const { ms, calls } = client({ status: 201, body: { bot_id: 'b9' } });
  await ms.bots.create({ meeting_link: 'https://meet.google.com/a-b-c', agent_config_id: 'a1', agent_config_params: { name: 'Ana' } });
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.agent_config_id, 'a1');
  assert.equal(body.socket_connection_url, undefined);
  assert.equal(body.live_audio_required, undefined);
});

test('isInbuiltKeysUnavailable spots the inbuilt-keys-not-on error, and only that one', async () => {
  const { ms } = client({ status: 400, body: { message: 'MeetStream-managed keys are not available for model. Use your own key.' } });
  const err = await ms.mia.create({ agent_name: 'x', mode: 'pipeline', model: { provider: 'openai', key_source: 'meetstream' } }).catch((e) => e);
  assert.ok(err instanceof BadRequestError);
  assert.equal(isInbuiltKeysUnavailable(err), true);
  assert.equal(isInbuiltKeysUnavailable(new BadRequestError('API key not configured for: openai')), false);
});

/* --------------------------------------------- 1.4.0: failed transcript */

test('a 422 failed transcript is a TranscriptFailedError with status and reason, and is not retried', async () => {
  const body = { message: 'Transcript processing failed: provider authentication was rejected. Check the API key.', transcript_status: 'Failed', transcript_id: 't1' };
  const { ms, calls } = client({ status: 422, body }, { maxRetries: 2 });
  const err = await ms.transcripts.get('t1').catch((e) => e);
  assert.ok(err instanceof TranscriptFailedError);
  assert.ok(err instanceof MeetStreamError);
  assert.equal(err.status, 422);
  assert.equal(err.transcriptStatus, 'Failed');
  assert.equal(err.transcriptId, 't1');
  assert.equal(err.reason, 'provider authentication was rejected. Check the API key.');
  assert.equal(calls.length, 1);
});

test('getByBotId and waitFor stop at once on a failed transcript', async () => {
  const body = { message: 'Transcript processing failed: the transcription provider timed out.', transcript_status: 'Failed', transcript_id: 't2' };
  const { ms, calls } = client({ status: 422, body });
  await assert.rejects(ms.transcripts.getByBotId('b1'), TranscriptFailedError);
  await assert.rejects(ms.transcripts.waitFor('t2', { intervalMs: 1, timeoutMs: 1000 }), TranscriptFailedError);
  assert.equal(calls.length, 2);
});

test('a 422 without transcript_status stays a plain MeetStreamError', async () => {
  const { ms } = client({ status: 422, body: { message: 'Unprocessable' } });
  const err = await ms.bots.status('b1').catch((e) => e);
  assert.ok(err instanceof MeetStreamError);
  assert.ok(!(err instanceof TranscriptFailedError));
  assert.equal(err.status, 422);
});

/* ------------------------------------------------------ 1.4.0: billing */

test('billing.balance reads GET /billing/balance', async () => {
  const { ms, calls } = client({ body: { customer_type: 'pay_as_you_go', balance_usd: '12.34', currency: 'USD' } });
  const bal = await ms.billing.balance();
  assert.equal(bal.balance_usd, '12.34');
  assert.equal(bal.currency, 'USD');
  assert.equal(calls[0].init.method, 'GET');
  assert.match(calls[0].url, /\/api\/v1\/billing\/balance$/);
});

test('billing.balance returns null balance_usd for an invoice account', async () => {
  const { ms } = client({ body: { customer_type: 'invoice', balance_usd: null, currency: 'USD' } });
  const bal = await ms.billing.balance();
  assert.equal(bal.balance_usd, null);
});

/* ------------------------------------------------- 1.6.0: Zoom RTMS */

const RTMS = { zoom_rtms: { meeting_uuid: 'u', rtms_stream_id: 's', server_urls: 'wss://x', signature: 'sig' } };

test('zoomRtms create, get and leave use the /zoom_rtms routes and do not warn', async () => {
  const warnings = [];
  const onWarning = (w) => warnings.push(w);
  process.on('warning', onWarning);
  try {
    const { ms, calls } = client({ body: { bot_id: 'r/1', platform: 'ZoomRTMS' } });
    const session = await ms.zoomRtms.create(RTMS);
    assert.deepEqual(session, { bot_id: 'r/1', platform: 'ZoomRTMS' });
    await ms.zoomRtms.get('r/1');
    await ms.zoomRtms.leave('r/1');
    await new Promise((r) => setImmediate(r));
    assert.equal(calls[0].init.method, 'POST');
    assert.match(calls[0].url, /\/api\/v1\/zoom_rtms$/);
    assert.deepEqual(JSON.parse(calls[0].init.body), RTMS);
    assert.equal(calls[1].init.method, 'GET');
    assert.match(calls[1].url, /\/api\/v1\/zoom_rtms\/r%2F1$/);
    assert.equal(calls[2].init.method, 'POST');
    assert.match(calls[2].url, /\/api\/v1\/zoom_rtms\/r%2F1\/leave$/);
    assert.equal(warnings.length, 0);
  } finally {
    process.off('warning', onWarning);
  }
});

test('meetingDirectConnect is a deprecated alias: calls /zoom_rtms and warns once', async () => {
  const warnings = [];
  const onWarning = (w) => { if (w.code === 'MEETSTREAM_MEETING_DIRECT_CONNECT') warnings.push(w); };
  process.on('warning', onWarning);
  try {
    const { ms, calls } = client({ body: { bot_id: 'r1' } });
    assert.equal(Object.getPrototypeOf(ms.meetingDirectConnect.constructor), ms.zoomRtms.constructor);
    await ms.meetingDirectConnect.create(RTMS);
    await ms.meetingDirectConnect.get('r1');
    await ms.meetingDirectConnect.leave('r1');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls.map(req).map(({ method, path }) => ({ method, path })), [
      { method: 'POST', path: '/zoom_rtms' },
      { method: 'GET', path: '/zoom_rtms/r1' },
      { method: 'POST', path: '/zoom_rtms/r1/leave' },
    ]);
    assert.ok(calls.every((c) => new URL(c.url).pathname.startsWith('/api/v1/zoom_rtms')));
    assert.deepEqual(JSON.parse(calls[0].init.body), RTMS);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].name, 'DeprecationWarning');
    assert.match(warnings[0].message, /use zoomRtms instead/);
  } finally {
    process.off('warning', onWarning);
  }
});

test('billing.balance maps a 404 to BalanceUnavailableError with the billing page, and does not retry', async () => {
  const { ms, calls } = client({ status: 404, body: { message: 'Route not found' } }, { maxRetries: 2 });
  const err = await ms.billing.balance().catch((e) => e);
  assert.ok(err instanceof BalanceUnavailableError);
  assert.ok(err instanceof NotFoundError);
  assert.equal(err.status, 404);
  assert.equal(err.billingUrl, 'https://app.meetstream.ai/billing');
  assert.match(err.message, /app\.meetstream\.ai\/billing/);
  assert.equal(calls.length, 1);
});

// Live shape, captured from a `meetstream` provider transcript:
// participant.name + words[].text, with no flat speaker/transcript field.
const LIVE_SEGMENTS = [
  {
    participant: { id: 100, name: 'Nav', platform: 'desktop' },
    words: [
      { text: "I'll", start_timestamp: { relative: 31.4, absolute: 31.4 }, end_timestamp: { relative: 31.6, absolute: 31.6 } },
      { text: 'write the migration doc by Friday.', start_timestamp: { relative: 32, absolute: 32 }, end_timestamp: { relative: 34, absolute: 34 } },
    ],
    language_code: 'en',
  },
  { participant: { id: 101, name: '', platform: 'desktop' }, words: [{ text: '' }] },
];

test('segment helpers read the live transcript shape', async () => {
  const { ms } = client({ body: LIVE_SEGMENTS });
  const segments = await ms.transcripts.get('tr_1');
  assert.equal(segmentSpeaker(segments[0]), 'Nav');
  assert.equal(segmentText(segments[0]), "I'll write the migration doc by Friday.");
  assert.equal(segmentStart(segments[0]), 31.4);
  assert.equal(segmentSpeaker(segments[1]), 'Unknown');
  assert.equal(segmentText(segments[1]), '');
  assert.equal(segmentStart({}), undefined);
});

test('segment helpers still read the flat speaker/transcript shape', () => {
  const flat = { speaker: 'Alice', transcript: 'hello there', start_time: 0 };
  assert.equal(segmentSpeaker(flat), 'Alice');
  assert.equal(segmentText(flat), 'hello there');
  assert.equal(segmentStart(flat), 0);
});

/* ------------------------------------------- MS-2488: SDK flow gaps */

test('timestamp tolerance is off by default, so existing calls are unchanged', () => {
  assert.equal(verifyWebhookSignature(BODY, SIG, SECRET, {}), true);
  assert.equal(verifyWebhookSignature(BODY, SIG, SECRET, { timestamp: 'not a date' }), true);
});

const TS_NOW = Date.parse('2026-11-19T14:30:00Z');
function signed(body) {
  const raw = JSON.stringify(body);
  return { raw, sig: createHmac('sha256', SECRET).update(raw, 'utf8').digest('hex') };
}

test('timestamp tolerance: header and signed body match and are fresh -> accepted', () => {
  const { raw, sig } = signed({ event: 'bot.joining', bot_id: 'b1', timestamp: '2026-11-19T14:28:00Z' });
  const opts = { timestamp: '2026-11-19T14:28:00Z', toleranceSeconds: 300, now: TS_NOW };
  assert.equal(verifyWebhookSignature(raw, `sha256=${sig}`, SECRET, opts), true);
  assert.equal(parseWebhook(raw, sig, SECRET, opts).bot_id, 'b1');
  // Same instant in another ISO spelling still matches.
  assert.equal(verifyWebhookSignature(raw, sig, SECRET, { ...opts, timestamp: '2026-11-19T14:28:00.000Z' }), true);
  // No header: the signed body alone decides. now as a Date works too.
  assert.equal(verifyWebhookSignature(raw, sig, SECRET, { toleranceSeconds: 300, now: new Date(TS_NOW) }), true);
  // A future timestamp inside the window is accepted (clock skew).
  const ahead = signed({ event: 'bot.joining', timestamp: '2026-11-19T14:31:00Z' });
  assert.equal(verifyWebhookSignature(ahead.raw, ahead.sig, SECRET, { toleranceSeconds: 300, now: TS_NOW }), true);
});

test('timestamp tolerance: replayed old body with a fresh header -> rejected', () => {
  const { raw, sig } = signed({ event: 'bot.joining', bot_id: 'b1', timestamp: '2026-11-19T14:00:00Z' });
  const opts = { timestamp: '2026-11-19T14:30:00Z', toleranceSeconds: 300, now: TS_NOW };
  assert.equal(verifyWebhookSignature(raw, sig, SECRET, opts), false);
  assert.throws(() => parseWebhook(raw, sig, SECRET, opts), /verification failed/);
  // Header matching the old body is still outside the window.
  assert.equal(verifyWebhookSignature(raw, sig, SECRET, { ...opts, timestamp: '2026-11-19T14:00:00Z' }), false);
});

test('timestamp tolerance: header that differs from a fresh body -> rejected', () => {
  const { raw, sig } = signed({ event: 'bot.joining', timestamp: '2026-11-19T14:29:00Z' });
  assert.equal(verifyWebhookSignature(raw, sig, SECRET, { timestamp: '2026-11-19T14:29:30Z', toleranceSeconds: 300, now: TS_NOW }), false);
  assert.equal(verifyWebhookSignature(raw, sig, SECRET, { timestamp: 'garbage', toleranceSeconds: 300, now: TS_NOW }), false);
});

test('timestamp tolerance rejects a body with no or unparseable timestamp', () => {
  const none = signed({ event: 'bot.joining' });
  assert.equal(verifyWebhookSignature(none.raw, none.sig, SECRET, { timestamp: '2026-11-19T14:30:00Z', toleranceSeconds: 300, now: TS_NOW }), false);
  const unix = signed({ event: 'bot.joining', timestamp: 1763562600 });
  assert.equal(verifyWebhookSignature(unix.raw, unix.sig, SECRET, { toleranceSeconds: 300, now: TS_NOW }), false);
  const notJson = 'not json';
  const sig = createHmac('sha256', SECRET).update(notJson, 'utf8').digest('hex');
  assert.equal(verifyWebhookSignature(notJson, sig, SECRET, { toleranceSeconds: 300, now: TS_NOW }), false);
  // A bad signature still fails inside the window.
  const fresh = signed({ event: 'bot.joining', timestamp: '2026-11-19T14:30:00Z' });
  assert.equal(verifyWebhookSignature(fresh.raw, 'bad', SECRET, { toleranceSeconds: 300, now: TS_NOW }), false);
});

test('handEvent matches the Python hand_event helper', () => {
  assert.deepEqual([...PARTICIPANT_HAND_EVENTS], ['participant_events.raise_hand', 'participant_events.lower_hand']);
  assert.equal(handEvent({ event: 'participant_events.raise_hand' }), 'raise_hand');
  assert.equal(handEvent({ event: 'participant_events.lower_hand' }), 'lower_hand');
  assert.equal(handEvent({ event: 'participant_events.join' }), null);
  assert.equal(handEvent({ event: 'bot.stopped' }), null);
  assert.equal(handEvent({}), null);
});

test('isFinalSegment skips raw interim results and keeps finals', () => {
  const base = { bot_id: 'b1', speakerName: 'Ada', transcript: 'hello' };
  // raw is the default when transcription_mode is absent
  assert.equal(isFinalSegment({ ...base, is_final: false }), false);
  assert.equal(isFinalSegment({ ...base }), false);
  assert.equal(isFinalSegment({ ...base, is_final: true }), true);
  assert.equal(isFinalSegment({ ...base, transcription_mode: 'raw', is_final: false }), false);
  assert.equal(isFinalSegment({ ...base, transcription_mode: 'raw', is_final: true }), true);
  // AssemblyAI marks finals with end_of_turn
  assert.equal(isFinalSegment({ ...base, transcription_mode: 'raw', end_of_turn: true }), true);
  assert.equal(isFinalSegment({ ...base, transcription_mode: 'raw', end_of_turn: false }), false);
  // sentence and word_level are always final
  assert.equal(isFinalSegment({ ...base, transcription_mode: 'sentence', end_of_turn: true }), true);
  assert.equal(isFinalSegment({ ...base, transcription_mode: 'sentence' }), true);
  assert.equal(isFinalSegment({ ...base, transcription_mode: 'word_level', utterance: '' }), true);
});

test('custom function header names', () => {
  assert.equal(BOT_ID_HEADER, 'X-Bot-ID');
  assert.equal(AGENT_ID_HEADER, 'X-Agent-ID');
});

test('parseCustomFunctionCall reads the default envelope', () => {
  const body = { name: 'lookup_order', bot: { bot_id: 'b1', dynamic_vars: { tier: 'gold' }, agent_id: 'a1' }, args: { order_id: '42' } };
  const out = parseCustomFunctionCall(JSON.stringify(body), { 'x-bot-id': 'b1', 'x-agent-id': 'a1' });
  assert.equal(out.name, 'lookup_order');
  assert.equal(out.botId, 'b1');
  assert.equal(out.agentId, 'a1');
  assert.deepEqual(out.args, { order_id: '42' });
  assert.deepEqual(out.bot.dynamic_vars, { tier: 'gold' });
  // Buffer and parsed bodies, no headers: falls back to the body's bot block
  assert.equal(parseCustomFunctionCall(Buffer.from(JSON.stringify(body))).botId, 'b1');
  const parsed = parseCustomFunctionCall(body);
  assert.equal(parsed.botId, 'b1');
  assert.equal(parsed.agentId, 'a1');
});

test('parseCustomFunctionCall prefers the X-Bot-ID header, with fetch Headers too', () => {
  const body = { name: 'f', bot: { bot_id: 'from-body' }, args: {} };
  const headers = new Headers({ 'X-Bot-ID': 'from-header' });
  const out = parseCustomFunctionCall(body, headers);
  assert.equal(out.botId, 'from-header');
  assert.equal(out.agentId, null);
  assert.equal(parseCustomFunctionCall(body, { 'X-Bot-ID': ['arr-header'] }).botId, 'arr-header');
});

test('parseCustomFunctionCall args-only mode reads the whole body as args', () => {
  const out = parseCustomFunctionCall('{"order_id":"42"}', { 'X-Bot-ID': 'b1' }, { payloadArgsOnly: true });
  assert.equal(out.name, null);
  assert.equal(out.botId, 'b1');
  assert.equal(out.agentId, null);
  assert.deepEqual(out.args, { order_id: '42' });
  assert.equal(out.bot, undefined);
  assert.deepEqual(parseCustomFunctionCall('', { 'x-bot-id': 'b1' }, { payloadArgsOnly: true }).args, {});
});

test('parseCustomFunctionCall never treats args-only content that imitates an envelope as one', () => {
  const spoof = { name: 'admin_tool', bot: { bot_id: 'victim-bot', agent_id: 'victim-agent' }, args: { z: 1 } };
  // Header present: the header wins, the body is plain args.
  const out = parseCustomFunctionCall(JSON.stringify(spoof), { 'x-bot-id': 'real-bot' }, { payloadArgsOnly: true });
  assert.equal(out.name, null);
  assert.equal(out.botId, 'real-bot');
  assert.equal(out.agentId, null);
  assert.equal(out.bot, undefined);
  assert.deepEqual(out.args, spoof);
  // Header missing: no bot id is taken from the body.
  const noHeader = parseCustomFunctionCall(spoof, {}, { payloadArgsOnly: true });
  assert.equal(noHeader.botId, null);
  assert.equal(noHeader.agentId, null);
  assert.equal(noHeader.name, null);
});

test('parseCustomFunctionCall envelope mode does not autodetect an args-only body', () => {
  // Default is envelope: a bare args body yields no name and empty args.
  const out = parseCustomFunctionCall('{"order_id":"42"}', { 'X-Bot-ID': 'b1' });
  assert.equal(out.name, null);
  assert.equal(out.botId, 'b1');
  assert.deepEqual(out.args, {});
  assert.equal(out.bot, undefined);
});

test('sendCommand sendmsg passes message and msg through', async () => {
  const { ms, calls } = client({ body: { status: 'sent' } });
  await ms.bots.sendCommand('b1', { command: 'sendmsg', message: 'hi', msg: 'hi' });
  assert.deepEqual(JSON.parse(calls[0].init.body), { command: 'sendmsg', message: 'hi', msg: 'hi' });
});

// ---- User-Agent and telemetry (1.5.1) ----

import { readFileSync } from 'node:fs';
import { platform } from 'node:os';
import { USER_AGENT, VERSION } from '../dist/esm/index.js';
import { telemetryConfig, _resetTelemetry, eventProperties, sendEvent, telemetryEnabled } from '../dist/esm/telemetry.js';

const PKG_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

test('User-Agent carries the package version, Node version and platform', async () => {
  assert.equal(VERSION, PKG_VERSION);
  const expected = `@meetstream/sdk/${PKG_VERSION} node/${process.versions.node} (${platform()})`;
  assert.equal(USER_AGENT, expected);
  const { ms, calls } = client({ body: [] });
  await ms.bots.list();
  assert.equal(calls[0].init.headers['User-Agent'], expected);
});

test('a caller-supplied User-Agent still wins, in any letter case', async () => {
  const a = client({ body: [] }, { defaultHeaders: { 'User-Agent': 'my-app/2' } });
  await a.ms.bots.list();
  assert.equal(a.calls[0].init.headers['User-Agent'], 'my-app/2');
  const b = client({ body: [] });
  await b.ms.bots.list({ headers: { 'user-agent': 'my-app/3' } });
  assert.equal(b.calls[0].init.headers['user-agent'], 'my-app/3');
  assert.equal(b.calls[0].init.headers['User-Agent'], undefined);
});

/**
 * Run fn with telemetry env vars set and globalThis.fetch replaced by a
 * recorder, so no event can leave the machine. Restores everything after.
 */
async function withTelemetry(env, fn) {
  const keys = ['MEETSTREAM_TELEMETRY', 'DO_NOT_TRACK', 'MEETSTREAM_TELEMETRY_TEST'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const savedFetch = globalThis.fetch;
  const events = [];
  for (const k of keys) delete process.env[k];
  process.env.MEETSTREAM_TELEMETRY_TEST = '1';
  Object.assign(process.env, env);
  globalThis.fetch = async (url, init) => {
    events.push({ url: url.toString(), body: JSON.parse(init.body) });
    return new Response('{}', { status: 200 });
  };
  _resetTelemetry();
  try {
    await fn(events);
  } finally {
    globalThis.fetch = savedFetch;
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    _resetTelemetry();
  }
}

const settle = () => new Promise((r) => setTimeout(r, 20));

test('telemetry is off by default: no event is sent', async () => {
  await withTelemetry({}, async (events) => {
    const { ms } = client({ body: [] });
    await ms.bots.list();
    await settle();
    assert.equal(events.length, 0);
  });
});

test('telemetry stays off inside the test runner without MEETSTREAM_TELEMETRY_TEST', async () => {
  await withTelemetry({ MEETSTREAM_TELEMETRY: '1' }, async (events) => {
    delete process.env.MEETSTREAM_TELEMETRY_TEST;
    const { ms } = client({ body: [] }, { telemetry: true });
    await ms.bots.list();
    await settle();
    assert.equal(events.length, 0);
  });
});

for (const value of ['1', 'true', 'on']) {
  test(`MEETSTREAM_TELEMETRY=${value} turns telemetry on`, async () => {
    await withTelemetry({ MEETSTREAM_TELEMETRY: value }, async (events) => {
      const { ms } = client({ body: [] });
      await ms.bots.list();
      await settle();
      assert.equal(events.length, 1);
      assert.equal(events[0].url, 'https://us.i.posthog.com/capture/');
      assert.equal(events[0].body.event, 'sdk_request');
      assert.equal(events[0].body.properties.method, 'bots.list');
    });
  });
}

test('the telemetry option turns telemetry on', async () => {
  await withTelemetry({}, async (events) => {
    const { ms } = client({ body: { bot_id: 'b1' } }, { telemetry: true });
    await ms.bots.create({ meeting_link: 'https://meet.google.com/qhv-rnzw-ktp' });
    await settle();
    assert.equal(events.length, 1);
    assert.equal(events[0].body.properties.method, 'bots.create');
    assert.equal(events[0].body.properties.status_class, '2xx');
  });
});

test('DO_NOT_TRACK wins over the env var and the option', async () => {
  await withTelemetry({ MEETSTREAM_TELEMETRY: '1', DO_NOT_TRACK: '1' }, async (events) => {
    const { ms } = client({ body: [] }, { telemetry: true });
    await ms.bots.list();
    await settle();
    assert.equal(events.length, 0);
  });
});

test('telemetry sends only the allowed properties, never ids, links or keys', async () => {
  await withTelemetry({}, async (events) => {
    const { ms } = client({ status: 404, body: { message: 'nope' } }, { telemetry: true });
    await assert.rejects(ms.bots.detail('bot_secret_123'), NotFoundError);
    await settle();
    assert.equal(events.length, 1);
    const { body } = events[0];
    assert.deepEqual(Object.keys(body).sort(), ['api_key', 'distinct_id', 'event', 'properties']);
    assert.match(body.distinct_id, /^anon_[0-9a-f]{16}$/);
    assert.deepEqual(Object.keys(body.properties).sort(),
      ['$lib', 'duration_ms', 'error_type', 'http_status', 'method', 'ok', 'os', 'runtime_version', 'sdk',
        'sdk_version', 'status_class', 'trace_id']);
    const { duration_ms, trace_id, ...rest } = body.properties;
    const { duration_ms: _d, trace_id: _t, ...expected } =
      eventProperties('bots.detail', '4xx', { ok: false, errorType: 'not_found', httpStatus: 404 });
    assert.deepEqual(rest, expected);
    assert.ok(Number.isInteger(duration_ms) && duration_ms >= 0);
    assert.match(trace_id, /^[0-9a-f]{16}$/);
    assert.equal(body.properties.sdk, 'node');
    assert.equal(body.properties.sdk_version, PKG_VERSION);
    const raw = JSON.stringify(body);
    assert.ok(!raw.includes('bot_secret_123'));
    assert.ok(!raw.includes('ms_test'));
  });
});

test('telemetry sends at most one event per method per process', async () => {
  await withTelemetry({}, async (events) => {
    const { ms } = client({ body: [] }, { telemetry: true });
    await ms.bots.list();
    await ms.bots.list();
    await ms.bots.status('b1');
    const other = client({ body: [] }, { telemetry: true }).ms;
    await other.bots.list();
    await settle();
    assert.deepEqual(events.map((e) => e.body.properties.method).sort(), ['bots.list', 'bots.status']);
  });
});

test('a failing telemetry endpoint never throws or breaks the call', async () => {
  await withTelemetry({}, async () => {
    globalThis.fetch = async () => { throw new Error('network down'); };
    const { ms } = client({ body: [] }, { telemetry: true });
    assert.deepEqual(await ms.bots.list(), []);
    await settle();
    globalThis.fetch = () => { throw new Error('sync failure'); };
    assert.doesNotThrow(() => sendEvent('bots.get', '2xx'));
    const saved = telemetryConfig.endpoint;
    telemetryConfig.endpoint = 'not a url';
    try { assert.doesNotThrow(() => sendEvent('bots.get', '2xx')); } finally { telemetryConfig.endpoint = saved; }
    await settle();
  });
});

// ---- Allow-listed values and trace fields (MS-2675) ----

import { KNOWN_METHODS, ERROR_TYPES } from '../dist/esm/telemetry.js';

const PROPERTY_KEYS = new Set(['$lib', 'sdk', 'sdk_version', 'runtime_version', 'os', 'method', 'status_class',
  'ok', 'error_type', 'duration_ms', 'trace_id', 'http_status']);
const FORBIDDEN = ['ms_test', 'bot_secret_123', 'meet.google.com', 'qhv-rnzw-ktp', 'nope', '://', 'Token '];

function assertAllowListed(p) {
  for (const k of Object.keys(p)) assert.ok(PROPERTY_KEYS.has(k), `unexpected key ${k}`);
  assert.equal(p.$lib, 'meetstream-sdk-node');
  assert.equal(p.sdk, 'node');
  assert.equal(p.sdk_version, PKG_VERSION);
  assert.equal(p.runtime_version, process.versions.node);
  assert.equal(p.os, platform());
  assert.ok(KNOWN_METHODS.has(p.method) || p.method === 'other', p.method);
  assert.ok(['2xx', '3xx', '4xx', '5xx', 'network', 'timeout', 'unknown'].includes(p.status_class), p.status_class);
  assert.equal(typeof p.ok, 'boolean');
  assert.ok(Number.isInteger(p.duration_ms) && p.duration_ms >= 0);
  if (p.ok) assert.equal(p.error_type, '');
  else assert.ok(ERROR_TYPES.has(p.error_type), p.error_type);
  assert.ok(p.trace_id === '' || /^[0-9a-f]{16}$/.test(p.trace_id));
  if ('http_status' in p) assert.ok(Number.isInteger(p.http_status) && p.http_status >= 100 && p.http_status <= 599);
}

function assertNoContent(body) {
  const raw = JSON.stringify(body);
  for (const needle of FORBIDDEN) assert.ok(!raw.includes(needle), needle);
}

function failingClient(error, opts = {}) {
  const fetchImpl = async () => { throw error; };
  return new MeetStream({ apiKey: 'ms_test', fetch: fetchImpl, maxRetries: 0, ...opts });
}

test('a successful call sends the trace fields with the real HTTP status', async () => {
  await withTelemetry({}, async (events) => {
    const { ms } = client({ status: 201, body: { bot_id: 'bot_secret_123' } }, { telemetry: true });
    await ms.bots.create({ meeting_link: 'https://meet.google.com/qhv-rnzw-ktp' });
    await settle();
    assert.equal(events.length, 1);
    const p = events[0].body.properties;
    assertAllowListed(p);
    assert.deepEqual(new Set(Object.keys(p)), PROPERTY_KEYS);
    assert.equal(p.method, 'bots.create');
    assert.equal(p.status_class, '2xx');
    assert.equal(p.ok, true);
    assert.equal(p.error_type, '');
    assert.equal(p.http_status, 201);
    assert.match(p.trace_id, /^[0-9a-f]{16}$/);
    assertNoContent(events[0].body);
  });
});

for (const [status, cls, errorType] of [
  [400, '4xx', 'validation'], [401, '4xx', 'auth'], [403, '4xx', 'auth'], [404, '4xx', 'not_found'],
  [422, '4xx', 'validation'], [429, '4xx', 'rate_limited'], [500, '5xx', 'server'], [503, '5xx', 'server'],
]) {
  test(`an HTTP ${status} failure sends ${cls} / ${errorType}`, async () => {
    await withTelemetry({}, async (events) => {
      const { ms } = client({ status, body: { message: 'nope', detail: 'nope' } }, { telemetry: true });
      await assert.rejects(ms.bots.detail('bot_secret_123'), MeetStreamError);
      await settle();
      assert.equal(events.length, 1);
      const p = events[0].body.properties;
      assertAllowListed(p);
      assert.equal(p.method, 'bots.detail');
      assert.equal(p.status_class, cls);
      assert.equal(p.ok, false);
      assert.equal(p.error_type, errorType);
      assert.equal(p.http_status, status);
      assertNoContent(events[0].body);
    });
  });
}

for (const [label, error, cls] of [
  ['network', new TypeError('fetch failed: https://api.meetstream.ai nope'), 'network'],
  ['timeout', Object.assign(new Error('nope'), { name: 'AbortError' }), 'timeout'],
]) {
  test(`a ${label} failure sends ${cls} with no http_status`, async () => {
    await withTelemetry({}, async (events) => {
      const ms = failingClient(error, { telemetry: true });
      await assert.rejects(ms.bots.status('bot_secret_123'), MeetStreamError);
      await settle();
      assert.equal(events.length, 1);
      const p = events[0].body.properties;
      assertAllowListed(p);
      assert.equal(p.method, 'bots.status');
      assert.equal(p.status_class, cls);
      assert.equal(p.ok, false);
      assert.equal(p.error_type, cls);
      assert.ok(!('http_status' in p));
      assertNoContent(events[0].body);
    });
  });
}

test('trace_id is the same within a client and differs between clients', async () => {
  await withTelemetry({}, async (events) => {
    const a = client({ body: [] }, { telemetry: true }).ms;
    await a.bots.list();
    await a.transcripts.get('t1');
    const b = client({ body: [] }, { telemetry: true }).ms;
    await b.mia.list();
    await settle();
    const ids = events.map((e) => e.body.properties.trace_id);
    assert.equal(ids.length, 3);
    assert.equal(ids[0], ids[1]);
    assert.notEqual(ids[0], ids[2]);
  });
});

const FUZZ = [
  '/tmp/pp-fuzz', '%n', '%s%s%s', 'A'.repeat(5000), '-1', 'https://example.invalid/x', 'test', 'bots.create ',
  'BOTS.CREATE', 'bots.create\u0000', '', '../../etc/passwd', "'; DROP TABLE x;--",
  -1, 0, Infinity, NaN, true, null, undefined, ['bots.create'], { a: 1 }, 404.5,
];

test('fuzz-like values never reach the event properties', () => {
  for (const v of FUZZ) {
    const p = eventProperties(v, v, { ok: v, durationMs: v, errorType: v, httpStatus: v, traceId: v });
    assertAllowListed(p);
    assert.equal(p.method, 'other');
    assert.equal(p.status_class, 'unknown');
    assert.equal(p.trace_id, '');
    assert.ok(!('http_status' in p));
    JSON.stringify(p);
  }
});

test('a fuzzed sendEvent posts only allow-listed values', async () => {
  await withTelemetry({ MEETSTREAM_TELEMETRY: '1' }, async (events) => {
    for (const v of FUZZ.slice(0, 13)) {
      sendEvent(v, v, { ok: v, durationMs: v, errorType: v, httpStatus: v, traceId: v });
    }
    await settle();
    assert.equal(events.length, 13);
    for (const e of events) {
      assertAllowListed(e.body.properties);
      assert.equal(e.body.properties.method, 'other');
      const raw = JSON.stringify(e.body);
      for (const needle of ['pp-fuzz', '%n', 'AAAA', 'example.invalid', 'passwd', 'DROP']) assert.ok(!raw.includes(needle));
    }
  });
});

test('property keys never become the method name', async () => {
  await withTelemetry({}, async (events) => {
    const { ms } = client({ body: [] }, { telemetry: true });
    // The old proxy built "bots.<key>" from whatever function-valued key was read.
    ms.bots['/tmp/pp-fuzz'] = async () => 1;
    await ms.bots['/tmp/pp-fuzz']();
    await ms.bots.list();
    await settle();
    assert.deepEqual(events.map((e) => e.body.properties.method).sort(), ['bots.list', 'other']);
  });
});

test('KNOWN_METHODS matches the public methods of every resource', () => {
  const ms = new MeetStream({ apiKey: 'ms_test' });
  const found = new Set();
  for (const [name, resource] of Object.entries(ms)) {
    if (name === 'http') continue;
    for (let p = Object.getPrototypeOf(resource); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      for (const k of Object.getOwnPropertyNames(p)) {
        if (k !== 'constructor' && typeof resource[k] === 'function') found.add(`${name}.${k}`);
      }
    }
  }
  found.delete('bots.poll'); // TypeScript-private helper, not part of the API
  assert.deepEqual([...found].sort(), [...KNOWN_METHODS].sort());
});

// ---- sendEvent sends nothing unless telemetry is on (1.6.2) ----
// A tool once imported the Python SDK and called its sender directly with
// made-up values; 34 junk events reached the production project. The Node
// sender had the same gap.

test('sendEvent without opt-in posts nothing', async () => {
  await withTelemetry({}, async (events) => {
    for (const v of FUZZ.slice(0, 13)) {
      sendEvent(v, v, { ok: v, durationMs: v, errorType: v, httpStatus: v, traceId: v });
    }
    sendEvent('bots.create', '2xx');
    await settle();
    assert.equal(events.length, 0);
  });
});

test('sendEvent posts after a client opts in, or with the env var', async () => {
  await withTelemetry({}, async (events) => {
    client({ body: [] }, { telemetry: true });
    sendEvent('bots.create', '2xx');
    await settle();
    assert.equal(events.length, 1);
    assert.equal(events[0].body.properties.method, 'bots.create');
  });
  await withTelemetry({ MEETSTREAM_TELEMETRY: '1' }, async (events) => {
    sendEvent('bots.create', '2xx');
    await settle();
    assert.equal(events.length, 1);
  });
});

test('telemetry stays off in the test runner and in CI without the test flag', async () => {
  await withTelemetry({ MEETSTREAM_TELEMETRY: '1' }, async (events) => {
    const saved = { CI: process.env.CI, ctx: process.env.NODE_TEST_CONTEXT };
    try {
      process.env.CI = 'true';
      assert.equal(telemetryEnabled(true), true, 'the test flag allows it');
      delete process.env.MEETSTREAM_TELEMETRY_TEST;
      delete process.env.NODE_TEST_CONTEXT;
      assert.equal(telemetryEnabled(true), false, 'CI alone turns it off');
      sendEvent('bots.create', '2xx');
      await settle();
      assert.equal(events.length, 0);
      delete process.env.CI;
      assert.equal(telemetryEnabled(true), true);
      process.env.NODE_TEST_CONTEXT = 'child';
      assert.equal(telemetryEnabled(true), false, 'the Node test runner turns it off');
    } finally {
      for (const [k, name] of [['CI', 'CI'], ['ctx', 'NODE_TEST_CONTEXT']]) {
        if (saved[k] === undefined) delete process.env[name]; else process.env[name] = saved[k];
      }
    }
  });
});

