import { h, toast, copyText, confirmDialog } from '../ui.js';
import { api } from '../api.js';
import { settings, LANG_PRESETS } from '../settings.js';
import { Recorder } from '../recorder.js';
import { browserVoices, GEMINI_VOICES, speak } from '../tts.js';

export function createSettings({ getConfig, root, onWorkspaceChange }) {
  const field = (label, hint, ...ctl) => h('div.field', h('label', label, hint ? h('small', hint) : null), h('div.ctl', ...ctl));
  const toggle = (key) =>
    h('label.switch', h('input', { type: 'checkbox', checked: !!settings.get(key), on: { change: (e) => settings.set({ [key]: e.target.checked }) } }), h('span'));
  const select = (key, options, onChange) =>
    h(
      'select',
      { on: { change: (e) => (settings.set({ [key]: e.target.value }), onChange?.(e.target.value)) } },
      ...options.map(([v, l]) => h('option', { value: v, selected: String(settings.get(key)) === String(v) }, l)),
    );

  async function render() {
    const cfg = getConfig() || {};
    const s = settings.get();
    let ws = '';
    try {
      ws = (await api.session()).workspaceId;
    } catch {
      /* offline */
    }

    // --- dictation
    const langSel = h(
      'select',
      {
        on: {
          change: (e) => {
            const preset = LANG_PRESETS.find((p) => p.id === e.target.value);
            if (preset) settings.set({ langPreset: preset.id, languages: preset.codes });
            else settings.set({ langPreset: 'custom', languages: [e.target.value] });
          },
        },
      },
      h('optgroup', { label: 'Presets' }, ...LANG_PRESETS.map((p) => h('option', { value: p.id, selected: s.langPreset === p.id }, p.label))),
      h(
        'optgroup',
        { label: 'Single language' },
        ...(cfg.languages || []).filter((l) => l.code).map((l) => h('option', { value: l.code, selected: s.langPreset === 'custom' && s.languages[0] === l.code }, l.label)),
      ),
    );
    const devices = await Recorder.devices();
    const silence = h('input', { type: 'range', min: 300, max: 1500, step: 50, value: s.silenceMs, on: { input: (e) => ((silenceVal.textContent = `${e.target.value} ms`), settings.set({ silenceMs: Number(e.target.value) })) } });
    const silenceVal = h('span.mono', { style: { fontSize: '13px', color: 'var(--text-3)' } }, `${s.silenceMs} ms`);

    // --- vocabulary
    const vocabList = h('div.vocab');
    const vocabInput = h('input', { placeholder: 'e.g. Zomato, Aadhaar, Kubernetes — comma separated', style: { flex: 1, minWidth: '240px' } });
    const loadVocab = async () => {
      try {
        const { items } = await api.vocabulary();
        vocabList.replaceChildren(
          ...(items.length
            ? items.map((v) =>
                h('span.tag-chip', v.term, h('button', { 'aria-label': `Remove ${v.term}`, on: { click: async () => (await api.removeVocabulary(v.id), loadVocab()) } }, '×')),
              )
            : [h('small', { style: { color: 'var(--text-3)' } }, 'No custom words yet.')]),
        );
      } catch (err) {
        vocabList.replaceChildren(h('small', err.message));
      }
    };
    const addVocab = async () => {
      const terms = vocabInput.value.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
      if (!terms.length) return;
      try {
        const r = await api.addVocabulary(terms);
        vocabInput.value = '';
        toast(r.added.length ? `Added ${r.added.length} word${r.added.length > 1 ? 's' : ''}` : 'Already in your vocabulary');
        loadVocab();
      } catch (err) {
        toast(err.message, { error: true });
      }
    };
    vocabInput.addEventListener('keydown', (e) => e.key === 'Enter' && addVocab());
    loadVocab();

    // --- voice
    const providers = cfg.tts?.providers || ['browser'];
    const voiceSel = h('select');
    const fillVoices = () => {
      const p = settings.get('ttsProvider');
      let opts = [['', 'Automatic (matches the text)']];
      if (p === 'browser') {
        opts = opts.concat(
          browserVoices()
            .filter((v) => /^(hi|en|mr|bn|ta|te|gu|kn|ml|pa|ur)/i.test(v.lang))
            .sort((a, b) => a.lang.localeCompare(b.lang))
            .map((v) => [v.voiceURI, `${v.name} — ${v.lang}`]),
        );
      } else if (p === 'gemini') opts = opts.concat(GEMINI_VOICES.map((v) => [v, v]));
      else if (p === 'piper') opts = opts.concat([['hi_IN-pratham-medium', 'hi_IN · pratham'], ['hi_IN-priyamvada-medium', 'hi_IN · priyamvada'], ['en_US-lessac-medium', 'en_US · lessac']]);
      voiceSel.replaceChildren(...opts.map(([v, l]) => h('option', { value: v, selected: settings.get('ttsVoice') === v }, l)));
    };
    voiceSel.addEventListener('change', () => settings.set({ ttsVoice: voiceSel.value }));
    fillVoices();
    if ('speechSynthesis' in window) speechSynthesis.onvoiceschanged = fillVoices;
    const rate = h('input', { type: 'range', min: 0.6, max: 1.6, step: 0.1, value: s.ttsRate, on: { input: (e) => settings.set({ ttsRate: Number(e.target.value) }) } });

    // --- workspace
    const wsInput = h('input', { placeholder: 'Paste a workspace key', style: { flex: 1, minWidth: '260px' } });

    root.replaceChildren(
      h(
        'section.card',
        h('h2', 'Dictation'),
        h('p.sub', 'Defaults for every new recording. You can also change language and mode right above the transcript.'),
        field('Language', 'Auto handles Hindi–English code-switching in one sentence.', langSel),
        field('Transcription mode', 'Smart removes “umm”, fixes self-corrections and formats numbers.', select('mode', [['VERBATIM', 'Verbatim — every word'], ['SMART', 'Smart — clean & formatted']])),
        field('Microphone mode', 'Hold-to-talk uses push-to-talk detection.', select('input', [['toggle', 'Toggle (press Space to start/stop)'], ['hold', 'Hold to talk (hold Space)']])),
        field(
          'Microphone',
          null,
          select('deviceId', [['', 'System default'], ...devices.map((d, i) => [d.deviceId, d.label || `Microphone ${i + 1}`])]),
        ),
        field('Fast finalisation', 'Detect pauses in the browser and finalise immediately for snappier text.', toggle('autoFlush')),
        field('Pause length', 'How long a pause ends a sentence.', silence, silenceVal),
        field('Copy when done', 'Put the transcript on your clipboard automatically — paste anywhere.', toggle('autoCopy')),
        field(
          'Auto-style',
          'Run an AI style on every saved dictation (needs Gemini).',
          select('autoStyle', [['', 'Off'], ...(cfg.styles || []).map((x) => [x.id, x.label])]),
        ),
        field('Save to history', 'Turn off for scratch dictations you only want to copy.', toggle('saveByDefault')),
      ),
      h(
        'section.card',
        h('h2', 'Vocabulary'),
        h('p.sub', 'Names, brands and jargon Gemini should recognise. Sent as custom vocabulary with every session.'),
        h('div.ctl', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } }, vocabInput, h('button.btn.primary', { on: { click: addVocab } }, 'Add')),
        vocabList,
      ),
      h(
        'section.card',
        h('h2', 'Voice playback'),
        h('p.sub', 'Listen to any transcription. On-device speech is free and private; Piper is an open-source neural voice you can self-host.'),
        field(
          'Engine',
          null,
          select(
            'ttsProvider',
            providers.map((p) => [p, { browser: 'On-device (Web Speech)', piper: 'Piper (open-source, self-hosted)', gemini: 'Gemini TTS' }[p] || p]),
            () => (settings.set({ ttsVoice: '' }), fillVoices()),
          ),
        ),
        field('Voice', null, voiceSel),
        field('Speed', null, rate),
        field('Test', null, h('button.btn.ghost', { on: { click: () => speak('नमस्ते! This is Vaani, reading Hindi and English together.').catch((e) => toast(e.message, { error: true })) } }, 'Play sample')),
      ),
      h(
        'section.card',
        h('h2', 'Workspace'),
        h('p.sub', 'No sign-up needed: your history lives in a private workspace tied to this browser. Copy the key to open the same history on another device. Treat it like a password.'),
        field('Your key', null, h('code.ws', ws || '—'), h('button.btn.ghost.sm', { on: { click: async () => (await copyText(ws)) && toast('Workspace key copied') } }, 'Copy')),
        field(
          'Switch workspace',
          null,
          wsInput,
          h(
            'button.btn.ghost',
            {
              on: {
                click: async () => {
                  const key = wsInput.value.trim();
                  if (!/^[0-9a-f-]{36}$/i.test(key)) return toast('That does not look like a workspace key', { error: true });
                  if (!(await confirmDialog({ title: 'Switch workspace?', body: 'This browser will show the history of the pasted workspace. Keep a copy of your current key if you want to come back.', confirm: 'Switch' }))) return;
                  await api.switchWorkspace(key);
                  toast('Workspace switched');
                  onWorkspaceChange();
                },
              },
            },
            'Switch',
          ),
        ),
      ),
      h(
        'section.card',
        h('h2', 'About'),
        h(
          'p.sub',
          { style: { marginBottom: 0 } },
          `Speech-to-text: ${cfg.liveModel || '—'} via the Gemini Live API (streamed through this server; your API key never reaches the browser). Styles: ${cfg.textModel || '—'}. `,
          cfg.sttConfigured ? '' : '⚠ GEMINI_API_KEY is not configured on the server.',
        ),
        h('p.sub', { style: { margin: '10px 0 0' } }, 'Shortcuts: Space start/stop · Esc discard · ⌘/Ctrl+Enter finish · / search · j/k next/previous · Del trash · T theme'),
      ),
    );
  }

  return { activate: render, deactivate() {} };
}
