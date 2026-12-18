enum MessageRole {
  User = "user",
  Assistant = "assistant",
  System = "system",
}

interface Message {
  id: string;
  role: MessageRole;
  content: string;
  createdAt: Date;
  metadata?: Record<string, unknown>;
}

interface ConversationConfig {
  model: string;
  maxTokens: number;
  temperature: number;
  stream: boolean;
}

type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

interface ApiError {
  type: string;
  title: string;
  status: number;
  detail: string;
}

function isApiError(value: unknown): value is ApiError {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    "status" in value &&
    typeof (value as ApiError).status === "number"
  );
}

class Conversation<T extends Message = Message> {
  private messages: T[] = [];
  private readonly config: ConversationConfig;

  constructor(config: Partial<ConversationConfig> = {}) {
    this.config = {
      model: config.model ?? "claude-opus-4-5-20251101",
      maxTokens: config.maxTokens ?? 4096,
      temperature: config.temperature ?? 0.7,
      stream: config.stream ?? true,
    };
  }

  addMessage(message: T): void {
    this.messages.push(message);
  }

  getMessages(): ReadonlyArray<T> {
    return this.messages;
  }

  getLastByRole(role: MessageRole): T | undefined {
    return [...this.messages].reverse().find((m) => m.role === role);
  }

  async send(content: string): Promise<ApiResult<T>> {
    try {
      const response = await fetch("/api/messages", {
        method: "POST",
        body: JSON.stringify({ content, ...this.config }),
      });

      if (!response.ok) {
        const error = await response.json();
        if (isApiError(error)) return { ok: false, error };
        return { ok: false, error: { type: "unknown", title: "Unknown", status: response.status, detail: "Unexpected error" } };
      }

      const data = (await response.json()) as T;
      this.addMessage(data);
      return { ok: true, data };
    } catch {
      return { ok: false, error: { type: "network", title: "Network Error", status: 0, detail: "Failed to connect" } };
    }
  }
}

export { Conversation, MessageRole, type Message, type ApiResult, type ApiError };
