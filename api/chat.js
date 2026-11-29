export default async function handler(req, res) {
  // إعدادات CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  // معالجة طلبات OPTIONS
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  // اختبار API عند فتح الرابط
  if (req.method === "GET") {
    return res.status(200).json({
      success: true,
      message: "Gemini API is working",
      methods: ["GET", "POST", "OPTIONS"]
    });
  }

  // رفض الطرق غير المدعومة
  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      error: "Method not allowed. Use POST."
    });
  }

  const apiKey = String(
    process.env.GEMINI_API_KEY || ""
  ).trim();

  if (!apiKey) {
    return res.status(500).json({
      error: "مفتاح GEMINI_API_KEY غير مضاف في Vercel."
    });
  }

  let timeoutId;
  let upstream;
  let clientDisconnected = false;

  const controller = new AbortController();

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
      try {
        body = JSON.parse(body);
      } catch {
        return res.status(400).json({
          error: "بيانات JSON غير صحيحة."
        });
      }
    }

    body = body || {};

    const fastMode = body.fastMode !== false;

    const rawMessages =
      Array.isArray(body.messages) && body.messages.length
        ? body.messages
        : body.prompt
        ? [{
            role: "user",
            content: String(body.prompt)
          }]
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
        message.role === "assistant" ||
        message.role === "model"
          ? "model"
          : "user";

      const content = message.content
        .trim()
        .slice(0, 8000);

      const last = contents[contents.length - 1];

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
    while (
      contents.length &&
      contents[0].role === "model"
    ) {
      contents.shift();
    }

    if (
      !contents.length ||
      contents[contents.length - 1].role !== "user"
    ) {
      return res.status(400).json({
        error: "يجب إرسال رسالة مستخدم صالحة."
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

    // إرسال الطلب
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
          parts: [{
            text: fastMode
              ? "أجب باللغة التي يستخدمها المستخدم. كن واضحاً ومباشراً وسريعاً."
              : "أجب باللغة التي يستخدمها المستخدم. قدم إجابات دقيقة ومفصلة وواضحة."
          }]
        },

        generationConfig: {
          temperature: fastMode ? 0.5 : 0.7,
          maxOutputTokens: fastMode ? 600 : 1500
        }
      })
    });

    // معالجة أخطاء Gemini
    if (!upstream.ok || !upstream.body) {
      const errorText = await upstream.text().catch(() => "");

      let errorMessage = errorText;

      try {
        const parsed = JSON.parse(errorText);
        errorMessage =
          parsed?.error?.message || errorText;
      } catch {}

      return res.status(upstream.status || 502).json({
        error:
          errorMessage || "تعذر الاتصال بخدمة Gemini."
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

    // استخراج النص من أحداث Gemini
    function processEvent(event) {
      const dataLines = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"));

      for (const line of dataLines) {
        const jsonStr = line.slice(5).trim();

        if (!jsonStr || jsonStr === "[DONE]") {
          continue;
        }

        try {
          const parsed = JSON.parse(jsonStr);
          const candidate = parsed?.candidates?.[0];
          const parts = candidate?.content?.parts || [];

          const text = parts
            .filter((part) => !part.thought)
            .map((part) => part.text || "")
            .join("");

          if (text && !res.destroyed) {
            res.write(text);
          }

          if (
            candidate?.finishReason === "SAFETY" &&
            !res.destroyed
          ) {
            res.write("\nتم إيقاف الإجابة بسبب قيود الأمان.");
          }
        } catch {
          // تجاهل الأحداث غير الصالحة
        }
      }
    }

    // قراءة البث
    while (true) {
      const { done, value } = await reader.read();

      if (clientDisconnected || res.destroyed) {
        break;
      }

      if (done) {
        buffer += decoder.decode();
        break;
      }

      buffer += decoder.decode(value, {
        stream: true
      });

      const events = buffer.split(/\r?\n\r?\n/);

      buffer = events.pop() || "";

      for (const event of events) {
        if (clientDisconnected || res.destroyed) {
          break;
        }

        processEvent(event);
      }
    }

    // معالجة آخر حدث
    if (
      buffer.trim() &&
      !clientDisconnected &&
      !res.destroyed
    ) {
      processEvent(buffer);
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
        : "خطأ في الخادم: " +
          (error?.message || "غير معروف");

    if (!res.headersSent) {
      return res.status(500).json({
        error: message
      });
    }

    if (!res.destroyed) {
      res.end("\n" + message);
    }

  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }

    if (upstream?.body && !clientDisconnected) {
      try {
        await upstream.body.cancel();
      } catch {}
    }
  }
}
