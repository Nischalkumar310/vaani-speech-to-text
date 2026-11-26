// Real browser end-to-end: headless Chrome with a fake microphone (generated WAV)
// → AudioWorklet resampler → WebSocket → Vaani → Gemini Live mock → UI → Postgres.
// Skips automatically when Chrome is not installed (set CHROME_PATH to override).
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startStack } from '../helpers/harness.js';
import { pcmToWav } from '../../src/lib/audio.js';

const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(
  (p) => p && fs.existsSync(p),
);
const skip = !CHROME && 'Chrome not available';

/** 1.5s tone / 0.7s silence pattern, 30s long: looks like speech with pauses to VAD. */
function fakeMicWav() {
  const rate = 16000;
  const secs = 30;
  const pcm = Buffer.alloc(rate * secs * 2);
  for (let i = 0; i < rate * secs; i++) {
    const t = (i / rate) % 2.2;
    const v = t < 1.5 ? Math.sin((2 * Math.PI * 330 * i) / rate) * 0.5 : 0;
    pcm.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const file = path.join(os.tmpdir(), `vaani-fake-mic-${process.pid}.wav`);
  fs.writeFileSync(file, pcmToWav(pcm, rate));
  return file;
}

/** Click a top-level tab and wait until that view is visible and its key handlers are attached. */
async function goTo(page, route) {
  await page.click(`[data-route="${route}"]`);
  await page.waitForSelector(`#view-${route}:not([hidden])`);
  await page.waitForFunction((r) => location.hash.startsWith(`#/${r}`), route);
}

const SCRIPT = ['नमस्ते, aaj ka plan simple hai.', 'Pehle standup, phir code review.', 'शाम को deploy करेंगे।', 'Thank you sabko.'];

describe('browser end-to-end', { skip }, () => {
  let s, browser, ctx, page, wav;
  const logs = [];

  before(async () => {
    const { chromium } = await import('playwright-core');
    s = await startStack();
    wav = fakeMicWav();
    browser = await chromium.launch({
      executablePath: CHROME,
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`, '--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
    });
  });
  after(async () => {
    await browser?.close();
    await s?.close();
    if (wav) fs.rmSync(wav, { force: true });
  });
  beforeEach(async () => {
    await ctx?.close();
    await s.closeClients();
    s.mock.setBehavior({ script: SCRIPT, msPerWord: 150, vadSilenceMs: 400 });
    ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, permissions: ['microphone', 'clipboard-read', 'clipboard-write'] });
    page = await ctx.newPage();
    page.on('pageerror', (e) => logs.push(String(e)));
    await page.goto(`${s.baseUrl}/#/dictate`);
    await page.waitForSelector('#conn.ok', { timeout: 15000 });
  });

  test('page loads without script errors and shows the empty state', async () => {
    assert.ok(await page.isVisible('#canvas-empty'));
    assert.deepEqual(logs, []);
  });

  test('Space starts live dictation: interim captions stream, Space again saves', async () => {
    await page.keyboard.press('Space');
    await page.waitForSelector('#mic.live');
    await page.waitForFunction(() => document.querySelector('#t-interim').textContent.length > 0 || document.querySelector('#t-final').textContent.length > 0, null, { timeout: 15000 });
    await page.waitForFunction(() => document.querySelector('#t-final').textContent.includes('नमस्ते'), null, { timeout: 15000 });
    await page.keyboard.press('Space');
    await page.waitForSelector('#result-bar:not([hidden])', { timeout: 15000 });
    assert.match(await page.textContent('#saved-note'), /Saved to history/);
    const cookies = await ctx.cookies();
    const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const list = await s.api(cookie, 'GET', '/api/transcriptions');
    assert.equal(list.body.total, 1);
    assert.match(list.body.items[0].text, /^नमस्ते, aaj ka plan simple hai\./);
  });

  test('clicking the mic button works the same as Space', async () => {
    await page.click('#mic');
    await page.waitForFunction(() => document.querySelector('#t-final').textContent.length > 0, null, { timeout: 15000 });
    await page.click('#mic');
    await page.waitForSelector('#result-bar:not([hidden])', { timeout: 15000 });
  });

  test('Escape discards the dictation without saving', async () => {
    await page.keyboard.press('Space');
    await page.waitForFunction(() => document.querySelector('#t-interim').textContent || document.querySelector('#t-final').textContent, null, { timeout: 15000 });
    await page.keyboard.press('Escape');
    await page.waitForSelector('#canvas-empty:not([hidden])');
    const cookie = (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    assert.equal((await s.api(cookie, 'GET', '/api/transcriptions')).body.total, 0);
  });

  test('hold-to-talk: holding Space records, releasing finishes and saves', async () => {
    await page.click('#input-seg [data-value="hold"]');
    await page.keyboard.down('Space');
    await page.waitForFunction(() => document.querySelector('#t-interim').textContent || document.querySelector('#t-final').textContent, null, { timeout: 15000 });
    await page.waitForTimeout(800);
    await page.keyboard.up('Space');
    await page.waitForSelector('#result-bar:not([hidden])', { timeout: 15000 });
    const conn = s.mock.connections.at(-1);
    assert.equal(conn.setup.realtimeInputConfig.automaticActivityDetection.disabled, true);
    assert.ok(conn.events.includes('activityStart') && conn.events.includes('activityEnd'));
  });

  test('language chip and Smart mode are sent to Gemini', async () => {
    await page.click('#lang-chips button:nth-child(2)');
    await page.click('#mode-seg [data-value="SMART"]');
    await page.keyboard.press('Space');
    await page.waitForSelector('#mic.live');
    await page.waitForFunction(() => document.querySelector('.status').textContent.startsWith('Listening'), null, { timeout: 15000 });
    const setup = s.mock.connections.at(-1).setup;
    assert.deepEqual(setup.inputAudioTranscription.languageCodes, ['hi-IN', 'en-IN']);
    assert.equal(setup.inputAudioTranscription.mode, 'SMART');
    await page.keyboard.press('Escape');
  });

  test('settings persist across reloads', async () => {
    await page.click('#mode-seg [data-value="SMART"]');
    await page.reload();
    await page.waitForSelector('#conn.ok');
    assert.equal(await page.getAttribute('#mode-seg [data-value="SMART"]', 'aria-checked'), 'true');
  });

  test('history: list, open, edit with autosave, tag, search', async () => {
    await page.keyboard.press('Space');
    await page.waitForFunction(() => document.querySelector('#t-final').textContent.length > 0, null, { timeout: 15000 });
    await page.keyboard.press('Space');
    await page.waitForSelector('#result-bar:not([hidden])');
    await page.click('#r-open');
    await page.waitForSelector('.detail textarea');
    await page.fill('.detail textarea', 'Edited in the browser — बढ़िया!');
    await page.waitForFunction(() => document.querySelector('.save-state').textContent === 'Saved', null, { timeout: 5000 });
    await page.fill('.tags-input input', 'demo');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.tag-chip');
    await goTo(page, 'dictate');
    await goTo(page, 'history');
    await page.fill('#h-search', 'बढ़िया');
    await page.waitForFunction(() => document.querySelectorAll('.item').length === 1 && document.querySelector('.item p').textContent.includes('बढ़िया'));
    await page.fill('#h-search', 'nothing-matches-this');
    await page.waitForSelector('.empty');
  });

  test('history: delete with undo, trash and restore', async () => {
    const cookie = (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    const t = await s.api(cookie, 'POST', '/api/transcriptions', { text: 'delete me then undo' });
    await page.goto(`${s.baseUrl}/#/history/${t.body.id}`);
    await page.waitForSelector('.detail textarea');
    await page.click('.detail button:has-text("•••")');
    await page.click('#menu button:has-text("Move to trash")');
    await page.waitForSelector('.toast button:has-text("Undo")');
    await page.click('.toast button:has-text("Undo")');
    await page.waitForSelector(`.item[data-id="${t.body.id}"]`);
    // trash + restore via scope
    await s.api(cookie, 'DELETE', `/api/transcriptions/${t.body.id}`);
    await page.click('#h-scope [data-value="trash"]');
    await page.waitForSelector(`.item[data-id="${t.body.id}"]`);
    await page.click(`.item[data-id="${t.body.id}"]`);
    await page.click('.detail button:has-text("Restore")');
    await page.waitForSelector('.toast:has-text("Restored")');
    assert.equal((await s.api(cookie, 'GET', `/api/transcriptions/${t.body.id}`)).body.deleted_at, null);
  });

  test('history: star toggles favourite', async () => {
    const cookie = (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    const t = await s.api(cookie, 'POST', '/api/transcriptions', { text: 'star me' });
    await page.goto(`${s.baseUrl}/#/history`);
    await page.click(`.item[data-id="${t.body.id}"] .star`);
    await page.waitForSelector(`.item[data-id="${t.body.id}"] .star.on`);
    assert.equal((await s.api(cookie, 'GET', `/api/transcriptions/${t.body.id}`)).body.is_favorite, true);
  });

  test('settings: add vocabulary that is then used by the next session', async () => {
    await goTo(page, 'settings');
    await page.fill('input[placeholder^="e.g. Zomato"]', 'Vaani, Gemini');
    await page.click('button:has-text("Add")');
    await page.waitForSelector('.vocab .tag-chip:has-text("Vaani")');
    await goTo(page, 'dictate');
    await page.keyboard.press('Space');
    await page.waitForFunction(() => document.querySelector('.status').textContent.startsWith('Listening'), null, { timeout: 15000 });
    assert.deepEqual(s.mock.connections.at(-1).setup.inputAudioTranscription.customVocabulary.sort(), ['Gemini', 'Vaani']);
    await page.keyboard.press('Escape');
  });

  test('theme toggle switches and persists', async () => {
    const before = await page.getAttribute('html', 'data-theme');
    await page.click('#theme-toggle');
    const afterToggle = await page.getAttribute('html', 'data-theme');
    assert.notEqual(before, afterToggle);
    await page.reload();
    assert.equal(await page.getAttribute('html', 'data-theme'), afterToggle);
  });

  test('server without API key shows a clear error instead of recording', async () => {
    const st = await startStack({ GEMINI_API_KEY: '' });
    try {
      const p = await ctx.newPage();
      await p.goto(`${st.baseUrl}/#/dictate`);
      await p.waitForSelector('#conn.err');
      await p.keyboard.press('Space');
      await p.waitForSelector('.toast.err:has-text("GEMINI_API_KEY")');
      assert.equal(await p.getAttribute('#mic', 'aria-pressed'), 'false');
      await p.close();
    } finally {
      await st.close();
    }
  });

  test('UI theme follows the language being spoken; words are tagged per language', async () => {
    await page.keyboard.press('Space');
    await page.waitForSelector('#langbar.show', { timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('#t-final .w[data-lang="hi"]').length > 0, null, { timeout: 15000 });
    const seen = new Set([await page.getAttribute('html', 'data-lang')]);
    for (let i = 0; i < 20 && !(seen.has('en') || seen.has('mix')); i++) {
      await page.waitForTimeout(500);
      seen.add(await page.getAttribute('html', 'data-lang'));
    }
    assert.ok(seen.has('hi') || seen.has('mix'), `themes seen: ${[...seen]}`);
    assert.ok(seen.has('en') || seen.has('mix'), `themes seen: ${[...seen]}`);
    assert.ok((await page.locator('#t-final .w[data-lang="en"]').count()) > 0);
    assert.match(await page.textContent('#mixbar .legend'), /हिंदी \d+%/);
    const accent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
    assert.ok(accent.length > 0);
    await page.keyboard.press('Escape');
  });

  test('stopping shows speech insights with per-language fluency cards', async () => {
    s.mock.setBehavior({ script: [...SCRIPT, ...SCRIPT, ...SCRIPT], msPerWord: 120, vadSilenceMs: 400 });
    await page.keyboard.press('Space');
    await page.waitForFunction(() => document.querySelectorAll('#t-final .w').length > 30, null, { timeout: 30000 });
    await page.keyboard.press('Space');
    await page.waitForSelector('.insights .lang-card', { timeout: 15000 });
    const cards = await page.locator('.insights .lang-card').count();
    assert.ok(cards >= 2, `cards=${cards}`);
    assert.match(await page.textContent('.insights'), /words \/ min/);
    assert.ok((await page.locator('.insights .ring').count()) >= 1, 'at least one language graded');
    // the mic stays visible above the report
    const micBox = await page.locator('#mic').boundingBox();
    const insBox = await page.locator('.insights').boundingBox();
    assert.ok(micBox.y < insBox.y);
  });

  test('History shows the language profile after an assessed dictation', async () => {
    s.mock.setBehavior({ script: [...SCRIPT, ...SCRIPT, ...SCRIPT], msPerWord: 120, vadSilenceMs: 400 });
    await page.keyboard.press('Space');
    await page.waitForFunction(() => document.querySelectorAll('#t-final .w').length > 30, null, { timeout: 30000 });
    await page.keyboard.press('Space');
    await page.waitForSelector('.insights');
    await goTo(page, 'history');
    await page.waitForSelector('.profile .profile-lang', { timeout: 8000 });
    assert.match(await page.textContent('.profile'), /Native-like|Fluent|Intermediate|Beginner/);
    await page.click('.item');
    await page.waitForSelector('.detail .insights');
  });

  test('idle screen cycles the theme through languages', async () => {
    const first = await page.getAttribute('html', 'data-lang');
    await page.waitForFunction((f) => document.documentElement.dataset.lang !== f, first, { timeout: 9000 });
  });

  test('mobile viewport renders without horizontal overflow', async () => {
    await page.setViewportSize({ width: 390, height: 800 });
    for (const r of ['dictate', 'history', 'settings']) {
      await page.goto(`${s.baseUrl}/#/${r}`);
      await page.waitForTimeout(150);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 1, `${r} overflows by ${overflow}px`);
    }
  });
});
