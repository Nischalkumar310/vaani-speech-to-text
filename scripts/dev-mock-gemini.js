// Local development only: stand-ins for Gemini so the full UI can be exercised
// without an API key. Run `npm run dev:mock`, then start the app with the printed env.
//  • ws://…/BidiGenerateContent   — Gemini Live transcription (scripted Hinglish speech)
//  • http://…/models/*:generateContent — styles + fluency assessment (derived from the transcript)
import http from 'node:http';
import { MockGemini } from '../test/helpers/mock-gemini.js';
import { heuristicInsights } from '../src/services/insights.js';

const SENTENCES = [
  'नमस्ते दोस्तों, आज हम अपने नए product roadmap के बारे में बात करेंगे।',
  'First, the mobile app launch is planned for next month, and onboarding will be much simpler.',
  'उसके बाद हम pricing पर बात करेंगे, theek hai?',
  'Please share your feedback by Friday evening so we can finalise everything.',
];
const port = Number(process.env.MOCK_PORT || 8765);
const mock = await new MockGemini({ apiKey: 'dev-key' }).start({ port });
mock.setBehavior(() => ({
  script: Array.from({ length: 40 }, (_, i) => SENTENCES[i % SENTENCES.length]),
  languageCodes: Array.from({ length: 40 }, (_, i) => (i % 2 ? 'en-IN' : 'hi-IN')),
  msPerWord: 200,
  vadSilenceMs: 500,
}));

const textPort = port + 1;
http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = JSON.parse(body || '{}');
      const prompt = json.contents?.[0]?.parts?.[0]?.text || '';
      const transcript = (prompt.split('<transcript>\n')[1] || '').split('\n</transcript>')[0];
      let text;
      if (json.generationConfig?.responseSchema) {
        const h = heuristicInsights({ text: transcript, durationMs: transcript.split(/\s+/).length * 400 });
        const hasAudio = json.contents[0].parts.some((p) => p.inlineData);
        text = JSON.stringify({
          summary: 'A confident bilingual speaker who moves between Hindi and English at natural phrase boundaries.',
          codeSwitching: 'Switches are purposeful — English for technical terms, Hindi for framing and rapport.',
          languages: h.languages
            .filter((l) => l.enough)
            .map((l) => ({
              code: l.code,
              level: l.code === 'hi' ? 'Native-like' : 'Fluent',
              cefr: l.code === 'hi' ? 'C2' : 'C1',
              score: l.code === 'hi' ? 92 : 81,
              confidence: hasAudio ? 'high' : 'medium',
              pronunciation: l.code === 'hi' ? 'Clear retroflex consonants and natural sentence melody.' : 'Clear and intelligible; slight Indian-English rhythm.',
              fluency: 'Few hesitations; ideas flow in complete phrases.',
              grammar: l.code === 'hi' ? 'Accurate postpositions and verb agreement.' : 'Accurate; occasional article drops.',
              strengths: l.code === 'hi' ? ['Natural rhythm and intonation', 'Confident delivery'] : ['Good professional vocabulary', 'Steady pace'],
              tips: l.code === 'hi' ? ['Try a full sentence without English nouns for range'] : ['Vary intonation at sentence ends', 'Use linking words like “however”, “meanwhile”'],
            })),
        });
      } else text = `${transcript}\n\n— restyled by the dev mock`;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }));
    });
  })
  .listen(textPort);

console.log(
  `Mock Gemini ready.\nStart the app with:\n  GEMINI_API_KEY=dev-key GEMINI_LIVE_URL=${mock.url} GEMINI_API_BASE=http://127.0.0.1:${textPort}/v1beta npm run dev`,
);
