export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface UsageSnapshot {
  requests: number;
  errors: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  lastModel?: string;
  lastRequestAt?: number;
  lastError?: string;
  lastUsage?: ChatUsage;
}

export class UsageTracker {
  private snapshot: UsageSnapshot = {
    requests: 0,
    errors: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };

  recordRequest(model: string, usage: ChatUsage | undefined, at: number = Date.now()): void {
    this.snapshot.requests += 1;
    this.snapshot.lastModel = model;
    this.snapshot.lastRequestAt = at;
    if (usage) {
      this.snapshot.lastUsage = { ...usage };
      this.snapshot.promptTokens += usage.promptTokens;
      this.snapshot.completionTokens += usage.completionTokens;
      this.snapshot.totalTokens += usage.totalTokens;
    }
  }

  recordError(model: string, error: unknown, at: number = Date.now()): void {
    this.snapshot.errors += 1;
    this.snapshot.lastModel = model;
    this.snapshot.lastRequestAt = at;
    this.snapshot.lastError = error instanceof Error ? error.message : String(error);
  }

  get(): UsageSnapshot {
    return { ...this.snapshot };
  }
}
