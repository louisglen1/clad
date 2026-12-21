import type {
  LLMCompletionRequest,
  LLMCompletionResponse,
  LLMProvider,
} from "./provider.ts";

interface AnthropicApiResponse {
  model?: string;
  content?: Array<{ type: string; text?: string }>;
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { type?: string; message?: string };
}

export class AnthropicProvider implements LLMProvider {
  readonly name = "anthropic";

  constructor(
    private readonly apiKey: string,
    readonly model: string = "claude-sonnet-4-5"
  ) {
    if (!apiKey) {
      throw new Error(
        "ANTHROPIC_API_KEY is required to use AnthropicProvider"
      );
    }
  }

  async complete(
    request: LLMCompletionRequest
  ): Promise<LLMCompletionResponse> {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({
        model: this.model,
        max_tokens: request.maxTokens ?? 4096,
        temperature: request.temperature ?? 0,
        system: request.system,
        messages: request.messages,
      }),
    });

    const rawText = await response.text();
    let body: AnthropicApiResponse;
    try {
      body = JSON.parse(rawText) as AnthropicApiResponse;
    } catch {
      throw new Error(
        `Anthropic API non-JSON response (${response.status}): ${rawText.slice(0, 300)}`
      );
    }
    if (!response.ok) {
      throw new Error(
        `Anthropic API error (${response.status}): ${body.error?.message ?? JSON.stringify(body)}`
      );
    }

    const text = (body.content ?? [])
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text!)
      .join("\n");

    const inputTokens = body.usage?.input_tokens ?? 0;
    const outputTokens = body.usage?.output_tokens ?? 0;

    return {
      text,
      model: body.model ?? this.model,
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
      },
    };
  }
}
