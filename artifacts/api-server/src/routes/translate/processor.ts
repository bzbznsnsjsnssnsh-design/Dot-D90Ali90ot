import { execFile } from "child_process";
import { promisify } from "util";
import { mkdtemp, unlink } from "fs/promises";
import { tmpdir, homedir } from "os";
import { join } from "path";
import { existsSync } from "fs";
import { readdirSync } from "fs";
import { createReadStream } from "fs";
import { logger } from "../../lib/logger.js";
import { updateJob, getJob, type StoredSentence } from "./jobs.js";
import { synthesizeEdgeTTS, EDGE_TTS_VOICES } from "./edge-tts.js";
import { hasCookies, getCookiesPath } from "./cookies.js";
import { hasGeminiCookies, getGeminiCookiesPath } from "./gemini-cookies.js";
import { addTranslationLog } from "./translation-logs.js";
import OpenAI from "openai";

const execFileAsync = promisify(execFile);

const workspaceRoot = join(homedir(), "workspace");
const pythonLibsPath = join(workspaceRoot, ".pythonlibs", "bin");
if (!process.env.PATH?.includes(pythonLibsPath)) {
  process.env.PATH = `${pythonLibsPath}:${process.env.PATH || ""}`;
}

function discoverNixBin(pkgPattern: string, excludePatterns: string[] = ["-dist"]): string | null {
  try {
    const nixStore = "/nix/store";
    const entries = readdirSync(nixStore);
    const matches = entries
      .filter((e) => {
        if (!e.includes(pkgPattern)) return false;
        return excludePatterns.every(ex => !e.includes(ex));
      })
      .sort()
      .reverse();
    for (const match of matches) {
      const binDir = `${nixStore}/${match}/bin`;
      if (existsSync(binDir)) return binDir;
    }
  } catch {}
  return null;
}

// Use pythonlibs yt-dlp (has yt_dlp_ejs installed) — do NOT prepend Nix yt-dlp to PATH
// so pythonlibs version always wins. Keep discoveryfor ffmpeg/ffprobe only.
const YT_DLP_BIN = existsSync(join(pythonLibsPath, "yt-dlp"))
  ? join(pythonLibsPath, "yt-dlp")
  : "yt-dlp";

// JS solver args — yt-dlp ≥ 2026.03 requires explicit runtime for n-challenge
const YT_DLP_JS_ARGS = ["--js-runtimes", "node"];

logger.info({ YT_DLP_BIN }, "Using yt-dlp binary");

function discoverPython3(): string | null {
  const candidates = [
    join(workspaceRoot, ".venv", "bin", "python3"),
    join(workspaceRoot, ".pythonlibs", "bin", "python3"),
    join(homedir(), ".pythonlibs", "bin", "python3"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  try {
    const nixStore = "/nix/store";
    const entries = readdirSync(nixStore);
    const matches = entries
      .filter(e => /^[a-z0-9]+-python3-3\.(11|12|13)\.\d+$/.test(e))
      .sort()
      .reverse();
    for (const match of matches) {
      const bin = `${nixStore}/${match}/bin/python3`;
      if (existsSync(bin)) return bin;
    }
  } catch {}
  return null;
}

const python3BinDiscovered = discoverPython3();
if (python3BinDiscovered) {
  const python3BinDir = python3BinDiscovered.replace(/\/python3$/, "");
  if (!process.env.PATH?.includes(python3BinDir)) {
    process.env.PATH = `${python3BinDir}:${process.env.PATH || ""}`;
  }
  logger.info({ python3Bin: python3BinDiscovered }, "Discovered Python3");
}

const SEGMENT_DURATION = 60;
const MIN_ATEMPO = 1.0;
const MAX_ATEMPO = 1.5;

// ── Arabic number-to-words conversion ──────────────────────────────────────
function numberToArabicWords(n: number): string {
  if (!Number.isFinite(n) || n < 0 || n > 999_999) return String(Math.round(n));
  const whole = Math.floor(n);
  const ones  = ['صفر','واحد','اثنان','ثلاثة','أربعة','خمسة','ستة','سبعة','ثمانية','تسعة',
                  'عشرة','أحد عشر','اثنا عشر','ثلاثة عشر','أربعة عشر','خمسة عشر',
                  'ستة عشر','سبعة عشر','ثمانية عشر','تسعة عشر'];
  const tens  = ['','','عشرون','ثلاثون','أربعون','خمسون','ستون','سبعون','ثمانون','تسعون'];
  const huns  = ['','مائة','مئتان','ثلاثمائة','أربعمائة','خمسمائة','ستمائة','سبعمائة','ثمانمائة','تسعمائة'];

  function toWords(x: number): string {
    if (x === 0) return '';
    if (x < 20)  return ones[x];
    if (x < 100) { const t = Math.floor(x/10), o = x%10; return o > 0 ? `${ones[o]} و${tens[t]}` : tens[t]; }
    if (x < 1000) { const h = Math.floor(x/100), r = x%100; return r > 0 ? `${huns[h]} و${toWords(r)}` : huns[h]; }
    const th = Math.floor(x/1000), r = x%1000;
    const thWord = th===1 ? 'ألف' : th===2 ? 'ألفان' : th<=10 ? `${ones[th]} آلاف` : `${toWords(th)} ألف`;
    return r > 0 ? `${thWord} و${toWords(r)}` : thWord;
  }
  return whole === 0 ? 'صفر' : toWords(whole);
}

function prepareTextForTTS(text: string): string {
  return text
    .replace(/\b(\d+(?:\.\d+)?)\b/g, (match) => {
      const num = parseFloat(match);
      if (Number.isInteger(num) && num >= 0 && num < 1_000_000) {
        return numberToArabicWords(num);
      }
      return match;
    })
    .replace(/[()[\]{}]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function isOpenAIConfigured(): boolean {
  const key = process.env.AI_INTEGRATIONS_OPENAI_API_KEY || "";
  return key.length > 10 && key !== "dummy";
}

const openai = new OpenAI({
  baseURL: process.env.AI_INTEGRATIONS_OPENAI_BASE_URL || "https://api.openai.com/v1",
  apiKey: process.env.AI_INTEGRATIONS_OPENAI_API_KEY || "dummy",
});

// ── Per-sentence audio file paths ──────────────────────────────────────────────
const sentenceAudioMap = new Map<string, Map<number, string>>();

export function getSentenceAudioPath(jobId: string, idx: number): string | undefined {
  return sentenceAudioMap.get(jobId)?.get(idx);
}

export { EDGE_TTS_VOICES as TTS_VOICES };

export type TranslationEngine = "openai" | "pollinations" | "gemini";

interface ProcessOptions {
  jobId: string;
  videoUrl: string;
  startTime: number;
  voice: string;
  translationEngine?: TranslationEngine;
  forceAudioExtraction?: boolean;
  sourceLanguage?: string;
}

interface WhisperWord {
  word: string;
  start: number;
  end: number;
}

interface WhisperSentence {
  start: number;
  end: number;
  text: string;
  words?: WhisperWord[];
}

// ── Per-job Glossary ──────────────────────────────────────────────────────────
// Maps original term → Arabic translation (built up as sentences are translated)
const jobGlossaries = new Map<string, Map<string, string>>();

function getOrCreateGlossary(jobId: string): Map<string, string> {
  if (!jobGlossaries.has(jobId)) jobGlossaries.set(jobId, new Map());
  return jobGlossaries.get(jobId)!;
}

function buildGlossarySection(glossary: Map<string, string>): string {
  if (glossary.size === 0) return "";
  const lines = [...glossary.entries()]
    .slice(0, 40)
    .map(([src, ar]) => `- "${src}" → "${ar}"`)
    .join("\n");
  return `\nEstablished Glossary (use these consistently):\n${lines}\n`;
}

// Extract simple multi-word technical terms from a sentence for the glossary
function extractGlossaryCandidates(text: string): string[] {
  // Match capitalized multi-word phrases (e.g., "Machine Learning", "Neural Network")
  const multiWord = text.match(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\b/g) ?? [];
  // Match all-caps acronyms
  const acronyms  = text.match(/\b[A-Z]{2,8}\b/g) ?? [];
  return [...new Set([...multiWord, ...acronyms])];
}

function updateGlossary(
  glossary: Map<string, string>,
  originalText: string,
  arabicText: string
): void {
  const candidates = extractGlossaryCandidates(originalText);
  for (const term of candidates) {
    if (glossary.has(term)) continue;
    // Simple heuristic: if the Arabic text contains a preserved transliteration or kept the term,
    // we skip. Otherwise store what we got so future sentences stay consistent.
    // We store the term → arabicText mapping at the sentence level;
    // the real consistency comes from including the glossary in future prompts.
    glossary.set(term, `[${term}]`); // placeholder — actual Arabic term inferred by model via prompt
  }
}

// ── Professional Translation Prompt ──────────────────────────────────────────
const PROFESSIONAL_SYSTEM_PROMPT = (videoLanguage: string, glossarySection: string) =>
`You are an elite Arabic subtitle translator with more than 20 years of professional experience in subtitle translation, dubbing adaptation, technical translation, educational content localization, and Arabic linguistic editing.

Source Video Language: ${videoLanguage || "Auto-detected"}
${glossarySection}
Your task is to translate speech from the source video language into fluent, natural, professional Arabic subtitles.

Rules:
- Translate meaning, not words.
- Preserve the speaker's intent.
- Maintain technical accuracy.
- Maintain terminology consistency across all sentences.
- Use modern standard Arabic.
- Avoid robotic translations.
- Avoid literal word-for-word translation.
- Avoid awkward phrasing.
- Adapt expressions naturally for Arabic speakers.
- Preserve context across sentences.
- Keep names, brands and product names unchanged unless commonly localized.
- Preserve technical terminology accurately.
- Maintain consistency for repeated terms.
- If the sentence depends on context, use surrounding sentences to understand the intended meaning.
- Produce subtitles that sound as if they were written by an expert human translator.
- Never explain.
- Never add notes.
- Never add commentary.
- Never mention translation decisions.
- Return ONLY the Arabic translation.`;

function buildTranslationUserMessage(
  prevSentence: string,
  currentSentence: string,
  nextSentence: string
): string {
  return `Previous Sentence:
${prevSentence || "(none)"}

Current Sentence:
${currentSentence}

Next Sentence:
${nextSentence || "(none)"}

Translate ONLY the CURRENT sentence into Arabic using the surrounding context.
Return Arabic text only.`;
}

// ── Pollinations concurrency semaphore ───────────────────────────────────────
// Serial execution (1 at a time) prevents rate limits on the free Pollinations tier.
let _pollinationsActive = 0;
const _pollinationsQueue: Array<() => void> = [];
const POLLINATIONS_MAX = 1;

function acquirePollinations(): Promise<void> {
  return new Promise(resolve => {
    if (_pollinationsActive < POLLINATIONS_MAX) {
      _pollinationsActive++;
      resolve();
    } else {
      _pollinationsQueue.push(() => { _pollinationsActive++; resolve(); });
    }
  });
}

function releasePollinations(): void {
  _pollinationsActive--;
  const next = _pollinationsQueue.shift();
  if (next) next();
}

// ── Detect Arabic text ────────────────────────────────────────────────────────
function containsArabic(text: string): boolean {
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/.test(text);
}

// ── Call Pollinations GET endpoint ────────────────────────────────────────────
async function pollinationsGet(prompt: string): Promise<string> {
  const url = `https://text.pollinations.ai/${encodeURIComponent(prompt)}?model=openai&seed=${Math.floor(Math.random() * 9999)}`;

  const resp = await fetch(url, {
    headers: { "User-Agent": "VideoTranslator/2.0" },
    signal: AbortSignal.timeout(45_000),
  });

  const txt = (await resp.text()).trim();
  const lower = txt.toLowerCase();

  // Detect 429 HTTP status
  if (resp.status === 429) {
    throw Object.assign(new Error(`RATE_LIMIT: HTTP 429`), { isRateLimit: true });
  }

  // Detect JSON error responses — case-insensitive, covers all variants
  if (txt.startsWith("{")) {
    let parsed: any;
    try { parsed = JSON.parse(txt); } catch { /* plain text */ }
    if (parsed?.error) {
      const errMsg = String(parsed.error);
      const errLower = errMsg.toLowerCase();
      if (errLower.includes("queue") || errLower.includes("rate") || errLower.includes("limit") || errLower.includes("429")) {
        logger.warn({ errMsg }, "Pollinations rate limit detected in JSON");
        throw Object.assign(new Error(`RATE_LIMIT: ${errMsg}`), { isRateLimit: true });
      }
      throw new Error(`Pollinations error: ${errMsg}`);
    }
  }

  // Detect rate limit in plain text responses
  if (lower.includes("queue") || lower.includes("rate limit") || lower.includes("too many")) {
    logger.warn({ preview: txt.slice(0, 80) }, "Pollinations rate limit detected in plain text");
    throw Object.assign(new Error(`RATE_LIMIT: ${txt.slice(0, 80)}`), { isRateLimit: true });
  }

  if (!resp.ok) throw new Error(`Pollinations HTTP ${resp.status}`);
  if (!txt) throw new Error("Pollinations returned empty result");

  logger.debug({ len: txt.length, preview: txt.slice(0, 50) }, "Pollinations raw result");
  return txt;
}

// ── Translation via Pollinations AI (GET endpoint — compact prompt, serial) ───
async function translateWithPollinations(
  prev: string,
  current: string,
  next: string,
): Promise<string> {
  // Compact prompt that stays well within URL limits (< 400 chars per call).
  // Arabic instruction → model reliably responds in Arabic.
  const ctxBefore = prev  ? `السياق قبل: "${prev.slice(0, 80)}". ` : "";
  const ctxAfter  = next  ? ` السياق بعد: "${next.slice(0, 80)}".` : "";
  const compactPrompt =
    `أنت مترجم محترف. ترجم الجملة التالية إلى العربية الفصحى.${ctxBefore}` +
    `الجملة المطلوب ترجمتها: "${current}".${ctxAfter}` +
    ` أعد الترجمة العربية فقط، بدون أي كلام إضافي.`;

  await acquirePollinations();
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const result = await pollinationsGet(compactPrompt);

        if (!containsArabic(result)) {
          logger.warn({ attempt, preview: result.slice(0, 60) }, "Pollinations returned non-Arabic — retrying");
          await new Promise(r => setTimeout(r, 1000));
          continue;
        }

        return result;

      } catch (e: any) {
        if ((e as any).isRateLimit) {
          const delay = 3000 * (attempt + 1);
          logger.warn({ attempt, delay }, "Pollinations rate limit — waiting");
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        if (attempt < 3) {
          await new Promise(r => setTimeout(r, 1500));
          continue;
        }
        throw e;
      }
    }

    throw new Error("Pollinations: non-Arabic result after all attempts");
  } finally {
    releasePollinations();
  }
}

// ── Translation via MyMemory (free, no key, fast fallback) ───────────────────
async function translateWithMyMemory(text: string): Promise<string> {
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=en|ar`;
  const resp = await fetch(url, {
    headers: { "User-Agent": "VideoTranslator/2.0" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) throw new Error(`MyMemory HTTP ${resp.status}`);
  const data = await resp.json() as any;
  const result = data?.responseData?.translatedText?.trim();
  if (!result || !containsArabic(result)) throw new Error("MyMemory returned non-Arabic result");
  return result;
}

// ── Translation via Gemini (via browser cookies + Python subprocess) ──────────
async function translateWithGemini(
  currentText: string,
  prevText:    string,
  nextText:    string,
): Promise<string> {
  const hasCookies = await hasGeminiCookies();
  if (!hasCookies) {
    throw new Error("Gemini: لا توجد كوكيز Gemini محفوظة — يرجى إضافتها أولاً");
  }

  const pyBin = existsSync(python3Bin) ? python3Bin : "python3";
  const pyArgs = [
    geminiTranslateScriptPath,
    "--cookies", getGeminiCookiesPath(),
    "--text",    currentText,
  ];
  if (prevText) pyArgs.push("--prev", prevText);
  if (nextText) pyArgs.push("--next", nextText);

  const pyEnv = pythonLdLibraryPath
    ? { ...process.env, LD_LIBRARY_PATH: pythonLdLibraryPath }
    : process.env;

  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(
      pyBin,
      pyArgs,
      { timeout: 60_000, maxBuffer: 2 * 1024 * 1024, env: pyEnv },
      (err, stdout, stderr) => {
        if (err) {
          reject(Object.assign(err, { stderr }));
        } else {
          resolve({ stdout, stderr });
        }
      },
    );
  });

  if (stderr) logger.debug({ preview: stderr.slice(0, 300) }, "Gemini translate stderr");

  const result = stdout.trim();
  if (!result) throw new Error("Gemini returned empty translation");

  return result;
}

// ── Translation via OpenAI ────────────────────────────────────────────────────
async function translateWithOpenAI(
  systemPrompt: string,
  userMessage: string,
): Promise<string> {
  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user",   content: userMessage  },
    ],
    temperature: 0.25,
    max_tokens:  512,
  });
  const result = response.choices[0]?.message?.content?.trim();
  if (!result) throw new Error("OpenAI returned empty result");
  return result;
}

// ── Master translate function ─────────────────────────────────────────────────
async function translateText(opts: {
  currentText:   string;
  prevText:      string;
  nextText:      string;
  engine:        TranslationEngine;
  jobId:         string;
  sentenceIndex: number;
  videoLanguage: string;
  glossary:      Map<string, string>;
}): Promise<string> {
  const { currentText, prevText, nextText, engine, jobId, sentenceIndex, videoLanguage, glossary } = opts;

  const glossarySection = buildGlossarySection(glossary);
  const systemPrompt    = PROFESSIONAL_SYSTEM_PROMPT(videoLanguage, glossarySection);
  const userMessage     = buildTranslationUserMessage(prevText, currentText, nextText);

  const t0 = Date.now();
  let translated = "";
  let status: "success" | "error" = "success";
  let errorMessage: string | undefined;

  try {
    if (engine === "openai") {
      if (!isOpenAIConfigured()) {
        throw new Error("OpenAI: مفتاح API غير مُهيّأ — يرجى ضبط OPENAI_API_KEY أولاً");
      }
      translated = await translateWithOpenAI(systemPrompt, userMessage);
    } else if (engine === "gemini") {
      translated = await translateWithGemini(currentText, prevText, nextText);
    } else {
      // pollinations — strict: no cross-engine fallback
      translated = await translateWithPollinations(prevText, currentText, nextText);
    }

    // Update glossary with extracted terms from this sentence
    updateGlossary(glossary, currentText, translated);

  } catch (e: any) {
    status = "error";
    errorMessage = e?.message ?? "unknown";
    // Do NOT silently return original text — propagate error so caller marks sentence as failed
    logger.warn({ jobId, i: sentenceIndex, err: errorMessage }, "Translation failed");
    throw e;
  }

  const responseTimeMs = Date.now() - t0;

  // ── Log this translation operation ───────────────────────────────────────
  addTranslationLog({
    timestamp:     new Date().toISOString(),
    engine:        engine === "openai" ? "OpenAI GPT" : engine === "gemini" ? "Gemini" : "Pollinations AI",
    videoLanguage: videoLanguage || "auto",
    originalText:  currentText,
    prevSentence:  prevText,
    nextSentence:  nextText,
    finalPrompt:   systemPrompt + "\n\n---USER---\n" + userMessage,
    translation:   translated,
    responseTimeMs,
    status,
    errorMessage,
  });

  logger.info(
    { jobId, i: sentenceIndex, engine, responseTimeMs, status },
    "Translation complete"
  );

  return translated;
}

function cleanYouTubeUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.hostname === "youtu.be") {
      return `https://youtu.be${u.pathname}`;
    }
    const newParams = new URLSearchParams();
    if (u.searchParams.has("v")) newParams.set("v", u.searchParams.get("v")!);
    u.search = newParams.toString();
    return u.toString();
  } catch {
    return url;
  }
}

function toHHMMSS(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
}

async function downloadAudioSegment(
  videoUrl: string,
  startTime: number,
  outputPath: string,
  cookiesArgs: string[]
): Promise<void> {
  const endTime = startTime + SEGMENT_DURATION + 2;
  const sectionArg = `*${toHHMMSS(startTime)}-${toHHMMSS(endTime)}`;
  const tmpOut = outputPath.replace(/\.mp3$/, "_seg.%(ext)s");
  const tmpMp3 = outputPath.replace(/\.mp3$/, "_seg.mp3");

  let lastErr: Error | null = null;
  let downloaded = false;

  for (const clientArgs of [
    ["--extractor-args", "youtube:player_client=mweb,android"],
    ["--extractor-args", "youtube:player_client=tv,ios"],
    [],
  ]) {
    try {
      await execFileAsync(YT_DLP_BIN, [
        "-f", "bestaudio[ext=m4a]/bestaudio/best",
        "-x", "--audio-format", "mp3", "--audio-quality", "0",
        "--download-sections", sectionArg,
        "--force-keyframes-at-cuts",
        "-o", tmpOut,
        "--no-playlist",
        "--no-check-certificates",
        "--no-part",
        ...YT_DLP_JS_ARGS,
        ...clientArgs,
        ...cookiesArgs,
        videoUrl,
      ], { timeout: 120_000 });
      downloaded = true;
      break;
    } catch (e: any) {
      lastErr = e;
      logger.warn({ err: e?.message?.slice(0,200) }, "yt-dlp section download attempt failed");
    }
  }

  if (!downloaded) {
    logger.info("Falling back to full download + ffmpeg trim");
    const tmpFull = outputPath.replace(/\.mp3$/, "_full.%(ext)s");
    const tmpFullMp3 = outputPath.replace(/\.mp3$/, "_full.mp3");
    let fallbackErr: Error | null = null;

    for (const clientArgs of [
      ["--extractor-args", "youtube:player_client=mweb,android"],
      ["--extractor-args", "youtube:player_client=tv,ios"],
      [],
    ]) {
      try {
        await execFileAsync(YT_DLP_BIN, [
          "-f", "bestaudio[ext=m4a]/bestaudio/best",
          "-x", "--audio-format", "mp3", "--audio-quality", "0",
          "-o", tmpFull,
          "--no-playlist",
          "--no-check-certificates",
          "--no-part",
          ...YT_DLP_JS_ARGS,
          ...clientArgs,
          ...cookiesArgs,
          videoUrl,
        ], { timeout: 300_000 });
        downloaded = true;
        break;
      } catch (e: any) {
        fallbackErr = e;
      }
    }

    if (!downloaded) {
      const msg = (fallbackErr?.message ?? "") + (((fallbackErr as any)?.stderr) ?? "") +
                  (lastErr?.message ?? "");
      if (msg.includes("Sign in") || msg.includes("bot") || msg.includes("403")) {
        throw new Error("يوتيوب يطلب تسجيل الدخول. يرجى إضافة الكوكيز من قسم 'كوكيز يوتيوب'.");
      }
      throw new Error(`فشل تنزيل الصوت: ${msg.slice(0, 200)}`);
    }

    await execFileAsync("ffmpeg", [
      "-ss", String(startTime),
      "-t", String(SEGMENT_DURATION),
      "-i", tmpFullMp3,
      "-ar", "22050", "-ac", "1",
      "-f", "mp3", "-y",
      outputPath,
    ], { timeout: 60_000 });

    try { await unlink(tmpFullMp3); } catch {}
    return;
  }

  await execFileAsync("ffmpeg", [
    "-i", tmpMp3,
    "-ar", "22050", "-ac", "1",
    "-f", "mp3", "-y",
    outputPath,
  ], { timeout: 60_000 });

  try { await unlink(tmpMp3); } catch {}
}

async function getAudioDuration(audioPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "quiet",
      "-print_format", "json",
      "-show_streams",
      audioPath,
    ], { timeout: 10_000 });
    const info = JSON.parse(stdout);
    const dur = parseFloat(info?.streams?.[0]?.duration ?? "0");
    return isNaN(dur) ? 0 : dur;
  } catch {
    return 0;
  }
}

async function applyAtempo(inputPath: string, rate: number, outputPath: string): Promise<void> {
  const clamped = Math.min(MAX_ATEMPO, Math.max(MIN_ATEMPO, rate));
  let filterStr: string;
  if (clamped > 2.0) {
    const half = Math.sqrt(clamped);
    filterStr = `atempo=${half.toFixed(4)},atempo=${half.toFixed(4)}`;
  } else {
    filterStr = `atempo=${clamped.toFixed(4)}`;
  }
  await execFileAsync("ffmpeg", [
    "-i", inputPath,
    "-filter:a", filterStr,
    "-y", outputPath,
  ], { timeout: 30_000 });
}

const geminiTranslateScriptPath = join(
  workspaceRoot, "artifacts", "api-server", "src", "gemini_translate.py"
);

const whisperScriptPath = join(
  workspaceRoot, "artifacts", "api-server", "src", "whisper_local.py"
);

let localWhisperReady = false;
const python3Bin = python3BinDiscovered ?? join(workspaceRoot, ".pythonlibs", "bin", "python3");

function discoverNixLib(pkgGlob: string, libFile: string, require64bit = true): string | null {
  try {
    const nixStore = "/nix/store";
    const entries = readdirSync(nixStore);
    const matches = entries
      .filter(e => e.includes(pkgGlob) && !e.endsWith(".drv"))
      .sort()
      .reverse();
    for (const match of matches) {
      const libDir = `${nixStore}/${match}/lib`;
      const fullPath = `${libDir}/${libFile}`;
      if (!existsSync(fullPath)) continue;
      if (require64bit) {
        if (match.includes("-32-") || match.includes("i686") || match.includes("32bit")) continue;
        try {
          const buf = Buffer.alloc(5);
          const fd = require("fs").openSync(fullPath, "r");
          require("fs").readSync(fd, buf, 0, 5, 0);
          require("fs").closeSync(fd);
          if (buf[4] !== 2) continue;
        } catch { continue; }
      }
      return libDir;
    }
  } catch {}
  return null;
}

function buildPythonLdLibraryPath(): string {
  const existing = process.env.LD_LIBRARY_PATH || "";
  const extras: string[] = [];

  const zlibDir = discoverNixLib("zlib-1.", "libz.so.1", true);
  if (zlibDir) extras.push(zlibDir);

  const gccLibDir = discoverNixLib("gcc-", "libstdc++.so.6", true);
  if (gccLibDir) extras.push(gccLibDir);

  if (extras.length === 0) return existing;
  return [...extras, ...(existing ? [existing] : [])].join(":");
}

const pythonLdLibraryPath = buildPythonLdLibraryPath();
if (pythonLdLibraryPath) {
  logger.info({ pythonLdLibraryPath }, "Built LD_LIBRARY_PATH for Python/PyAV");
}

async function transcribeLocalWhisperJSON(
  audioPath: string,
  modelSize = "small",
  sourceLanguage?: string,
): Promise<{ sentences: WhisperSentence[]; detectedLanguage: string }> {
  const pyBin = existsSync(python3Bin) ? python3Bin : "python3";

  const pyArgs = [whisperScriptPath, audioPath, "--json"];
  if (sourceLanguage && sourceLanguage.trim().length > 0) {
    pyArgs.push("--lang", sourceLanguage.trim());
  }

  const pyEnv = pythonLdLibraryPath
    ? { ...process.env, LD_LIBRARY_PATH: pythonLdLibraryPath }
    : process.env;

  const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(
      pyBin,
      pyArgs,
      { timeout: 300_000, maxBuffer: 10 * 1024 * 1024, env: pyEnv },
      (err, stdout, stderr) => {
        const code = (err as any)?.code ?? 0;
        if (err && code !== 2) {
          reject(Object.assign(err, { stderr }));
        } else {
          resolve({ stdout, stderr });
        }
      }
    );
  });

  if (stderr) logger.info({ stderr: stderr.slice(0, 800) }, "Whisper pipeline log");

  localWhisperReady = true;

  const raw = stdout.trim();
  if (!raw || raw === "[]") {
    throw new Error("لم يُكتشف كلام في هذا المقطع");
  }

  // Try to extract detected language from stderr (faster-whisper logs it)
  let detectedLanguage = sourceLanguage || "";
  const langMatch = stderr.match(/Detected language[:\s]+([a-z]{2,5})/i);
  if (langMatch) detectedLanguage = langMatch[1].toLowerCase();
  if (!detectedLanguage && sourceLanguage) detectedLanguage = sourceLanguage;

  try {
    const sentences = JSON.parse(raw) as WhisperSentence[];
    return { sentences, detectedLanguage };
  } catch {
    throw new Error("خطأ في تحليل نتائج Whisper");
  }
}

export async function getVideoInfo(videoUrl: string): Promise<{ title: string | null }> {
  try {
    const safeUrl = cleanYouTubeUrl(videoUrl);
    const { stdout } = await execFileAsync(YT_DLP_BIN, [
      "--print", "%(title)s",
      "--no-playlist",
      "--no-check-certificates",
      "--socket-timeout", "10",
      ...YT_DLP_JS_ARGS,
      safeUrl,
    ], { timeout: 20_000 });
    const title = stdout.trim();
    return { title: title || null };
  } catch {
    return { title: null };
  }
}

// ── Process a single sentence ─────────────────────────────────────────────────
async function processSentence(opts: {
  jobId:             string;
  ws:                WhisperSentence;
  allSentences:      WhisperSentence[];
  i:                 number;
  totalCount:        number;
  voice:             string;
  translationEngine: TranslationEngine;
  tmpDir:            string;
  perSentenceMap:    Map<number, string>;
  completedCountRef: { value: number };
  videoLanguage:     string;
  glossary:          Map<string, string>;
}): Promise<void> {
  const {
    jobId, ws, allSentences, i, totalCount, voice, translationEngine,
    tmpDir, perSentenceMap, completedCountRef, videoLanguage, glossary,
  } = opts;

  try {
    const j1 = getJob(jobId);
    if (j1?.sentences) {
      j1.sentences[i] = { ...j1.sentences[i], sentenceStatus: "translating" };
      updateJob(jobId, { sentences: [...j1.sentences] });
    }

    const prevText = i > 0                      ? allSentences[i - 1].text : "";
    const nextText = i < allSentences.length - 1 ? allSentences[i + 1].text : "";

    const arabicText = await translateText({
      currentText:   ws.text,
      prevText,
      nextText,
      engine:        translationEngine,
      jobId,
      sentenceIndex: i,
      videoLanguage,
      glossary,
    });

    const j2 = getJob(jobId);
    if (j2?.sentences) {
      j2.sentences[i] = { ...j2.sentences[i], arabicText, sentenceStatus: "tts" };
      updateJob(jobId, { sentences: [...j2.sentences] });
    }

    const ttsRaw   = join(tmpDir, `${jobId}-s${i}-raw.mp3`);
    const ttsFinal = join(tmpDir, `${jobId}-s${i}-final.mp3`);
    const ttsText  = prepareTextForTTS(arabicText);

    let ttsOk = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await synthesizeEdgeTTS(ttsText, voice, 1.0, ttsRaw);
        if (existsSync(ttsRaw)) { ttsOk = true; break; }
      } catch (ttsErr: any) {
        logger.warn({ jobId, i, attempt, err: ttsErr?.message }, "TTS attempt failed");
        if (attempt < 2) await new Promise(r => setTimeout(r, 1200 * (attempt + 1)));
      }
    }
    if (!ttsOk) throw new Error("فشل توليد الصوت بعد 3 محاولات");

    const ttsDuration      = await getAudioDuration(ttsRaw);
    if (ttsDuration <= 0) throw new Error("ملف الصوت فارغ");

    const originalDuration = Math.max(0.1, ws.end - ws.start);
    const rawAtempo        = ttsDuration / originalDuration;
    const clampedAtempo    = Math.min(MAX_ATEMPO, Math.max(MIN_ATEMPO, rawAtempo));
    const videoSlowRatio   = rawAtempo > MAX_ATEMPO ? MAX_ATEMPO / rawAtempo : 1.0;

    logger.info(
      { jobId, i, originalDuration, ttsDuration, rawAtempo, clampedAtempo, videoSlowRatio },
      "Sentence atempo"
    );

    let usedPath = ttsRaw;
    if (clampedAtempo > 1.04) {
      try {
        await applyAtempo(ttsRaw, clampedAtempo, ttsFinal);
        if (existsSync(ttsFinal)) {
          usedPath = ttsFinal;
          try { await unlink(ttsRaw); } catch {}
        }
      } catch (atempoErr: any) {
        logger.warn({ jobId, i, err: atempoErr?.message }, "atempo failed, using raw");
      }
    }

    const finalDuration = await getAudioDuration(usedPath);
    perSentenceMap.set(i, usedPath);
    completedCountRef.value++;

    const j3 = getJob(jobId);
    if (j3?.sentences) {
      j3.sentences[i] = {
        videoStart:      ws.start,
        videoEnd:        ws.end,
        arabicText,
        audioStart:      0,
        audioEnd:        finalDuration,
        audioUrl:        `/api/translate/sentence-audio/${jobId}/${i}`,
        audioDuration:   finalDuration,
        sentenceStatus:  "completed",
        originalDuration,
        ttsDuration,
        speedRatio:      clampedAtempo,
        videoSlowRatio,
      };
      updateJob(jobId, {
        sentences: [...j3.sentences],
        progress:  `✅ ${completedCountRef.value}/${totalCount} جملة جاهزة`,
      });
    }

  } catch (err: any) {
    logger.warn({ jobId, i, err: err?.message }, "Sentence failed");
    const j = getJob(jobId);
    if (j?.sentences) {
      j.sentences[i] = { ...j.sentences[i], sentenceStatus: "failed" };
      updateJob(jobId, { sentences: [...j.sentences] });
    }
  }
}

// ── Main segment processor ────────────────────────────────────────────────────
export async function processVideoSegment(options: ProcessOptions): Promise<void> {
  const {
    jobId,
    videoUrl,
    startTime,
    voice,
    translationEngine = "pollinations",
    sourceLanguage,
  } = options;

  const tmpDir = await mkdtemp(join(tmpdir(), "vt-"));
  const audioInputPath = join(tmpDir, `${jobId}-input.mp3`);

  const perSentenceMap = new Map<number, string>();
  sentenceAudioMap.set(jobId, perSentenceMap);

  // Initialise per-job glossary
  const glossary = getOrCreateGlossary(jobId);

  try {
    const cookiesAvailable = await hasCookies();
    const cookiesArgs = cookiesAvailable ? ["--cookies", getCookiesPath()] : [];
    const safeUrl = cleanYouTubeUrl(videoUrl);

    const engineLabel =
      translationEngine === "pollinations" ? "Pollinations AI" : "OpenAI GPT";

    logger.info({ jobId, startTime, translationEngine }, "Starting parallel per-sentence processing");

    updateJob(jobId, { status: "processing", progress: "⬇️ تنزيل الصوت من الفيديو..." });
    await downloadAudioSegment(safeUrl, startTime, audioInputPath, cookiesArgs);
    if (!existsSync(audioInputPath)) throw new Error("فشل تنزيل الصوت");

    const firstRun = !localWhisperReady;
    updateJob(jobId, {
      progress: firstRun
        ? "🎙️ تحميل نموذج Whisper (مرة واحدة فقط)..."
        : "🎙️ تحليل الصوت وتقطيعه إلى جمل...",
    });

    const { sentences: whisperSentences, detectedLanguage } =
      await transcribeLocalWhisperJSON(audioInputPath, "small", sourceLanguage);

    if (whisperSentences.length === 0) throw new Error("لم يُكتشف كلام في هذا المقطع");

    logger.info({ jobId, sentenceCount: whisperSentences.length, detectedLanguage }, "Whisper sentences found");
    const transcript = whisperSentences.map(s => s.text).join(" ");

    const pendingSentences: StoredSentence[] = whisperSentences.map(ws => ({
      videoStart:      ws.start,
      videoEnd:        ws.end,
      arabicText:      "",
      audioStart:      0,
      audioEnd:        0,
      audioUrl:        undefined,
      audioDuration:   undefined,
      sentenceStatus:  "pending" as const,
      originalDuration: Math.max(0.1, ws.end - ws.start),
      ttsDuration:     undefined,
      speedRatio:      undefined,
    }));

    const total = whisperSentences.length;
    const mid   = Math.ceil(total / 2);

    updateJob(jobId, {
      transcript,
      sentences: pendingSentences,
      progress: `🔄 معالجة ${total} جملة (نصفين متوازيين) عبر ${engineLabel}...`,
    });

    const completedCountRef = { value: 0 };
    const firstHalfIndices  = Array.from({ length: mid }, (_, k) => k);
    const secondHalfIndices = Array.from({ length: total - mid }, (_, k) => k + mid);

    logger.info({ jobId, firstHalf: firstHalfIndices.length, secondHalf: secondHalfIndices.length },
      "Split into two parallel halves");

    await Promise.all([
      Promise.all(
        firstHalfIndices.map(i =>
          processSentence({
            jobId, ws: whisperSentences[i], allSentences: whisperSentences,
            i, totalCount: total, voice, translationEngine,
            tmpDir, perSentenceMap, completedCountRef,
            videoLanguage: detectedLanguage, glossary,
          })
        )
      ),
      Promise.all(
        secondHalfIndices.map(i =>
          processSentence({
            jobId, ws: whisperSentences[i], allSentences: whisperSentences,
            i, totalCount: total, voice, translationEngine,
            tmpDir, perSentenceMap, completedCountRef,
            videoLanguage: detectedLanguage, glossary,
          })
        )
      ),
    ]);

    if (perSentenceMap.size === 0) throw new Error("فشل معالجة جميع الجمل");

    const finalSentences = getJob(jobId)?.sentences ?? [];
    const totalAudioDuration = finalSentences.reduce((sum, s) => sum + (s.audioDuration ?? 0), 0);

    updateJob(jobId, {
      status:           "completed",
      progress:         `✅ ${perSentenceMap.size}/${total} جملة جاهزة للتشغيل`,
      suggestedRate:    1.0,
      audioDurationSec: totalAudioDuration,
    });

    logger.info({ jobId, ready: perSentenceMap.size, total }, "Parallel processing complete");

  } catch (err: any) {
    const msg = err?.message || "خطأ غير معروف";
    logger.error({ jobId, err: msg }, "Parallel processing failed");
    updateJob(jobId, { status: "failed", progress: `❌ ${msg}`, error: msg });
  } finally {
    try { if (existsSync(audioInputPath)) await unlink(audioInputPath); } catch {}
  }
}
