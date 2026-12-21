import type {
  LLMCompletionRequest,
  LLMCompletionResponse,
  LLMProvider,
} from "./provider.ts";

interface GeminiGenerateResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
  error?: { message?: string; status?: string };
}

/** Native fetch-based Google Gemini API provider (`GEMINI_API_KEY`). */
export class GeminiProvider implements LLMProvider {
  readonly name = "gemini";

  constructor(
    private readonly apiKey: string,
    readonly model: string = "gemini-2.5-pro"
  ) {
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY is required to use GeminiProvider");
    }
  }

  async complete(
    request: LLMCompletionRequest
  ): Promise<LLMCompletionResponse> {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": this.apiKey,
      },
      signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: request.system }],
        },
        contents: request.messages.map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
        generationConfig: {
          maxOutputTokens: request.maxTokens ?? 4096,
          temperature: request.temperature ?? 0,
        },
      }),
    });

    const rawText = await response.text();
    let body: GeminiGenerateResponse;
    try {
      body = JSON.parse(rawText) as GeminiGenerateResponse;
    } catch {
      throw new Error(
        `Gemini API non-JSON response (${response.status}): ${rawText.slice(0, 300)}`
      );
    }
    if (!response.ok) {
      throw new Error(
        `Gemini API error (${response.status}): ${body.error?.message ?? JSON.stringify(body)}`
      );
    }

    const parts = body.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .map((p) => p.text ?? "")
      .filter(Boolean)
      .join("\n");

    const inputTokens = body.usageMetadata?.promptTokenCount ?? 0;
    const outputTokens = body.usageMetadata?.candidatesTokenCount ?? 0;
    const totalTokens =
      body.usageMetadata?.totalTokenCount ?? inputTokens + outputTokens;

    return {
      text,
      model: this.model,
      usage: { inputTokens, outputTokens, totalTokens },
    };
  }
}
