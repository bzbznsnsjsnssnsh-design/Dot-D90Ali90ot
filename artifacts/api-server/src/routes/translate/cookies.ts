import { writeFile, unlink, access, readFile } from "fs/promises";
import { join } from "path";
import { tmpdir, homedir } from "os";
import { constants, existsSync } from "fs";
import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

const _pythonLibsBin = join(homedir(), "workspace", ".pythonlibs", "bin");
const YT_DLP_BIN = existsSync(join(_pythonLibsBin, "yt-dlp"))
  ? join(_pythonLibsBin, "yt-dlp")
  : "yt-dlp";

const COOKIES_FILE = join(tmpdir(), "yt-cookies.txt");

export interface CookieInfo {
  isLoggedIn: boolean;
  timezone:   string | null;
  expiryDate: string | null;
  lineCount:  number;
}

export function getCookiesPath(): string {
  return COOKIES_FILE;
}

export async function hasCookies(): Promise<boolean> {
  try {
    await access(COOKIES_FILE, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export function extractCookieInfo(content: string): CookieInfo {
  const lines = content.split("\n").filter(l => l.trim() && !l.startsWith("#"));
  let isLoggedIn     = false;
  let timezone:   string | null = null;
  let expiryTs:   number | null = null;

  for (const line of lines) {
    const parts = line.split("\t");
    if (parts.length < 7) continue;
    const expiry = parts[4];
    const name   = parts[5];
    const value  = parts[6] ?? "";

    if (["LOGIN_INFO", "SAPISID", "__Secure-1PAPISID", "SID"].includes(name)) {
      isLoggedIn = true;
    }

    if (name === "PREF") {
      const m = value.match(/tz=([^&]+)/);
      if (m) timezone = m[1].replace(".", "/");
    }

    if ((name === "SID" || name === "__Secure-1PSID") && !expiryTs) {
      const ts = parseInt(expiry, 10);
      if (!isNaN(ts) && ts > 1_000_000_000) expiryTs = ts;
    }
  }

  let expiryDate: string | null = null;
  if (expiryTs) {
    try {
      expiryDate = new Date(expiryTs * 1000).toLocaleDateString("ar-EG", {
        year: "numeric", month: "long", day: "numeric",
      });
    } catch { /* ignore */ }
  }

  return { isLoggedIn, timezone, expiryDate, lineCount: lines.length };
}

export async function getCookieInfo(): Promise<CookieInfo | null> {
  try {
    const content = await readFile(COOKIES_FILE, "utf-8");
    return extractCookieInfo(content);
  } catch {
    return null;
  }
}

export async function saveCookies(content: string): Promise<CookieInfo> {
  const lines = content.split("\n").map(l => l.trim()).filter(Boolean);
  const hasCookieLines = lines.some(l => l.includes(".youtube.com") || l.includes("google.com"));

  if (!hasCookieLines) {
    throw new Error("ملف الكوكيز لا يحتوي على كوكيز يوتيوب أو جوجل صحيحة");
  }

  await writeFile(COOKIES_FILE, content, "utf-8");
  return extractCookieInfo(content);
}

/** نتيجة التحقق */
export type ValidateResult =
  | { status: "valid" }
  | { status: "bot_suspected"; warning: string }
  | { status: "invalid"; error: string }
  | { status: "error"; error: string };

export async function validateCookies(): Promise<ValidateResult> {
  try {
    await execFileAsync(
      YT_DLP_BIN,
      [
        "--cookies", COOKIES_FILE,
        "--js-runtimes", "node",
        "--print", "title",
        "--no-playlist",
        "https://www.youtube.com/watch?v=jNQXAC9IVRw",
      ],
      { timeout: 40_000, encoding: "utf8" as BufferEncoding },
    );
    return { status: "valid" };
  } catch (err: any) {
    const stderr: string = typeof err?.stderr === "string"
      ? err.stderr
      : (err?.stderr ? Buffer.from(err.stderr).toString("utf8") : "");
    const msg: string = stderr + (err?.message ?? "");
    const lower = msg.toLowerCase();

    // With --js-runtimes node, n-challenge is solved, so "sign in" / "bot" truly means auth problem
    if (lower.includes("sign in") || lower.includes("login required")
        || lower.includes("not a bot") || lower.includes("confirm you")
        || lower.includes("unusual activity") || lower.includes("private video")) {
      return { status: "invalid", error: "الكوكيز لا تحتوي على بيانات تسجيل دخول — أضف كوكيز SID أو __Secure-1PSID" };
    }
    if (lower.includes("only images") || lower.includes("no video formats")) {
      return { status: "bot_suspected", warning: "يوتيوب يحجب التنزيل من السيرفر — الكوكيز موجودة لكن قد لا تكفي" };
    }
    return { status: "error", error: "تعذّر التحقق: " + msg.slice(0, 120) };
  }
}

export async function deleteCookies(): Promise<void> {
  try {
    await unlink(COOKIES_FILE);
  } catch { /* ignore */ }
}
