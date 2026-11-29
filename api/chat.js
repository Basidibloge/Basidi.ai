export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 50000);

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    const fastMode = body.fastMode !== false;

    const rawMessages =
      Array.isArray(body.messages) && body.messages.length > 0
        ? body.messages
        : body.prompt
        ? [{ role: "user", content: String(body.prompt) }]
        : [];

    const sliced = rawMessages
      .slice(fastMode ? -2 : -6)
      .filter((m) => m && typeof m.content === "string" && m.content.trim());

    if (!sliced.length) {
      clearTimeout(timeoutId);
      return res.status(400).json({ error: "الرسالة فارغة." });
    }

    if (!apiKey) {
      clearTimeout(timeoutId);
      return res.status(500).json({ error: "مفتاح GEMINI_API_KEY غير مضاف في Vercel." });
    }

    const contents = sliced.map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.content).slice(0, 4000) }]
    }));

    const model = "gemini-2.5-flash";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;

    const upstream = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        contents,
        ...(fastMode
          ? { systemInstruction: { parts: [{ text: "أجب بإيجاز ووضوح وسرعة." }] } }
          : {}),
        generationConfig: {
          temperature: fastMode ? 0.5 : 0.7,
          maxOutputTokens: fastMode ? 450 : 950
        }
      })
    });

    if (!upstream.ok || !upstream.body) {
      const errText = await upstream.text().catch(() => "");
      clearTimeout(timeoutId);
      return res.status(upstream.status || 502).json({
        error: errText || `خطأ من Gemini (${upstream.status})`
      });
    }

    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive"
    });

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const jsonStr = trimmed.slice(5).trim();
        if (!jsonStr || jsonStr === "[DONE]") continue;

        try {
          const parsed = JSON.parse(jsonStr);
          const chunkText =
            parsed?.candidates?.[0]?.content?.parts
              ?.map((p) => p.text || "")
              .join("") || "";
          if (chunkText) {
            res.write(chunkText);
          }
        } catch {
          // تجاهل جزء غير مكتمل في انتظار باقي السطر
        }
      }
    }

    clearTimeout(timeoutId);
    return res.end();
  } catch (error) {
    clearTimeout(timeoutId);
    const msg =
      error?.name === "AbortError"
        ? "انتهت مهلة الانتظار أثناء البث، أعد المحاولة."
        : "خطأ في الاتصال بالخادم: " + (error?.message || "");
    if (!res.headersSent) {
      return res.status(500).json({ error: msg });
    }
    res.write(`\n[${msg}]`);
    return res.end();
  }
}
