import { $, $$, h, toast, openMenu, modal, copyText, fmtClock, plural, isTyping } from '../ui.js';
import { api } from '../api.js';
import { settings, LANG_PRESETS } from '../settings.js';
import { Recorder } from '../recorder.js';
import { speak, stop as stopSpeaking } from '../tts.js';
import { tokenize, liveMix, analyze } from '../fluency.js';
import { applyTheme, themeFromMix, themeFor, nativeName, langColor, THEMES } from '../lang-theme.js';
import { Orb } from '../orb.js';
import { renderInsights } from './insights.js';

const HERO_CYCLE = ['mix', 'hi', 'en', 'ta', 'bn', 'te'];
const PRESET_THEME = { auto: null, hinglish: 'mix', hi: 'hi', en: 'en' };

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
    langbar: $('#langbar'),
    nsLang: $('#ns-lang'),
    mixbar: $('#mixbar'),
    liveStats: $('#live-stats'),
    insights: $('#insights-mount'),
    hero: $('#hero'),
  };
  const orb = new Orb($('#orb'));
  let finalTokens = [];
  let interimWords = [];
  let themeHold = 0;
  let pendingTheme = null;
  let statsAt = 0;
  let heroTimer = null;
  let heroIdx = 0;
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
  const wordSpan = (t, fresh, delay = 0) =>
    h('span.w', { class: fresh ? 'new' : '', dataset: { lang: t.lang || '' }, style: { '--lc': langColor(t.lang), animationDelay: fresh ? `${delay}ms` : null } }, t.w);

  function render() {
    const segs = client.segments;
    const show = phase !== 'idle' || !!last || segs.length || client.interim;
    el.empty.hidden = !!show;
    el.transcript.hidden = !show;
    if (show) stopHero();
    // Append only new final segments so earlier text never re-flows or re-animates.
    if (renderedSegments > segs.length) {
      el.final.replaceChildren();
      finalTokens = [];
      renderedSegments = 0;
    }
    for (; renderedSegments < segs.length; renderedSegments++) {
      const seg = segs[renderedSegments];
      const toks = tokenize(seg.text, seg.language ? String(seg.language).split('-')[0] : undefined);
      // Words already shown as interim don't animate again when they settle.
      const settled = interimWords.length;
      toks.forEach((t, i) => {
        if (finalTokens.length || i) el.final.append(' ');
        el.final.append(wordSpan(t, i >= settled, (i - settled) * 22));
      });
      finalTokens.push(...toks);
      interimWords = [];
      el.interim.replaceChildren();
    }
    renderInterim(client.interim || '');
    const n = finalTokens.length + interimWords.length;
    el.words.textContent = plural(n, 'word');
    el.canvas.scrollTop = el.canvas.scrollHeight;
    updateLanguage();
  }

  function renderInterim(text) {
    const toks = tokenize(text);
    // Keep the stable prefix; only words that changed get re-rendered (and animated).
    let same = 0;
    while (same < toks.length && same < interimWords.length && toks[same].w === interimWords[same].w) same++;
    const kids = [...el.interim.childNodes].filter((n) => n.nodeType === 1);
    kids.slice(same).forEach((k) => {
      k.previousSibling?.nodeType === 3 && k.previousSibling.remove();
      k.remove();
    });
    toks.slice(same).forEach((t, i) => {
      if (finalTokens.length || same + i) el.interim.append(' ');
      el.interim.append(wordSpan(t, true, i * 30));
    });
    interimWords = toks;
  }

  function updateLanguage() {
    const all = [...finalTokens, ...interimWords];
    const live = phase !== 'idle';
    el.langbar.classList.toggle('show', all.length > 0);
    if (!all.length) return;
    // Theme follows the most recent words, so it shifts as the speaker switches language.
    const next = themeFromMix(liveMix(all, 12));
    if (next) setThemeSoon(next);
    // Overall mix bar
    const totals = {};
    for (const t of all) if (t.lang && !t.filler) totals[t.lang] = (totals[t.lang] || 0) + 1;
    const sum = Object.values(totals).reduce((a, b) => a + b, 0) || 1;
    const parts = Object.entries(totals).sort((a, b) => b[1] - a[1]);
    let bar = el.mixbar.querySelector('.bar');
    if (!bar) {
      bar = h('div.bar');
      el.mixbar.replaceChildren(bar, h('div.legend'));
    }
    const existing = new Map([...bar.children].map((c) => [c.dataset.lang, c]));
    for (const [rank, [code, n]] of parts.entries()) {
      let seg = existing.get(code);
      if (!seg) {
        seg = h('i', { dataset: { lang: code }, style: { width: '0%', background: langColor(code) } });
        bar.append(seg);
      }
      existing.delete(code);
      seg.style.order = rank;
      seg.title = `${themeFor(code).name}: ${Math.round((n / sum) * 100)}%`;
      requestAnimationFrame(() => (seg.style.width = `${(n / sum) * 100}%`));
    }
    existing.forEach((c) => c.remove());
    el.mixbar.querySelector('.legend').replaceChildren(
      ...parts.slice(0, 4).map(([code, n]) => h('span', { style: { '--c': langColor(code) } }, `${nativeName(code)} ${Math.round((n / sum) * 100)}%`)),
    );
    // Live delivery stats (throttled)
    const now = performance.now();
    if (now - statsAt > 400 || !live) {
      statsAt = now;
      const elapsed = live ? now - startedAt : last?.duration_ms || 0;
      const a = analyze({ text: all.map((t) => t.w).join(' '), durationMs: elapsed });
      el.liveStats.replaceChildren(
        h('div', h('b', a.wpm ? String(a.wpm) : '—'), 'wpm'),
        h('div', h('b', String(a.fillers)), 'fillers'),
        h('div', h('b', String(a.codeSwitches)), 'switches'),
      );
    }
  }

  function setThemeSoon(code) {
    pendingTheme = code;
    const now = performance.now();
    if (now < themeHold) return;
    commitTheme();
  }
  function commitTheme() {
    if (!pendingTheme) return;
    const code = pendingTheme;
    pendingTheme = null;
    if (document.documentElement.dataset.lang !== code) {
      applyTheme(code);
      el.nsLang.textContent = nativeName(code === 'mix' ? 'mix' : code);
      el.nsLang.classList.remove('swap');
      void el.nsLang.offsetWidth;
      el.nsLang.classList.add('swap');
      themeHold = performance.now() + 1400; // avoid flicker on single borrowed words
      setTimeout(commitTheme, 1450);
    }
  }

  // ---------------------------------------------------------- idle hero: cycles through languages
  function idleTheme() {
    return PRESET_THEME[settings.get('langPreset')] ?? null;
  }
  function setHero(code) {
    const t = THEMES[code] || THEMES.idle;
    if (!t.hero) return;
    el.hero.classList.add('swap');
    setTimeout(() => {
      // Static, trusted markup from THEMES (no user content).
      el.hero.innerHTML = `<span class="hero-1">${t.hero[0]}</span><br /><span class="hero-2">${t.hero[1]}</span>`;
      el.hero.classList.remove('swap');
    }, 380);
  }
  function startHero() {
    stopHero();
    const fixed = idleTheme();
    if (fixed) {
      applyTheme(fixed);
      setHero(fixed);
      return;
    }
    applyTheme('idle');
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    heroIdx = 0;
    heroTimer = setInterval(() => {
      if (document.hidden || phase !== 'idle' || !el.transcript.hidden) return;
      const code = HERO_CYCLE[heroIdx++ % HERO_CYCLE.length];
      applyTheme(code);
      setHero(code);
    }, 3600);
  }
  function stopHero() {
    clearInterval(heroTimer);
    heroTimer = null;
  }

  const countWords = (t) => (t.trim() ? t.trim().split(/\s+/).length : 0);

  function clearTranscript() {
    client.resetTranscript();
    renderedSegments = 0;
    finalTokens = [];
    interimWords = [];
    el.final.replaceChildren();
    el.interim.replaceChildren();
    el.mixbar.replaceChildren();
    el.liveStats.replaceChildren();
    el.insights.replaceChildren();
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
  client.on('insights', (m) => {
    if (last && m.id === last.id) {
      last = { ...last, insights: m.insights };
      showInsights();
      if (m.insights.status === 'ready' && m.insights.source === 'gemini-audio') toast('Gemini finished listening — fluency report ready');
    }
  });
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
    stopHero();
    clearTranscript();
    phase = 'arming';
    if (idleTheme()) applyTheme(idleTheme());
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
    orb.attach(recorder.analyser);
    document.body.classList.add('is-live');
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
    startHero();
  }

  function teardown(reason) {
    clearInterval(tick);
    cancelAnimationFrame(raf);
    recorder?.stop();
    recorder = null;
    phase = 'idle';
    level = 0;
    orb.attach(null);
    document.body.classList.remove('is-live');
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
      startHero();
      return;
    }
    last = { ...t, saved: m.saved };
    render();
    updateLanguage();
    showInsights();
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
    const toks = tokenize(text);
    el.final.replaceChildren(...toks.flatMap((t, i) => [i ? ' ' : '', wordSpan(t, true, i * 12)]));
    el.interim.replaceChildren();
    finalTokens = toks;
    interimWords = [];
    renderedSegments = Infinity;
    el.words.textContent = plural(toks.length, 'word');
    updateLanguage();
  }

  function showInsights() {
    if (!last?.insights) return el.insights.replaceChildren();
    const node = renderInsights(last.insights, {
      onReassess:
        last.saved && getConfig()?.insights?.ai
          ? async () => {
              last = { ...last, insights: { ...last.insights, status: 'pending' } };
              showInsights();
              try {
                const u = await api.reassess(last.id);
                last = { ...last, insights: u.insights };
              } catch (err) {
                toast(err.message, { error: true });
                last = { ...last, insights: { ...last.insights, status: 'ready' } };
              }
              showInsights();
            }
          : null,
    });
    el.insights.replaceChildren(node);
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
  settings.subscribe((_s, patch) => {
    if ('langPreset' in patch && phase === 'idle' && el.transcript.hidden) startHero();
  });

  return {
    activate() {
      if (phase === 'idle' && el.transcript.hidden) startHero();
      else if (finalTokens.length) applyTheme(themeFromMix(liveMix(finalTokens, 40)) || 'idle');
      document.addEventListener('keydown', onKeyDown);
      document.addEventListener('keyup', onKeyUp);
    },
    deactivate() {
      stopHero();
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('keyup', onKeyUp);
      if (phase === 'live' || phase === 'arming') finish();
    },
    get phase() {
      return phase;
    },
  };
}
