// Real-time multilingual dictation use cases (Hindi, English, code-mixed Hinglish & more).
// Each case is a full live session: stream audio → live interims → finals → saved in Postgres.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, stream, utterance } from '../helpers/harness.js';

let s;
before(async () => (s = await startStack()));
after(async () => s.close());
beforeEach(() => s.closeClients());

// [name, utterances (as Gemini would transcribe them), languageCode reported by Gemini, expected languages ⊇]
const CASES = [
  ['pure English', ['Please schedule the meeting for tomorrow morning.'], 'en-IN', ['en']],
  ['pure Hindi (Devanagari)', ['कल सुबह मीटिंग रख दो।'], 'hi-IN', ['hi']],
  ['Hinglish mixed script', ['कल की meeting को postpone कर दो please'], 'hi-IN', ['hi', 'en']],
  ['Hinglish Roman script', ['yaar kal ki meeting ko postpone kar do'], 'hi-IN', ['hi-Latn', 'en']],
  ['English sentence with Hindi phrase', ['The report is ready, bas ek baar check kar lo'], 'en-IN', ['en']],
  ['Hindi sentence with English nouns', ['मेरा laptop charge नहीं हो रहा'], 'hi-IN', ['hi', 'en']],
  ['code-switch mid sentence', ['I was thinking कि हम weekend पर Goa चलें'], 'hi-IN', ['hi', 'en']],
  ['numbers & currency (Hindi)', ['मुझे ₹500 का recharge करना है'], 'hi-IN', ['hi']],
  ['dates & times (Hinglish)', ['meeting 3:30 PM पर है, 26 November को'], 'hi-IN', ['hi', 'en']],
  ['email dictation', ['send an email to rahul at gmail dot com'], 'en-IN', ['en']],
  ['tech jargon', ['Kubernetes cluster का deployment fail हो गया'], 'hi-IN', ['hi', 'en']],
  ['question form', ['क्या तुमने आज का standup attend किया?'], 'hi-IN', ['hi', 'en']],
  ['exclamation', ['वाह! What a match yaar!'], 'hi-IN', ['hi', 'en']],
  ['two utterances, two languages', ['Good morning everyone.', 'आज का agenda शुरू करते हैं।'], ['en-IN', 'hi-IN'], ['en', 'hi']],
  ['three utterances alternating', ['Hello.', 'नमस्ते।', 'How are you?'], ['en-IN', 'hi-IN', 'en-IN'], ['en', 'hi']],
  ['long Hindi paragraph', ['भारत एक विशाल देश है जिसमें अनेक भाषाएँ बोली जाती हैं और हर राज्य की अपनी संस्कृति है'], 'hi-IN', ['hi']],
  ['long English paragraph', ['Real-time transcription needs low latency, robust reconnection and careful buffering so that no words are lost'], 'en-US', ['en']],
  ['Marathi', ['मी उद्या ऑफिसला येणार नाही'], 'mr-IN', ['hi']], // Devanagari script
  ['Bengali', ['আমি কাল অফিসে আসব না'], 'bn-IN', ['bn']],
  ['Tamil', ['நான் நாளை அலுவலகத்திற்கு வரமாட்டேன்'], 'ta-IN', ['ta']],
  ['Telugu', ['నేను రేపు ఆఫీసుకు రాను'], 'te-IN', ['te']],
  ['Gujarati', ['હું કાલે ઓફિસ નહીં આવું'], 'gu-IN', ['gu']],
  ['Punjabi', ['ਮੈਂ ਕੱਲ੍ਹ ਦਫ਼ਤਰ ਨਹੀਂ ਆਵਾਂਗਾ'], 'pa-IN', ['pa']],
  ['Kannada', ['ನಾನು ನಾಳೆ ಕಚೇರಿಗೆ ಬರುವುದಿಲ್ಲ'], 'kn-IN', ['kn']],
  ['Malayalam', ['ഞാൻ നാളെ ഓഫീസിൽ വരില്ല'], 'ml-IN', ['ml']],
  ['Urdu', ['میں کل دفتر نہیں آؤں گا'], 'ur-IN', ['ur']],
  ['Tamil-English mix (Tanglish)', ['இன்னைக்கு meeting cancel ஆச்சு'], 'ta-IN', ['ta', 'en']],
  ['Spanish', ['Necesito reservar una mesa para dos'], 'es-US', ['en']], // Latin script
  ['Japanese', ['明日の会議を延期してください'], 'ja-JP', ['ja']], // kana-dominant
  ['Russian', ['Пожалуйста перенесите встречу'], 'ru-RU', ['ru']],
  ['Hindi with English acronyms', ['GST और PAN card की details भेज दो'], 'hi-IN', ['hi', 'en']],
  ['self-correction (verbatim keeps it)', ['meet at 5, no no, 6 baje'], 'hi-IN', ['en']],
  ['filler words Hinglish', ['umm matlab basically haan wo kaam ho gaya'], 'hi-IN', ['hi-Latn', 'en']],
  ['brand names', ['Zomato से biryani order करो, Paytm से pay करना'], 'hi-IN', ['hi', 'en']],
  ['address dictation', ['Flat 302, Sector 15, नोएडा 201301'], 'hi-IN', ['en', 'hi']],
];

describe('multilingual live dictation use cases', () => {
  for (const [name, script, lang, expectLangs] of CASES) {
    test(`${name}`, async () => {
      s.mock.setBehavior({
        script,
        ...(Array.isArray(lang) ? { languageCodes: lang } : { languageCode: lang }),
        msPerWord: 60,
      });
      const cookie = await s.workspace();
      const c = await s.client(cookie);
      const interims = [];
      c.on('interim', (m) => interims.push(m.text));
      await c.start();
      for (const u of script) await stream(c, utterance(u.split(/\s+/).length, 60, 450));
      const r = await c.stop();

      const expected = script.join(' ');
      assert.equal(r.transcription.text, expected, 'final transcript is exact (unicode preserved)');
      assert.ok(interims.length >= script.length, 'live interim captions were streamed');
      assert.equal(r.saved, true);
      for (const l of expectLangs) assert.ok(r.transcription.languages.includes(l), `languages ${r.transcription.languages} ⊇ ${l}`);
      const segLangs = r.transcription.segments.map((x) => x.language);
      const want = (Array.isArray(lang) ? lang : [lang]).map((x) => x.split('-')[0]);
      assert.deepEqual(segLangs, Array.isArray(lang) ? want : script.map(() => want[0]), 'per-segment language from Gemini');

      // Round-trip through Postgres preserves the exact unicode text & searchability
      const q = script[0].split(/\s+/).find((w) => w.length > 2) || script[0];
      const found = await s.api(cookie, 'GET', `/api/transcriptions?q=${encodeURIComponent(q)}`);
      assert.equal(found.body.total, 1, `searchable by "${q}"`);
      assert.equal(found.body.items[0].text, expected);
    });
  }
});

test('SMART mode cleanup output from Gemini is stored as-is', async () => {
  s.mock.setBehavior({ script: ['umm so basically meet at six'], finalTransform: () => 'Meet at 6.', msPerWord: 60 });
  const c = await s.client();
  await c.start({ mode: 'SMART' });
  await stream(c, utterance(6, 60, 450));
  const r = await c.stop();
  assert.equal(r.transcription.text, 'Meet at 6.');
});

test('language detection falls back to script analysis when Gemini sends no languageCode', async () => {
  s.mock.setBehavior({ script: ['नमस्ते दुनिया'], msPerWord: 60 });
  const c = await s.client();
  await c.start();
  await stream(c, utterance(2, 60, 450));
  const r = await c.stop();
  assert.equal(r.transcription.segments[0].language, 'hi');
});
