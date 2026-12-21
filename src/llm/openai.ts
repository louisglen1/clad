import type {
  LLMCompletionRequest,
  LLMCompletionResponse,
  LLMProvider,
} from "./provider.ts";

interface OpenAIChatResponse {
  model?: string;
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: { message?: string };
}

/**
 * Native fetch-based OpenAI Chat Completions provider.
 * Also supports OpenAI-compatible endpoints (OpenRouter, Ollama, vLLM) via `baseUrl`.
 */
export class OpenAIProvider implements LLMProvider {
  readonly name = "openai";

  constructor(
    private readonly apiKey: string,
    readonly model: string = "gpt-4.1",
    private readonly baseUrl: string = "https://api.openai.com/v1"
  ) {
    if (!apiKey) {
      throw new Error("OPENAI_API_KEY is required to use OpenAIProvider");
    }
  }

  async complete(
    request: LLMCompletionRequest
  ): Promise<LLMCompletionResponse> {
    const endpoint = `${this.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
      },
      signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({
        model: this.model,
        max_tokens: request.maxTokens ?? 4096,
        temperature: request.temperature ?? 0,
        messages: [
          { role: "system", content: request.system },
          ...request.messages,
        ],
      }),
    });

    const rawText = await response.text();
    let body: OpenAIChatResponse;
    try {
      body = JSON.parse(rawText) as OpenAIChatResponse;
    } catch {
      throw new Error(
        `OpenAI API non-JSON response (${response.status}): ${rawText.slice(0, 300)}`
      );
    }
    if (!response.ok) {
      throw new Error(
        `OpenAI API error (${response.status}): ${body.error?.message ?? JSON.stringify(body)}`
      );
    }

    const text = body.choices?.[0]?.message?.content ?? "";
    const inputTokens = body.usage?.prompt_tokens ?? 0;
    const outputTokens = body.usage?.completion_tokens ?? 0;
    const totalTokens = body.usage?.total_tokens ?? inputTokens + outputTokens;

    return {
      text,
      model: body.model ?? this.model,
      usage: { inputTokens, outputTokens, totalTokens },
    };
  }
}
