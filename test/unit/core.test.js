import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { AudioBuffer, BYTES_PER_MS, pcmDurationMs, pcmToWav, parseRate, rmsLevel } from '../../src/lib/audio.js';
import { sign, unsign, parseCookies, ownerFromCookieHeader, isUuid, COOKIE } from '../../src/identity.js';
import { buildSetup, parseDuration, GeminiLiveClient } from '../../src/services/gemini-live.js';
import { cleanModelText, STYLES } from '../../src/services/gemini-text.js';
import { loadConfig } from '../../src/config.js';
import { StartSchema } from '../../src/realtime/session.js';
import { speech, silence } from '../helpers/mock-gemini.js';

describe('audio', () => {
  test('16 kHz PCM16 = 32 bytes/ms', () => assert.equal(BYTES_PER_MS, 32));
  test('pcmDurationMs', () => {
    assert.equal(pcmDurationMs(32000), 1000);
    assert.equal(pcmDurationMs(0), 0);
    assert.equal(pcmDurationMs(48000, 24000), 1000);
  });
  test('rmsLevel: silence is 0, tone is ~amp/√2', () => {
    assert.equal(rmsLevel(silence(50)), 0);
    assert.ok(Math.abs(rmsLevel(speech(100, 0.5)) - 0.5 / Math.SQRT2) < 0.01);
    assert.equal(rmsLevel(Buffer.alloc(0)), 0);
  });
  test('AudioBuffer drops oldest chunks beyond its window and tracks overflow', () => {
    const b = new AudioBuffer(100); // 3200 bytes
    for (let i = 0; i < 5; i++) b.push(Buffer.alloc(1600, i));
    assert.equal(b.bytes, 3200);
    assert.equal(b.chunks[0][0], 3);
    assert.equal(b.dropped, 4800);
    assert.equal(b.complete, false);
    assert.equal(b.durationMs, 100);
    b.clear();
    assert.equal(b.complete, true);
    assert.equal(b.bytes, 0);
  });
  test('AudioBuffer.drain empties and returns chunks in order', () => {
    const b = new AudioBuffer(1000);
    b.push(Buffer.from([1, 2]));
    b.push(Buffer.from([3, 4]));
    assert.deepEqual(b.drain().map((c) => [...c]), [[1, 2], [3, 4]]);
    assert.equal(b.bytes, 0);
  });
  test('pcmToWav writes a valid RIFF/WAVE header', () => {
    const w = pcmToWav(Buffer.alloc(100), 22050);
    assert.equal(w.length, 144);
    assert.equal(w.toString('ascii', 0, 4), 'RIFF');
    assert.equal(w.readUInt32LE(4), 136);
    assert.equal(w.readUInt32LE(24), 22050);
    assert.equal(w.readUInt16LE(34), 16);
    assert.equal(w.readUInt32LE(40), 100);
  });
  test('parseRate', () => {
    assert.equal(parseRate('audio/L16;codec=pcm;rate=24000'), 24000);
    assert.equal(parseRate('audio/pcm'), 24000);
    assert.equal(parseRate(undefined, 16000), 16000);
  });
});

describe('identity (signed workspace cookies)', () => {
  const id = '3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e';
  test('sign/unsign roundtrip', () => assert.equal(unsign(sign(id, 's'), 's'), id));
  test('wrong secret fails', () => assert.equal(unsign(sign(id, 's'), 't'), null));
  test('tampered value fails', () => assert.equal(unsign(sign(id, 's').replace('3f', '4f'), 's'), null));
  test('garbage inputs fail safely', () => {
    for (const v of [undefined, null, '', 'nodot', '.x', 'a.b.c']) assert.equal(unsign(v, 's'), null);
  });
  test('parseCookies handles encoding, spacing and duplicates', () => {
    assert.deepEqual(parseCookies('a=1; b=%20x ; a=2;bad'), { a: '1', b: ' x' });
    assert.deepEqual(parseCookies(''), {});
    assert.deepEqual(parseCookies('c=%E0%A4'), { c: '%E0%A4' });
  });
  test('ownerFromCookieHeader validates the uuid inside the signature', () => {
    assert.equal(ownerFromCookieHeader(`${COOKIE}=${encodeURIComponent(sign(id, 's'))}`, 's'), id);
    assert.equal(ownerFromCookieHeader(`${COOKIE}=${sign('not-a-uuid', 's')}`, 's'), null);
    assert.equal(ownerFromCookieHeader('', 's'), null);
  });
  test('isUuid', () => {
    assert.equal(isUuid(id), true);
    assert.equal(isUuid('1234'), false);
    assert.equal(isUuid(5), false);
  });
});

describe('Gemini Live setup message', () => {
  test('defaults: auto language detection, verbatim, TEXT modality', () => {
    assert.deepEqual(buildSetup({ model: 'gemini-3.5-transcribe-live' }), {
      setup: {
        model: 'models/gemini-3.5-transcribe-live',
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription: { languageCodes: [], mode: 'VERBATIM' },
      },
    });
  });
  test('does not double-prefix models/', () => assert.equal(buildSetup({ model: 'models/x' }).setup.model, 'models/x'));
  test('custom vocabulary only when present', () => {
    assert.equal(buildSetup({ model: 'm', customVocabulary: [] }).setup.inputAudioTranscription.customVocabulary, undefined);
    assert.deepEqual(buildSetup({ model: 'm', customVocabulary: ['UPI'] }).setup.inputAudioTranscription.customVocabulary, ['UPI']);
  });
  test('manual VAD', () => assert.equal(buildSetup({ model: 'm', manualVad: true }).setup.realtimeInputConfig.automaticActivityDetection.disabled, true));
  test('parseDuration', () => {
    assert.equal(parseDuration('12.5s'), 12500);
    assert.equal(parseDuration('3'), 3000);
    assert.equal(parseDuration({ seconds: 2, nanos: 500000000 }), 2500);
    assert.equal(parseDuration(1.5), 1500);
    assert.equal(parseDuration(null), null);
    assert.equal(parseDuration('soon'), null);
  });
  test('client emits interim/final/goaway/turnComplete from server messages', () => {
    const c = new GeminiLiveClient({ url: 'ws://x', apiKey: 'k', model: 'm' });
    const ev = [];
    c.on('interim', (t) => ev.push(['interim', t]));
    c.on('final', (f) => ev.push(['final', f]));
    c.on('goaway', (ms) => ev.push(['goaway', ms]));
    c.on('turnComplete', () => ev.push(['turn']));
    c.handle({ serverContent: { interimInputTranscription: { text: 'he' } } });
    c.handle({ serverContent: { inputTranscription: { text: 'hello', languageCode: 'en-US' } } });
    c.handle({ serverContent: { inputTranscription: { text: '' } } });
    c.handle({ serverContent: { turnComplete: true } });
    c.handle({ goAway: { timeLeft: '10s' } });
    c.handle({ serverContent: { modelTurn: { parts: [{ text: 'ignored' }] } } });
    assert.deepEqual(ev, [['interim', 'he'], ['final', { text: 'hello', languageCode: 'en-US' }], ['turn'], ['goaway', 10000]]);
  });
  test('send* are no-ops before the socket is open', () => {
    const c = new GeminiLiveClient({ url: 'ws://x', apiKey: 'k', model: 'm' });
    assert.equal(c.sendAudio(Buffer.alloc(2)), false);
    assert.equal(c.audioStreamEnd(), false);
    assert.equal(c.bytesSent, 0);
  });
});

describe('Gemini text helpers', () => {
  test('cleanModelText strips fences and tags', () => {
    assert.equal(cleanModelText('```text\nhello\n```'), 'hello');
    assert.equal(cleanModelText('<transcript>\nhi\n</transcript>'), 'hi');
    assert.equal(cleanModelText('  plain  '), 'plain');
    assert.equal(cleanModelText(undefined), '');
  });
  test('every style has a label and a prompt', () => {
    for (const [id, st] of Object.entries(STYLES)) {
      assert.ok(st.label, id);
      assert.ok(st.prompt.length > 20, id);
    }
  });
  test('script-preserving styles instruct not to translate', () => {
    for (const id of ['clean', 'roman', 'devanagari']) assert.match(STYLES[id].prompt, /not translate/i);
  });
});

describe('config', () => {
  test('defaults use the dedicated Gemini transcription model', () => {
    const c = loadConfig({});
    assert.equal(c.gemini.liveModel, 'gemini-3.5-transcribe-live');
    assert.equal(c.port, 3000);
    assert.equal(c.realtime.rotateAfterMs, 540000);
  });
  test('env overrides and list parsing', () => {
    const c = loadConfig({ PORT: '8080', ALLOWED_ORIGINS: 'https://a.com, https://b.com', DATABASE_SSL: 'true' });
    assert.equal(c.port, 8080);
    assert.deepEqual(c.allowedOrigins, ['https://a.com', 'https://b.com']);
    assert.equal(c.databaseSsl, true);
  });
  test('production without SESSION_SECRET gets a random ephemeral secret (flagged)', () => {
    const a = loadConfig({ NODE_ENV: 'production' });
    const b = loadConfig({ NODE_ENV: 'production' });
    assert.equal(a.sessionSecretEphemeral, true);
    assert.notEqual(a.sessionSecret, b.sessionSecret);
  });
  test('invalid numbers fall back to defaults', () => assert.equal(loadConfig({ PORT: 'abc' }).port, 3000));
});

describe('start message schema', () => {
  test('fills defaults', () => {
    assert.deepEqual(StartSchema.parse({ type: 'start' }), {
      type: 'start',
      languages: [],
      mode: 'VERBATIM',
      vad: 'auto',
      vocabulary: [],
      useSavedVocabulary: true,
      save: true,
    });
  });
  test('accepts BCP-47 codes incl. script subtags', () => {
    assert.ok(StartSchema.safeParse({ type: 'start', languages: ['hi-IN', 'cmn-Hans-CN', 'en'] }).success);
  });
  test('trims vocabulary entries', () => assert.deepEqual(StartSchema.parse({ type: 'start', vocabulary: ['  UPI '] }).vocabulary, ['UPI']));
});
