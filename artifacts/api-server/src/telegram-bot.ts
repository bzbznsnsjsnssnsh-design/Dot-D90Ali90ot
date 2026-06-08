/**
 * Telegram bot — connected to the same /api/agent/chat endpoint.
 * Conversation memory is per chat-id, stored in-memory (cleared on restart).
 */

const TELEGRAM_TOKEN = "8688501443:AAHWE6pq_chXPtAUB_tQgo4mcjX_7xH3uC0";
const API_BASE = `http://localhost:${process.env.PORT || 8080}/api`;

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number; first_name?: string };
    text?: string;
  };
}

let offset = 0;
let running = true;

async function tgRequest(method: string, body?: object): Promise<any> {
  const resp = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return resp.json();
}

async function sendMessage(chatId: number, text: string) {
  await tgRequest("sendMessage", { chat_id: chatId, text });
}

async function handleMessage(msg: NonNullable<TelegramUpdate["message"]>) {
  const text = msg.text?.trim();
  const chatId = msg.chat.id;
  const sessionId = `tg-${chatId}`;

  if (!text) return;

  if (text === "/start") {
    await sendMessage(
      chatId,
      `مرحباً ${msg.chat.first_name || ""}! 👋\nأنا مساعد مترجم الفيديو الذكي.\nيمكنك سؤالي عن الترجمة، شرح المعاني، أو أي شيء آخر.\n\n/clear — مسح تاريخ المحادثة`
    );
    return;
  }

  if (text === "/clear") {
    await fetch(`${API_BASE}/agent/chat/${sessionId}`, { method: "DELETE" });
    await sendMessage(chatId, "✅ تم مسح تاريخ المحادثة.");
    return;
  }

  // Send to agent endpoint
  try {
    const resp = await fetch(`${API_BASE}/agent/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text, sessionId }),
    });
    const data = await resp.json() as Record<string, unknown>;
    await sendMessage(chatId, String((data as any).reply || (data as any).error || "حدث خطأ غير متوقع."));
  } catch {
    await sendMessage(chatId, "❌ تعذّر الاتصال بالمساعد. حاول مرة أخرى.");
  }
}

async function pollLoop() {
  console.log("[Telegram] Bot started — polling...");
  while (running) {
    try {
      const result = await tgRequest("getUpdates", {
        offset,
        timeout: 25,
        allowed_updates: ["message"],
      });

      if (result.ok && Array.isArray(result.result)) {
        for (const update of result.result as TelegramUpdate[]) {
          offset = update.update_id + 1;
          if (update.message) {
            handleMessage(update.message).catch(() => {});
          }
        }
      }
    } catch {
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

export function startTelegramBot() {
  pollLoop().catch(err => {
    console.error("[Telegram] Bot crashed:", err);
  });
}

export function stopTelegramBot() {
  running = false;
}
