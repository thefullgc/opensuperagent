export interface LlmConfig {
  provider: string;
  protocol?: "openai-compatible" | "anthropic";
  baseUrl: string;
  apiKey: string;
  routerModel: string;
  workerModel: string;
  maxTokens?: number;
  contextWindow?: number;
  reasoning?: boolean;
  thinkingLevel?: "off" | "low" | "medium" | "high";
  inputCostPer1M?: number;
  outputCostPer1M?: number;
}

export interface ChatTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}
