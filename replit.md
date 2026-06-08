# مترجم الفيديو (Video Translator)

ترجم صوت مقاطع يوتيوب إلى العربية فورياً — يستخدم Whisper للنسخ وEdge TTS لتوليد الصوت العربي، مع معالجة متوازية لكل جملة.

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 8080)
- `pnpm --filter @workspace/video-translator run dev` — run the frontend (port 23267)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- `uv sync` — install Python dependencies (edge-tts, faster-whisper, yt-dlp)

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- Frontend: React 19, Vite 7, Tailwind v4, shadcn/ui (dark RTL Arabic theme)
- API: Express 5
- Python: faster-whisper (transcription), edge-tts (Arabic TTS), yt-dlp (video download)
- Translation: Pollinations AI (free) or OpenAI GPT
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

- `artifacts/video-translator/` — React frontend (Arabic dark UI)
- `artifacts/api-server/src/routes/translate/` — Core translation pipeline
  - `processor.ts` — Main processing: yt-dlp → Whisper → translate → Edge TTS (parallel per-sentence)
  - `jobs.ts` — In-memory job store
  - `edge-tts.ts` — Edge TTS synthesis
  - `cookies.ts` — YouTube cookies management
  - `translation-logs.ts` — Translation log store
- `artifacts/api-server/src/routes/agent/` — AI chat assistant
- `artifacts/api-server/src/routes/monitor/` — Translation log monitoring
- `artifacts/api-server/src/telegram-bot.ts` — Telegram bot integration
- `artifacts/api-server/src/whisper_local.py` — Python Whisper transcription script
- `lib/api-spec/openapi.yaml` — API contract (source of truth)
- `pyproject.toml` — Python dependencies (edge-tts, faster-whisper, yt-dlp)

## Architecture decisions

- **Parallel per-sentence processing**: Each sentence gets its own TTS audio file, processed in parallel for speed
- **In-memory job store**: No database needed — jobs live in memory (cleared on server restart)
- **Python sidecar**: Whisper transcription runs as a subprocess (`whisper_local.py`) called from Node.js
- **Dual translation engines**: Pollinations AI (free, no API key) or OpenAI GPT (requires `OPENAI_API_KEY`)
- **Edge TTS only**: All Arabic TTS done via Microsoft Edge TTS (free, no API key needed)
- **Telegram bot**: Connected to same `/api/agent/chat` endpoint for Arabic AI assistant

## Product

- Paste a YouTube URL or direct video link (mp4, pixeldrain, etc.)
- Select Arabic voice (Saudi, Egyptian, UAE, etc.)
- Choose translation engine (Pollinations free or OpenAI)
- Click translate to process the current 60-second segment
- Playback syncs Arabic audio over the video
- Monitor page shows translation logs in real-time
- AI chat assistant helps explain translations

## User preferences

- Keep the Arabic RTL dark theme as-is
- Per-sentence parallel processing is the core innovation — preserve it

## Gotchas

- Python 3 must be discoverable: `~/.pythonlibs/bin/python3` (installed via `uv sync`)
- YouTube videos may need cookies — paste cookies via the cookies panel in the UI
- `OPENAI_API_KEY` env var needed for OpenAI translation engine (Pollinations works without any key)
- yt-dlp is discovered from Nix store automatically at startup

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
