import { PoolId, ProviderThinkResult, TransportId } from "../types.js";

export interface ProviderCallOptions {
  timeoutMs?: number;
  stabilityMs?: number;
  chatUrl?: string;
  startNewChat?: boolean;
}

export interface ThinkingProvider {
  readonly id: PoolId;
  readonly transport: TransportId;
  think(prompt: string, opts?: ProviderCallOptions): Promise<ProviderThinkResult>;
  summarize(prompt: string, opts?: ProviderCallOptions): Promise<ProviderThinkResult>;
}
