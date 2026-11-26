import { $, $$, h, toast, openMenu, modal, copyText, fmtClock, plural, isTyping } from '../ui.js';
import { api } from '../api.js';
import { settings, LANG_PRESETS } from '../settings.js';
import { Recorder } from '../recorder.js';
import { speak, stop as stopSpeaking } from '../tts.js';

/**
 * Dictation controller.
 * phase: idle → arming (mic + upstream warming) → live → finishing → idle
 */
export function createDictate({ client, getConfig }) {
  const el = {
    canvas: $('#canvas'),
    empty: $('#canvas-empty'),
    transcript: $('#transcript'),
    final: $('#t-final'),
    interim: $('#t-interim'),
    mic: $('#mic'),
    timer: $('#timer'),
    status: $('#status'),
    words: $('#words'),
    wave: $('#wave'),
    result: $('#result-bar'),
    savedNote: $('#saved-note'),
    langChips: $('#lang-chips'),
    hint: $('#hint-line'),
  };
  let phase = 'idle';
  let recorder = null;
  let startedAt = 0;
  let tick = null;
  let raf = null;
  let last = null; // last stopped payload
  let holdActive = false;
  let renderedSegments = 0;
  let level = 0;

  // ---------------------------------------------------------- controls
  function renderControls() {
    const s = settings.get();
    el.langChips.replaceChildren(
      ...LANG_PRESETS.map((p) =>
        h(
          'button.chip',
          {
            role: 'radio',
            'aria-checked': String(s.langPreset === p.id),
            on: { click: () => settings.set({ langPreset: p.id, languages: p.codes }) },
          },
          p.label,
        ),
      ),
    );
    for (const [segId, key] of [
      ['#mode-seg', 'mode'],
      ['#input-seg', 'input'],
    ]) {
      $$(`${segId} button`).forEach((b) => {
        b.setAttribute('aria-checked', String(s[key] === b.dataset.value));
        b.onclick = () => settings.set({ [key]: b.dataset.value });
      });
    }
    el.mic.classList.toggle('hold-hint', s.input === 'hold' && phase === 'idle');
    el.hint.replaceChildren(
      ...(s.input === 'hold'
        ? [h('kbd', 'Space'), ' hold while talking · release to finish']
        : [h('kbd', 'Space'), ' to start · ', h('kbd', 'Esc'), ' to discard · ', h('kbd', '⌘/Ctrl'), '+', h('kbd', 'Enter'), ' to finish']),
    );
  }
  settings.subscribe((_s, patch) => {
    if ('langPreset' in patch || 'mode' in patch || 'input' in patch) renderControls();
  });

  function setStatus(text, err = false) {
    el.status.textContent = text;
    el.status.classList.toggle('err', err);
  }

  // ---------------------------------------------------------- transcript render
  function render() {
    const segs = client.segments;
    const show = phase !== 'idle' || !!last || segs.length || client.interim;
    el.empty.hidden = !!show;
    el.transcript.hidden = !show;
    // Append only new segments so earlier text never re-flows/flickers.
    if (renderedSegments > segs.length) {
      el.final.replaceChildren();
      renderedSegments = 0;
    }
    for (; renderedSegments < segs.length; renderedSegments++) {
      const t = segs[renderedSegments].text;
      el.final.append(h('span.seg-new', (renderedSegments ? ' ' : '') + t));
    }
    el.interim.textContent = client.interim || '';
    const n = countWords(client.fullText);
    el.words.textContent = plural(n, 'word');
    el.canvas.scrollTop = el.canvas.scrollHeight;
  }
  const countWords = (t) => (t.trim() ? t.trim().split(/\s+/).length : 0);

  function clearTranscript() {
    client.resetTranscript();
    renderedSegments = 0;
    el.final.replaceChildren();
    el.interim.textContent = '';
    last = null;
    el.result.hidden = true;
    render();
  }

  client.on('interim', render);
  client.on('final', render);
  client.on('interim', () => phase === 'arming' && goLive());
  client.on('ready', () => {
    if (phase === 'arming') goLive();
  });
  client.on('reconnecting', (m) => phase !== 'idle' && setStatus(`Reconnecting to Gemini… (${m.attempt})`));
  client.on('reconnected', () => phase === 'live' && setStatus('Listening'));
  client.on('notice', (m) => toast(m.message));
  client.on('error', (m) => {
    if (['bad_audio', 'not_started'].includes(m.code)) return;
    const msg =
      m.code === 'not_configured'
        ? 'Live transcription is not configured on this server (missing GEMINI_API_KEY).'
        : m.code === 'upstream_rejected'
          ? `Gemini rejected the session: ${m.message}`
          : m.message;
    setStatus(msg, true);
    if (m.fatal || phase === 'arming') toast(msg, { error: true, duration: 6000 });
    if (phase === 'arming') teardown('error');
  });
  client.on('stopped', (m) => onStopped(m));
  client.on('disconnected', ({ wasLive }) => {
    if (wasLive && phase !== 'idle') {
      toast('Connection lost — your words so far were autosaved.', { error: true });
      teardown('error');
    }
  });

  // ---------------------------------------------------------- lifecycle
  async function start() {
    if (phase !== 'idle') return;
    stopSpeaking();
    const cfg = getConfig();
    if (cfg && !cfg.sttConfigured) {
      toast('Live transcription is not configured on this server (missing GEMINI_API_KEY).', { error: true, duration: 6000 });
      return;
    }
    if (!Recorder.supported()) {
      toast('This browser cannot capture microphone audio. Try Chrome, Edge, Safari or Firefox.', { error: true });
      return;
    }
    clearTranscript();
    phase = 'arming';
    el.mic.classList.add('busy');
    el.mic.classList.remove('hold-hint');
    setStatus('Starting microphone…');
    const s = settings.get();
    const manual = s.input === 'hold';
    recorder = new Recorder({ deviceId: s.deviceId || undefined });
    recorder.addEventListener('chunk', (e) => {
      const { pcm, rms } = e.detail;
      level = level * 0.6 + Math.min(1, rms * 6) * 0.4;
      client.sendAudio(pcm, rms);
    });
    recorder.addEventListener('ended', () => phase !== 'idle' && finish());
    try {
      await recorder.start();
    } catch (err) {
      phase = 'idle';
      el.mic.classList.remove('busy');
      const denied = err?.name === 'NotAllowedError' || err?.name === 'SecurityError';
      const msg = denied ? 'Microphone permission was denied. Allow mic access in the address bar and try again.' : `Microphone error: ${err.message}`;
      setStatus(msg, true);
      toast(msg, { error: true, duration: 6000 });
      recorder = null;
      renderControls();
      return;
    }
    // Mic is hot; audio is already flowing. Start the Gemini session in parallel.
    startedAt = performance.now();
    tick = setInterval(() => (el.timer.textContent = fmtClock(performance.now() - startedAt)), 250);
    drawWave();
    setStatus('Connecting to Gemini…');
    el.canvas.classList.add('live');
    el.mic.classList.add('live');
    el.mic.setAttribute('aria-pressed', 'true');
    el.mic.setAttribute('aria-label', 'Stop dictation');
    try {
      if (client.state === 'disconnected' || client.state === 'connecting') await client.connect();
      const ready = client.start({
        languages: s.languages,
        mode: s.mode,
        vad: manual ? 'manual' : 'auto',
        save: s.saveByDefault,
        autoFlush: s.autoFlush,
        silenceMs: s.silenceMs,
      });
      // Open the push-to-talk window right away; the server replays it once Gemini is ready.
      if (manual) client.activityStart();
      const r = await ready;
      if (r?.type === 'ready') goLive();
    } catch (err) {
      if (phase === 'arming') {
        setStatus(err.message || 'Could not start', true);
        teardown('error');
      }
    }
  }

  function goLive() {
    if (phase !== 'arming') return;
    phase = 'live';
    el.mic.classList.remove('busy');
    setStatus(settings.get().input === 'hold' ? 'Listening — release to finish' : 'Listening');
  }

  async function finish({ save } = {}) {
    if (phase !== 'live' && phase !== 'arming') return;
    phase = 'finishing';
    setStatus('Finishing…');
    el.mic.classList.add('busy');
    await recorder?.stop();
    if (settings.get().input === 'hold') client.activityEnd();
    try {
      await client.stop({ save });
    } catch (err) {
      setStatus(err.message, true);
      teardown('error');
    }
  }

  async function cancel() {
    if (phase === 'idle') return;
    await recorder?.stop();
    try {
      await client.cancel();
    } catch {
      /* ignore */
    }
    teardown('cancelled');
    clearTranscript();
    setStatus('Discarded');
  }

  function teardown(reason) {
    clearInterval(tick);
    cancelAnimationFrame(raf);
    recorder?.stop();
    recorder = null;
    phase = 'idle';
    level = 0;
    el.mic.style.setProperty('--level', 0);
    el.mic.classList.remove('live', 'busy');
    el.mic.setAttribute('aria-pressed', 'false');
    el.mic.setAttribute('aria-label', 'Start dictation (Space)');
    el.canvas.classList.remove('live');
    drawIdleWave();
    renderControls();
    if (reason !== 'error') setStatus('Ready');
  }

  async function onStopped(m) {
    const t = m.transcription;
    if (phase !== 'idle') teardown('done');
    if (!t?.text) {
      setStatus(m.reason === 'idle' ? 'Stopped (no audio)' : 'Nothing was heard');
      clearTranscript();
      return;
    }
    last = { ...t, saved: m.saved };
    render();
    el.result.hidden = false;
    el.savedNote.classList.toggle('unsaved', !m.saved);
    el.savedNote.textContent = m.saved ? `Saved to history · ${plural(t.word_count ?? countWords(t.text), 'word')}` : 'Not saved';
    $('#r-open').href = m.saved ? `#/history/${t.id}` : '#/history';
    $('#r-open').hidden = !m.saved;
    const s = settings.get();
    if (s.autoStyle && m.saved && getConfig()?.aiConfigured) {
      setStatus('Applying style…');
      try {
        const r = await api.rewrite(t.id, s.autoStyle, true);
        last = { ...r.transcription, saved: true };
        showText(last.text);
        setStatus('Styled & saved');
      } catch (err) {
        toast(`Style failed: ${err.message}`, { error: true });
      }
    }
    if (s.autoCopy) {
      if (await copyText(last.text)) toast('Copied to clipboard');
    }
    document.dispatchEvent(new CustomEvent('vaani:saved', { detail: last }));
  }

  function showText(text) {
    el.final.replaceChildren(h('span.seg-new', text));
    el.interim.textContent = '';
    renderedSegments = Infinity;
    el.words.textContent = plural(countWords(text), 'word');
  }

  // ---------------------------------------------------------- waveform
  const ctx2d = el.wave.getContext('2d');
  function drawIdleWave() {
    const { width: w, height: hgt } = el.wave;
    ctx2d.clearRect(0, 0, w, hgt);
    ctx2d.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--line-2');
    for (let i = 0; i < 40; i++) ctx2d.fillRect(i * 6, hgt / 2 - 1, 3, 2);
  }
  function drawWave() {
    const an = recorder?.analyser;
    const { width: w, height: hgt } = el.wave;
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent');
    const data = new Uint8Array(an ? an.frequencyBinCount : 0);
    const frame = () => {
      if (!recorder?.analyser) return;
      recorder.analyser.getByteFrequencyData(data);
      ctx2d.clearRect(0, 0, w, hgt);
      ctx2d.fillStyle = accent;
      const bars = 40;
      for (let i = 0; i < bars; i++) {
        const v = data[Math.floor((i / bars) * data.length * 0.6)] / 255;
        const bh = Math.max(2, v * hgt * 0.95);
        ctx2d.globalAlpha = 0.35 + v * 0.65;
        ctx2d.fillRect(i * 6, (hgt - bh) / 2, 3, bh);
      }
      ctx2d.globalAlpha = 1;
      el.mic.style.setProperty('--level', level.toFixed(3));
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
  }
  drawIdleWave();

  // ---------------------------------------------------------- inputs
  const isHold = () => settings.get().input === 'hold';
  el.mic.addEventListener('click', () => {
    if (isHold()) return; // handled by pointer events
    if (phase === 'idle') start();
    else if (phase === 'live' || phase === 'arming') finish();
  });
  el.mic.addEventListener('pointerdown', (e) => {
    if (!isHold() || e.button !== 0) return;
    el.mic.setPointerCapture(e.pointerId);
    holdActive = true;
    if (phase === 'idle') start();
  });
  const release = () => {
    if (!isHold() || !holdActive) return;
    holdActive = false;
    finish();
  };
  el.mic.addEventListener('pointerup', release);
  el.mic.addEventListener('pointercancel', release);

  function onKeyDown(e) {
    if (isTyping() || e.target.closest?.('dialog')) return;
    if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (e.repeat) return;
      if (isHold()) {
        holdActive = true;
        if (phase === 'idle') start();
      } else if (phase === 'idle') start();
      else finish();
    } else if (e.key === 'Escape' && phase !== 'idle') {
      e.preventDefault();
      cancel();
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && phase !== 'idle') {
      e.preventDefault();
      finish();
    } else if (e.key === 'c' && (e.metaKey || e.ctrlKey) && e.shiftKey && last) {
      e.preventDefault();
      copyText(last.text).then(() => toast('Copied'));
    }
  }
  function onKeyUp(e) {
    if (e.code === 'Space' && isHold() && holdActive) {
      e.preventDefault();
      release();
    }
  }

  // ---------------------------------------------------------- result actions
  $('#r-copy').onclick = async () => last && (await copyText(last.text)) && toast('Copied to clipboard');
  $('#r-speak').onclick = () => last && speak(last.text).catch((e) => toast(e.message, { error: true }));
  $('#r-style').onclick = (e) => {
    const cfg = getConfig();
    if (!last) return;
    if (!cfg?.aiConfigured) return toast('AI styles need GEMINI_API_KEY on the server.', { error: true });
    openMenu(
      e.currentTarget,
      cfg.styles.map((st) => ({ label: st.label, onSelect: () => restyle(st) })),
    );
  };

  function restyle(style) {
    const source = last;
    let result = null;
    const preview = h('div.preview', h('span.spinner'), ' Rewriting with Gemini…');
    const replaceBtn = h('button.btn.primary', { disabled: true }, source.saved ? 'Replace saved text' : 'Use this');
    const copyBtn = h('button.btn.ghost', { disabled: true }, 'Copy');
    modal((close) => {
      replaceBtn.onclick = async () => {
        if (source.saved) {
          const updated = await api.update(source.id, { text: result });
          last = { ...updated, saved: true };
        } else last = { ...last, text: result };
        showText(result);
        toast('Updated');
        close();
      };
      copyBtn.onclick = async () => (await copyText(result)) && toast('Copied');
      return [h('h3', style.label), preview, h('div.actions', h('button.btn.ghost', { on: { click: close } }, 'Cancel'), copyBtn, replaceBtn)];
    });
    (source.saved && source.id ? api.rewrite(source.id, style.id, false) : api.rewriteText(source.text, style.id))
      .then((r) => {
        result = r.text;
        preview.textContent = r.text;
        replaceBtn.disabled = copyBtn.disabled = false;
      })
      .catch((err) => {
        preview.textContent = `Could not rewrite: ${err.message}`;
      });
  }

  renderControls();
  render();

  return {
    activate() {
      document.addEventListener('keydown', onKeyDown);
      document.addEventListener('keyup', onKeyUp);
    },
    deactivate() {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('keyup', onKeyUp);
      if (phase === 'live' || phase === 'arming') finish();
    },
    get phase() {
      return phase;
    },
  };
}
