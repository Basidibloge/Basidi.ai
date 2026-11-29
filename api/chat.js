export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: { message: "Method Not Allowed" } });
  }

  try {
    const apiKey = (process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) {
      return res.status(500).json({
        error: { message: "أضف GEMINI_API_KEY في Environment Variables داخل Vercel." }
      });
    }

    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const requestedModel = (body.model || "").trim();
    const fastMode = body.fastMode !== false;
    const incomingMessages = Array.isArray(body.messages)
      ? body.messages.slice(fastMode ? -4 : -8)
      : [];

    const systemMsg = incomingMessages.find((m) => m.role === "system");
    const contents = incomingMessages
      .filter((m) => m.role !== "system" && m.content)
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: String(m.content) }]
      }));

    const geminiPayload = {
      contents,
      generationConfig: {
        temperature: 0.6,
        maxOutputTokens: fastMode ? 700 : 1200
      },
      ...(systemMsg
        ? { systemInstruction: { parts: [{ text: String(systemMsg.content) }] } }
        : {})
    };

    const candidateModels = [
      requestedModel || "gemini-3.8-flash",
      "gemini-3.8-flash",
      "gemini-flash-latest"
    ].filter((m, idx, arr) => m && arr.indexOf(m) === idx);

    let lastError = null;

    for (const modelName of candidateModels) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent`;

      const upstream = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-goog-api-key": apiKey
        },
        body: JSON.stringify(geminiPayload)
      });

      const data = await upstream.json().catch(() => ({}));

      if (upstream.ok) {
        const replyText =
          data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ||
          "لم يصل رد واضح.";

        return res.status(200).json({
          model: modelName,
          choices: [{ message: { role: "assistant", content: replyText } }]
        });
      }

      const errMsg = data?.error?.message || `خطأ من الخادم (${upstream.status})`;
      lastError = { status: upstream.status, message: errMsg };

      const shouldRetryNextModel =
        upstream.status === 503 ||
        upstream.status === 429 ||
        upstream.status === 404 ||
        /high demand|overloaded|unavailable|quota|try again|no longer available|not found/i.test(errMsg);

      if (!shouldRetryNextModel) {
        return res.status(upstream.status).json({
          error: { message: errMsg }
        });
      }
    }

    return res.status(lastError?.status || 503).json({
      error: {
        message:
          lastError?.message ||
          "تعذر الاتصال بالنموذج حالياً، أعد المحاولة بعد قليل."
      }
    });
  } catch (err) {
    return res.status(500).json({ error: { message: err.message } });
  }
}
