import { writeFile, unlink, access, readFile } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { constants } from "fs";

const GEMINI_COOKIES_FILE = join(tmpdir(), "gemini-cookies.txt");

export interface GeminiCookieInfo {
  hasAuth:    boolean;
  domain:     string | null;
  expiryDate: string | null;
  lineCount:  number;
}

export function getGeminiCookiesPath(): string {
  return GEMINI_COOKIES_FILE;
}

export async function hasGeminiCookies(): Promise<boolean> {
  try {
    await access(GEMINI_COOKIES_FILE, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export function extractGeminiCookieInfo(content: string): GeminiCookieInfo {
  const lines = content.split("\n").filter(l => l.trim() && !l.startsWith("#"));
  let hasAuth    = false;
  let domain:     string | null = null;
  let expiryTs:  number | null = null;

  for (const line of lines) {
    const parts = line.split("\t");
    if (parts.length < 7) continue;
    const expiry = parts[4];
    const name   = parts[5];

    if (["__Secure-1PSID", "SAPISID", "SID"].includes(name)) {
      hasAuth = true;
    }

    if (!domain && (parts[0].includes("google.com") || parts[0].includes("gemini"))) {
      domain = parts[0].replace(/^\./, "");
    }

    if (name === "__Secure-1PSID" && !expiryTs) {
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

  return { hasAuth, domain, expiryDate, lineCount: lines.length };
}

export async function getGeminiCookieInfo(): Promise<GeminiCookieInfo | null> {
  try {
    const content = await readFile(GEMINI_COOKIES_FILE, "utf-8");
    return extractGeminiCookieInfo(content);
  } catch {
    return null;
  }
}

export async function saveGeminiCookies(content: string): Promise<GeminiCookieInfo> {
  const hasGoogle = content.includes("google.com") || content.includes("gemini");
  const hasPSID   = content.includes("__Secure-1PSID") || content.includes("SAPISID") || content.includes("SID");

  if (!hasGoogle || !hasPSID) {
    throw new Error("ملف الكوكيز لا يحتوي على كوكيز Google/Gemini صحيحة");
  }

  await writeFile(GEMINI_COOKIES_FILE, content, "utf-8");
  return extractGeminiCookieInfo(content);
}

export async function deleteGeminiCookies(): Promise<void> {
  try {
    await unlink(GEMINI_COOKIES_FILE);
  } catch { /* ignore */ }
}
