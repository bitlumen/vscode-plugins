import type * as vscode from 'vscode';

export type Role = 'completion' | 'nextEdit';
export type Protocol = 'chat' | 'responses' | 'fim';

export interface Connection {
  endpoint: string;
  protocol: Protocol;
  model: string;
  apiKey?: string;
  timeoutMs: number;
  maxTokens: number;
  stream: boolean;
}

export interface Prompt {
  system: string;
  user: string;
  prefix?: string;
  suffix?: string;
}

export interface Result {
  text: string;
  usage?: { input: number; output: number };
}

export interface Runtime {
  allowed(doc: vscode.TextDocument, role: Role): boolean;
  query(role: Role, prompt: Prompt, signal: AbortSignal, manual?: boolean): Promise<string | undefined>;
  accepted(role: Role): void;
  cacheHit(role: Role): void;
  busy(role: Role): boolean;
}
