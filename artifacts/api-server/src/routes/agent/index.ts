import { Router, type IRouter } from "express";

const router: IRouter = Router();

interface Message {
  role: "user" | "assistant";
  content: string;
}

// In-memory session store — cleared on server restart
const sessions = new Map<string, Message[]>();

function getOrCreateSession(sessionId: string): Message[] {
  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, []);
  }
  return sessions.get(sessionId)!;
}

const SYSTEM_PROMPT =
  "أنت مساعد ذكاء اصطناعي متخصص في تطبيق مترجم الفيديو العربي. " +
  "تساعد المستخدم على فهم الترجمة، شرح المعاني، والإجابة عن أسئلته باللغة العربية. " +
  "كن مختصراً ومفيداً. إذا سُئلت عن شيء خارج نطاق الترجمة، أجب بشكل طبيعي ومفيد.";

router.post("/agent/chat", async (req, res) => {
  const { message, sessionId, context } = req.body as {
    message?: string;
    sessionId?: string;
    context?: { videoTitle?: string; currentSentence?: string };
  };

  if (!message || typeof message !== "string" || !message.trim()) {
    res.status(400).json({ error: "الرسالة مطلوبة" });
    return;
  }

  const sid = sessionId || "default";
  const history = getOrCreateSession(sid);

  // Build context string
  const ctxParts: string[] = [];
  if (context?.videoTitle) ctxParts.push(`عنوان الفيديو: "${context.videoTitle}"`);
  if (context?.currentSentence) ctxParts.push(`الجملة المترجمة الحالية: "${context.currentSentence}"`);
  const ctxStr = ctxParts.length ? `\n[السياق الحالي: ${ctxParts.join(" | ")}]` : "";

  // Build full prompt with history
  const historyText = history
    .map(m => `${m.role === "user" ? "المستخدم" : "المساعد"}: ${m.content}`)
    .join("\n");

  const fullPrompt =
    SYSTEM_PROMPT +
    ctxStr +
    (historyText ? `\n\nتاريخ المحادثة:\n${historyText}` : "") +
    `\n\nالمستخدم: ${message.trim()}\nالمساعد:`;

  try {
    const resp = await fetch(
      `https://text.pollinations.ai/${encodeURIComponent(fullPrompt)}`,
      { signal: AbortSignal.timeout(30_000) }
    );

    const reply = resp.ok ? (await resp.text()).trim() : "";

    if (!reply) {
      res.status(502).json({ error: "لم يرد الذكاء الاصطناعي" });
      return;
    }

    // Save to history
    history.push({ role: "user", content: message.trim() });
    history.push({ role: "assistant", content: reply });

    // Keep last 20 messages to avoid memory growth
    if (history.length > 20) history.splice(0, history.length - 20);

    res.json({ reply, sessionId: sid });
  } catch {
    res.status(504).json({ error: "انتهت مهلة الاتصال بالذكاء الاصطناعي" });
  }
});

// Clear session
router.delete("/agent/chat/:sessionId", (req, res) => {
  sessions.delete(req.params.sessionId);
  res.json({ success: true });
});

export default router;
