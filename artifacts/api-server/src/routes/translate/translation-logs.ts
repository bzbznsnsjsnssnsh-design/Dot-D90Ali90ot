// ── Translation Log Store ─────────────────────────────────────────────────────
// In-memory circular buffer — last 500 translation operations

export interface TranslationLogEntry {
  id:               number;
  timestamp:        string;       // ISO 8601
  engine:           string;
  videoLanguage:    string;
  originalText:     string;
  prevSentence:     string;
  nextSentence:     string;
  finalPrompt:      string;
  translation:      string;
  responseTimeMs:   number;
  status:           "success" | "error";
  errorMessage?:    string;
}

const MAX_LOGS = 500;
let   logCounter = 0;
const logBuffer: TranslationLogEntry[] = [];

export function addTranslationLog(entry: Omit<TranslationLogEntry, "id">): void {
  logCounter++;
  const full: TranslationLogEntry = { id: logCounter, ...entry };
  logBuffer.push(full);
  if (logBuffer.length > MAX_LOGS) logBuffer.shift();
}

export function getTranslationLogs(): TranslationLogEntry[] {
  return [...logBuffer];
}

export function clearTranslationLogs(): void {
  logBuffer.length = 0;
}
