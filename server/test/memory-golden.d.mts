import type { Express } from 'express';

export type GoldenRequest =
  | { model: string; stream: boolean; messages: Array<{ role: string; content: unknown }>; tools: string[] }
  | { preview: true; messages: Array<{ role: string; content: unknown }> };
export type GoldenCase = { name: string; requests: GoldenRequest[] };
type GoldenStep = { toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> } | { text: string };

export function stableGoldenContent(value: unknown): unknown;
export function stableGoldenRequest(request: { model: string; stream: boolean; messages: Array<{ role: string; content: unknown }>; tools: Array<{ function: { name: string } }> }): GoldenRequest;
export function goldenScript(view: { messages: Array<{ role: string }> }): { text: string } | { toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> };
export const GOLDEN_FACT_CONTENT: Record<'work' | 'both', string>;
/** 重放固定的合成输入，返回捕获模型收到的请求。`prisma` 是不带个人记录拦截的基础客户端。 */
export function captureMemoryGolden(options: { app: Express; prisma: any }): Promise<GoldenCase[]>;

// 合成环境夹具的类型（实现在 memory-fixture.ts）。
export type CapturedRequest = { model: string; stream: boolean; messages: Array<{ role: string; content: unknown }>; tools: Array<{ function: { name: string } }> };
export const STAMP: string;
export function bulkMemories(): Array<{ id: string; kind: string; title: string; content: string; importance: number; topicId: string | null }>;
export function requestText(request: { messages: Array<{ content: unknown }> }): string;
export function stableRequest(request: CapturedRequest): GoldenRequest;
export type MemoryWorld = {
  db: any;
  timelineId: string;
  close(): Promise<void>;
  drainPersonal(): Promise<boolean>;
  personalPost(path: string, body: unknown): Promise<{ status: number; text: string; body: any }>;
  chat(input: { message: string; identityId?: 'work' | 'study'; conversationId?: string; topicId?: string | null }): Promise<{ status: number; requests: CapturedRequest[] }>;
  personal(question: string): Promise<{ requests: CapturedRequest[] }>;
};
export function startMemoryWorld(options: { app: Express; prisma: any; empty?: boolean }): Promise<MemoryWorld>;
