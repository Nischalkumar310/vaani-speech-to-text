import { $, $$, toast, isTyping } from './ui.js';
import { api } from './api.js';
import { settings } from './settings.js';
import { LiveClient } from './live-client.js';
import { createDictate } from './views/dictate.js';
import { createHistory } from './views/history.js';
import { createSettings } from './views/settings.js';

// ---------- theme
const applyTheme = () => {
  document.documentElement.dataset.theme = settings.get('theme');
  document.querySelector('meta[name="theme-color"]').content = settings.get('theme') === 'dark' ? '#0f0e0c' : '#f7f3ec';
};
applyTheme();
const toggleTheme = () => (settings.set({ theme: settings.get('theme') === 'dark' ? 'light' : 'dark' }), applyTheme());
$('#theme-toggle').addEventListener('click', toggleTheme);

// ---------- config & realtime connection
let config = null;
const getConfig = () => config;

const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/transcribe`;
const client = new LiveClient({ url: wsUrl });

const conn = $('#conn');
function setConn(kind, text) {
  conn.className = `conn ${kind}`;
  conn.lastElementChild.textContent = text;
  conn.title = text;
}
client.on('state', ({ state }) => {
  if (state === 'idle') setConn(config && !config.sttConfigured ? 'err' : 'ok', config && !config.sttConfigured ? 'STT not configured' : 'Connected');
  else if (state === 'live') setConn('ok', 'Live');
  else if (state === 'starting' || state === 'stopping') setConn('warn', state === 'starting' ? 'Starting…' : 'Finishing…');
  else if (state === 'connecting') setConn('warn', 'Connecting…');
  else setConn('err', 'Offline');
});
client.on('upstream_reconnecting', () => setConn('warn', 'Reconnecting…'));
client.on('reconnected', () => setConn('ok', 'Live'));

// ---------- views & router
const views = {};
let current = null;

function navigate(path) {
  if (location.hash !== `#${path}`) location.hash = path;
  else route();
}

function route() {
  const [, name = 'dictate', param] = (location.hash.replace(/^#/, '') || '/dictate').split('/');
  const key = views[name] ? name : 'dictate';
  if (current && current !== key) views[current].deactivate();
  $$('.view').forEach((v) => (v.hidden = v.dataset.view !== key));
  // Don't leave keyboard focus inside a view that just became hidden (it would swallow shortcuts).
  const active = document.activeElement;
  if (active && active !== document.body && active.closest('.view')?.hidden) active.blur();
  $$('.tabs a').forEach((a) => a.classList.toggle('active', a.dataset.route === key));
  const wasCurrent = current === key;
  current = key;
  document.title = { dictate: 'Dictate', history: 'History', settings: 'Settings' }[key] + ' · Vaani';
  views[key].activate(param, wasCurrent);
}

async function boot() {
  // Path-style deep links (/history/…) → hash routes
  if (location.pathname !== '/' && !location.hash) {
    history.replaceState(null, '', `/#${location.pathname}`);
  }
  try {
    await api.session(); // ensures the workspace cookie exists before the WebSocket upgrade
    config = await api.config();
  } catch (err) {
    toast(`Server unreachable: ${err.message}`, { error: true, duration: 8000 });
  }
  client.connect().catch(() => setConn('err', 'Offline'));

  views.dictate = createDictate({ client, getConfig });
  views.history = createHistory({ getConfig, navigate });
  views.settings = createSettings({ getConfig, root: $('#settings'), onWorkspaceChange: () => location.reload() });
  // Wrap activate for views that only need a call
  const d = views.dictate;
  views.dictate = { activate: () => d.activate(), deactivate: () => d.deactivate() };

  window.addEventListener('hashchange', route);
  route();

  document.addEventListener('keydown', (e) => {
    if (isTyping() || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 't' || e.key === 'T') toggleTheme();
  });
  window.addEventListener('online', () => client.state === 'disconnected' && client.connect().catch(() => {}));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && client.state === 'disconnected') client.connect().catch(() => {});
  });
}

boot();
