---
name: Video Translator Project
description: مترجم الفيديو — Arabic YouTube translator using faster-whisper + Edge TTS, parallel per-sentence architecture
---

## Key facts

- Frontend: `artifacts/video-translator/` on port 23267, previewPath="/"
- API: `artifacts/api-server/` on port 8080, routes under `/api/translate/`, `/api/agent/`, `/api/monitor/`
- Python deps in `pyproject.toml` — install with `uv sync`
- Missing `react-youtube` was added via `pnpm --filter @workspace/video-translator add react-youtube`

## Why no database

The translate pipeline uses in-memory job storage (`jobs.ts`). No Postgres is needed or provisioned. The `lib/db` package exists but is unused by the translate routes.

**How to apply:** Do not provision a database or add DB imports to translate routes. If persistence is ever needed, add it to `jobs.ts` only.

## Python discovery pattern

`processor.ts` auto-discovers Python3 from `~/.pythonlibs/bin/python3` and yt-dlp from Nix store. This is working.

## Translation engines

- Pollinations AI: free, no API key, default
- OpenAI GPT: requires `OPENAI_API_KEY` env var

## Telegram bot

Hardcoded token in `artifacts/api-server/src/telegram-bot.ts`. Started automatically after server boots.
