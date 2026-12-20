import type { z } from "zod";

export interface LLMMessage {
  role: "user" | "assistant";
  content: string;
}

export interface LLMCompletionRequest {
  system: string;
  messages: LLMMessage[];
  maxTokens?: number;
  temperature?: number;
}

export interface LLMUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface LLMCompletionResponse {
  text: string;
  model: string;
  usage: LLMUsage;
}

export interface LLMProvider {
  readonly name: string;
  readonly model: string;
  complete(request: LLMCompletionRequest): Promise<LLMCompletionResponse>;
}

/**
 * Extracts a JSON object from an LLM response (handles raw JSON or ```json fenced blocks)
 * and validates it against a Zod schema.
 */
export async function completeStructuredJson<T extends z.ZodTypeAny>(
  provider: LLMProvider,
  request: LLMCompletionRequest,
  schema: T
): Promise<{ data: z.infer<T>; usage: LLMUsage; model: string }> {
  const res = await provider.complete(request);
  const raw = res.text.trim();

  const fenceMatch = raw.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  const jsonText = fenceMatch ? fenceMatch[1]!.trim() : raw;

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(
      `Subagent returned invalid JSON (${err instanceof Error ? err.message : String(err)}): ${jsonText.slice(0, 300)}`
    );
  }

  return {
    data: schema.parse(parsed),
    usage: res.usage,
    model: res.model,
  };
}

export type MockHandler = (
  request: LLMCompletionRequest,
  callIndex: number
) => string;

/** Deterministic mock provider for unit tests and offline dry-runs. */
export class MockLLMProvider implements LLMProvider {
  readonly name = "mock";
  readonly model = "mock-verifier-v1";
  private callIndex = 0;

  constructor(private readonly handler: MockHandler) {}

  async complete(
    request: LLMCompletionRequest
  ): Promise<LLMCompletionResponse> {
    const text = this.handler(request, this.callIndex++);
    return {
      text,
      model: this.model,
      usage: {
        inputTokens: Math.ceil(request.system.length / 4),
        outputTokens: Math.ceil(text.length / 4),
        totalTokens:
          Math.ceil(request.system.length / 4) + Math.ceil(text.length / 4),
      },
    };
  }
}
