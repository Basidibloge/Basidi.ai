
export default async function handler(req, res) {
  // إعدادات CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const apiKey = String(process.env.GEMINI_API_KEY || "").trim();

  if (!apiKey) {
    return res.status(500).json({
      error: "مفتاح GEMINI_API_KEY غير مضاف في Vercel."
    });
  }

  let timeoutId;
  let upstream;
  let clientDisconnected = false;

  const controller = new AbortController();

  // إيقاف الاتصال إذا أغلق المستخدم الصفحة
  req.on("aborted", () => {
    clientDisconnected = true;
    controller.abort();
  });

  res.on("close", () => {
    if (!res.writableEnded) {
      clientDisconnected = true;
      controller.abort();
    }
  });

  try {
    // قراءة البيانات
    let body = req.body;

    if (typeof body === "string") {
      body = JSON.parse(body);
    }

    body = body || {};

    const fastMode = body.fastMode !== false;

    const rawMessages =
      Array.isArray(body.messages) && body.messages.length
        ? body.messages
        : body.prompt
        ? [{ role: "user", content: String(body.prompt) }]
        : [];

    // تنظيف الرسائل
    const messages = rawMessages
      .filter(
        (m) =>
          m &&
          typeof m.content === "string" &&
          m.content.trim()
      )
      .slice(fastMode ? -2 : -10);

    if (!messages.length) {
      return res.status(400).json({
        error: "الرسالة فارغة."
      });
    }

    // تحويل الرسائل إلى صيغة Gemini
    const contents = [];

    for (const message of messages) {
      const role =
        message.role === "assistant" || message.role === "model"
          ? "model"
          : "user";

      const content = message.content.trim().slice(0, 8000);

      const last = contents[contents.length - 1];

      // دمج الرسائل المتتالية من نفس النوع
      if (last && last.role === role) {
        last.parts[0].text += "\n" + content;
      } else {
        contents.push({
          role,
          parts: [{ text: content }]
        });
      }
    }

    // يجب أن تبدأ المحادثة برسالة المستخدم
    while (contents.length && contents[0].role === "model") {
      contents.shift();
    }

    if (!contents.length) {
      return res.status(400).json({
        error: "لا توجد رسالة مستخدم صالحة."
      });
    }

    // إعداد Gemini
    const model = "gemini-3.8-flash";

    const url =
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`;

    // مهلة الاتصال
    timeoutId = setTimeout(() => {
      controller.abort();
    }, 60000);

    // إرسال الطلب إلى Gemini
    upstream = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      signal: controller.signal,
      body: JSON.stringify({
        contents,

        systemInstruction: {
          parts: [
            {
              text: fastMode
                ? "أجب باللغة التي يستخدمها المستخدم. كن واضحاً ومباشراً وسريعاً."
                : "أجب باللغة التي يستخدمها المستخدم. قدم إجابات دقيقة ومفصلة وواضحة."
            }
          ]
        },

        generationConfig: {
          temperature: fastMode ? 0.5 : 0.7,
          maxOutputTokens: fastMode ? 600 : 1500
        }
      })
    });

    // فحص أخطاء Gemini
    if (!upstream.ok || !upstream.body) {
      const errorText = await upstream.text().catch(() => "");

      let errorMessage = errorText;

      try {
        const parsed = JSON.parse(errorText);
        errorMessage =
          parsed?.error?.message || errorText;
      } catch {}

      return res.status(upstream.status || 502).json({
        error: errorMessage || "تعذر الاتصال بخدمة Gemini."
      });
    }

    // إعداد البث المباشر
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();

    let buffer = "";

    // قراءة البيانات تدريجياً
    while (true) {
      const { done, value } = await reader.read();

      if (clientDisconnected) {
        break;
      }

      if (done) {
        buffer += decoder.decode();
        break;
      }

      buffer += decoder.decode(value, {
        stream: true
      });

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";

      for (const line of lines) {
        if (clientDisconnected) break;

        const trimmed = line.trim();

        if (!trimmed.startsWith("data:")) {
          continue;
        }

        const jsonStr = trimmed.slice(5).trim();

        if (!jsonStr || jsonStr === "[DONE]") {
          continue;
        }

        try {
          const parsed = JSON.parse(jsonStr);

          const candidate = parsed?.candidates?.[0];

          const parts = candidate?.content?.parts || [];

          const chunkText = parts
            .filter((part) => !part.thought)
            .map((part) => part.text || "")
            .join("");

          if (chunkText && !res.destroyed) {
            res.write(chunkText);
          }

          // معالجة حالات الحظر
          if (candidate?.finishReason === "SAFETY") {
            if (!res.destroyed) {
              res.write("\nتم إيقاف الإجابة بسبب قيود الأمان.");
            }
          }

        } catch (error) {
          // تجاهل السطر غير المكتمل
        }
      }
    }

    // معالجة آخر بيانات متبقية
    if (buffer.trim() && !clientDisconnected) {
      const trimmed = buffer.trim();

      if (trimmed.startsWith("data:")) {
        try {
          const parsed = JSON.parse(
            trimmed.slice(5).trim()
          );

          const parts =
            parsed?.candidates?.[0]?.content?.parts || [];

          const chunkText = parts
            .filter((part) => !part.thought)
            .map((part) => part.text || "")
            .join("");

          if (chunkText && !res.destroyed) {
            res.write(chunkText);
          }
        } catch {}
      }
    }

    if (!clientDisconnected && !res.destroyed) {
      res.end();
    }

  } catch (error) {
    if (clientDisconnected) {
      return;
    }

    const message =
      error?.name === "AbortError"
        ? "انتهت مهلة الاتصال. يرجى المحاولة مجدداً."
        : "خطأ في الخادم: " + (error?.message || "غير معروف");

    if (!res.headersSent) {
      return res.status(500).json({
        error: message
      });
    }

    if (!res.destroyed) {
      res.write("\n" + message);
      res.end();
    }

  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }

    if (upstream?.body) {
      try {
        await upstream.body.cancel();
      } catch {}
    }
  }
}
