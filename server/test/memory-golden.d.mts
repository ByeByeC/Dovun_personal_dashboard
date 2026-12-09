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
