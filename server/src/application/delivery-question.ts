import { z } from 'zod';

const question = z.object({
  dovun: z.literal('decision.v1'), question: z.string().trim().min(1).max(500),
  options: z.array(z.string().trim().min(1).max(100).regex(/^[^\p{Cc}\p{Cf}]+$/u)).min(2).max(6)
    .refine(values => new Set(values).size === values.length),
}).strict();

// Only a whole final answer can request a choice. Never execute text supplied by a worker.
export function deliveryQuestion(text: string) {
  if (text.length > 4096) return null;
  try { return question.safeParse(JSON.parse(text)).data ?? null; } catch { return null; }
}
