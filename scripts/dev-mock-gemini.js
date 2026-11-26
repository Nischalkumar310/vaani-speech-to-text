// Local development only: a stand-in for Gemini Live so the full UI can be exercised
// without an API key. Run `npm run dev:mock`, then start the app with the printed env.
import { MockGemini } from '../test/helpers/mock-gemini.js';

const SENTENCES = [
  'नमस्ते दोस्तों, aaj hum product roadmap discuss करेंगे।',
  'First, the mobile app launch is planned for next month.',
  'उसके बाद हम pricing पर बात करेंगे, theek hai?',
  'Please share your feedback by Friday evening.',
];
const port = Number(process.env.MOCK_PORT || 8765);
const mock = await new MockGemini({ apiKey: 'dev-key' }).start({ port });
mock.setBehavior(() => ({ script: Array.from({ length: 40 }, (_, i) => SENTENCES[i % SENTENCES.length]), msPerWord: 220, vadSilenceMs: 500 }));
console.log(`Mock Gemini Live listening.\nStart the app with:\n  GEMINI_API_KEY=dev-key GEMINI_LIVE_URL=${mock.url} npm run dev`);
