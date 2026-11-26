# Vaani (वाणी): real-time Hindi · English speech to text

Speak Hindi, English, or both in the same sentence. Vaani shows your words **live as you speak**, using Google's dedicated **`gemini-3.5-transcribe-live`** model over the Gemini Live API. Every dictation is saved to **PostgreSQL** and shows up in a searchable dashboard with full CRUD. Dictation works in a Whispr Flow style: press Space, talk, and the text appears. You can then copy it, listen to it, or restyle it into an email or notes.

![Live dictation](docs/dictate-live.png)

| History dashboard | Mobile |
| --- | --- |
| ![History](docs/history.png) | <img src="docs/mobile.png" width="260"> |

## Features

**Real-time transcription**
- Live interim captions that grow word by word, with final segments that settle in place. Auto-detect handles **code-switching** (`कल की meeting को postpone कर दो`). You can also bias toward Hindi, English, Hindi+English, or 20+ other languages.
- **Verbatim** or **Smart** mode. Smart is Gemini's own cleanup: it removes fillers, resolves self-corrections and formats numbers.
- **Toggle** (Space to start and stop) or **hold-to-talk** (hold Space; uses Gemini's manual activity detection).
- **Hybrid VAD.** The browser detects pauses and asks Gemini to finalise right away, so finished sentences appear faster.
- **Custom vocabulary** for names, brands and jargon, sent as Gemini `customVocabulary` with every session.
- **Zero-loss audio.** The mic is captured instantly, and audio is buffered while Gemini connects or reconnects. A replay window re-sends unfinalised speech if the upstream drops mid-sentence.
- **Sessions past Gemini's ~10-minute cap.** The server opens a fresh upstream session before the limit (or on `goAway`), moves audio over, and drains the old one, so no words are lost.
- **Auto-reconnect** with backoff. Fatal errors such as a bad key or exhausted quota are reported clearly and are not retried.
- **Autosave.** If you close the tab, lose the network or the server shuts down mid-dictation, everything said so far is saved.

**Dashboard (CRUD on PostgreSQL)**
- Create (dictate, or "New note"), read, inline edit with debounced autosave, and delete. Deleting moves items to a **trash** with **undo**. You can then restore them, delete them forever, or empty the trash.
- Search across Devanagari and Latin text, titles and `#tags` (pg_trgm indexes). Filter by language, tag or starred, and sort by date, length or speaking time. Pagination and bulk actions are included.
- Stats: transcription count, words, speaking time, words per minute, a 30-day activity chart and a language breakdown.
- Per-segment timeline with detected language. Editing keeps the **original transcript** for comparison.
- Export a single item as TXT, Markdown, **SRT/VTT subtitles** or JSON. Export everything as JSON, CSV (Excel-safe, formula-injection guarded) or Markdown.

**AI styles (Gemini text):** Clean up · Formal · Casual · Email · Chat message · Bullet notes · Summary · Translate → English / Hindi · Hinglish ⇄ Devanagari transliteration. You preview the result first, then replace the text or save it as a new item.

**Text-to-speech:** on-device Web Speech (free and private; picks a Hindi voice for Devanagari text) by default, **[Piper](https://github.com/rhasspy/piper)** (open-source neural TTS, self-hosted via `PIPER_URL`), or Gemini TTS.

**Production details**
- The Gemini API key **never reaches the browser**: audio streams through the server's WebSocket relay.
- No sign-up: each browser gets an anonymous, HMAC-signed, httpOnly **workspace**, and all data is scoped to it. Copy the workspace key to open the same history on another device.
- Security: Origin checks on the WebSocket (CSWSH protection), Helmet CSP, rate limits (REST, AI and per-socket control messages), per-workspace and global concurrency caps, strict zod validation everywhere, and parameterised SQL.
- Health and readiness endpoints, graceful shutdown (autosaves live sessions), advisory-locked migrations, structured logs (pino), a Dockerfile, and a Render blueprint.
- Accessible: keyboard-first, ARIA live regions, reduced-motion support, light and dark themes, responsive down to 360 px.

## Architecture

```
Browser                                   Vaani server (Node 22)                       Google
┌──────────────────────────┐   WS /ws/transcribe   ┌───────────────────────────────┐   WSS BidiGenerateContent
│ getUserMedia             │  binary PCM16 16 kHz  │ TranscriptionSession          │  realtimeInput.audio (b64)
│  → AudioWorklet resample │ ────────────────────▶ │  • validate / rate-limit      │ ─────────────────────────▶ gemini-3.5-
│  → LiveClient (+ VAD)    │  {start, stop, flush, │  • buffer + replay window     │  activityStart/End,         transcribe-live
│                          │   activity_*}         │  • rotate < 10 min, reconnect │  audioStreamEnd
│ live captions ◀──────────│ ◀──────────────────── │  • finalise → persist         │ ◀───────────────────────── interimInputTranscription
└──────────────────────────┘  {interim, final,     └──────────────┬────────────────┘   inputTranscription
          │ REST /api/*         stopped, …}                       │ pg
          └──────────────────────────────────────────▶ PostgreSQL (transcriptions, vocabulary)
```

- `src/realtime/session.js`: the realtime state machine (buffering, rotation, reconnect, replay, push-to-talk, finalisation, autosave)
- `src/services/gemini-live.js`: the Gemini Live wire protocol
- `public/js/live-client.js`: the isomorphic client protocol, shared by the UI and the test suite
- `src/routes/api.js`, `src/repos/*`: REST API and SQL

### Realtime protocol (client ⇄ server)

| Client → server | |
| --- | --- |
| `{"type":"start", languages?, mode?, vad?, vocabulary?, save?, title?, tags?}` | Open a dictation. Audio can follow immediately. |
| *binary frames* | PCM16 LE, mono, 16 kHz, ≤ 64 KB |
| `flush` · `activity_start` · `activity_end` | finalise now · push-to-talk press / release |
| `stop {save?}` · `cancel` · `ping` | finish & persist · discard · RTT |

The server sends `hello`, `ready`, `interim {text}`, `final {segment, text}`, `stopped {saved, transcription}`, `reconnecting`, `reconnected`, `rotated`, `notice`, `error {code, message, fatal}` and `pong`.

## REST API

| Method | Path | |
| --- | --- | --- |
| GET | `/api/transcriptions?q&tag&lang&favorite&trashed&source&from&to&sort&order&limit&offset` | list / search |
| POST | `/api/transcriptions` | create |
| GET / PATCH / DELETE | `/api/transcriptions/:id` (`?permanent=true`) | read / update / trash or purge |
| POST | `/api/transcriptions/:id/restore` · `/duplicate` · `/rewrite` | |
| GET | `/api/transcriptions/:id/export?format=txt\|md\|srt\|vtt\|json` | |
| GET | `/api/transcriptions/export?format=json\|csv\|md` | export all |
| POST | `/api/transcriptions/bulk` `{action, ids}` | delete / restore / purge / favorite / unfavorite |
| DELETE | `/api/trash` | empty trash |
| GET | `/api/stats` | |
| GET / POST / DELETE | `/api/vocabulary` | |
| POST | `/api/ai/rewrite` · `/api/tts` | |
| GET | `/api/config` · `/api/session` · `/healthz` · `/readyz` | |

## Run locally

```bash
cp .env.example .env            # add GEMINI_API_KEY (https://aistudio.google.com/apikey)
docker compose up --build       # app + Postgres on http://localhost:3000
```

Or without Docker (Node 20+ and PostgreSQL 14+):

```bash
npm install
createdb vaani
GEMINI_API_KEY=... DATABASE_URL=postgres://localhost/vaani npm run dev
```

**No API key yet?** `npm run dev:mock` starts a protocol-faithful Gemini Live stand-in, so you can try the whole UI end to end.

## Deploy

- **Render (one click):** push this repo, then *New → Blueprint*. `render.yaml` provisions the web service, a free Postgres database and a generated `SESSION_SECRET`. Set `GEMINI_API_KEY` when prompted.
- **Any container host** (Cloud Run, Fly.io, Railway, ECS): `docker build -t vaani .`, then set `DATABASE_URL`, `GEMINI_API_KEY` and `SESSION_SECRET`. Use `DATABASE_SSL=true` for most managed Postgres.
- Needs a host that supports WebSockets. Migrations run automatically on boot.

## Tests: 390 automated, 172 of them real-time

```bash
createdb vaani_test
npm test                 # everything
npm run test:realtime    # 158 real-time protocol & resilience tests
npm run test:e2e         # 14 real-browser tests (headless Chrome + fake microphone)
```

| Suite | Tests | What it covers |
| --- | --: | --- |
| `test/realtime` | **158** | Full live sessions through the real server and the real browser client module, against a protocol-faithful Gemini Live mock: 35 multilingual dictation use cases (Hindi, Hinglish in both scripts, 12 Indian languages, numbers, addresses, brands), streaming interims, multi-utterance joins, stop/cancel semantics, warm sockets, push-to-talk, hybrid VAD, config propagation, upstream drops plus replay, `goAway` and timed rotation, fatal vs. transient errors, setup timeouts, autosave on disconnect and shutdown, limits, origin and cookie security |
| `test/e2e` | 14 | Headless Chrome with a fake mic: AudioWorklet → WebSocket → UI → Postgres; toggle, hold-to-talk, Esc discard, history edit/tag/search, trash + undo, vocabulary, theme, mobile layout |
| `test/api` | 119 | CRUD, validation, search (Devanagari, wildcards, SQL injection), filters, sorting, pagination, bulk actions, exports (SRT/VTT/CSV injection), stats, workspace isolation, AI styles with error mapping, TTS (Piper/Gemini WAV), rate limits, security headers |
| `test/unit` | 99 | Text and language detection, interim merging, audio buffers and WAV, signed cookies, Gemini setup and message parsing, config, schemas |

The tests run against a real PostgreSQL. CI (GitHub Actions) runs the whole suite, including the browser tests.

## Configuration

See [`.env.example`](.env.example). All realtime timings (rotation, replay window, reconnects, limits) are configurable.

## License

MIT
