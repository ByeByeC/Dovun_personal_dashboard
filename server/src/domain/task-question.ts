import { z } from 'zod';

export const taskQuestionInput = z.object({
  title: z.string().max(2_000),
  notes: z.string().max(24_000),
  question: z.string().trim().min(1).max(2_000),
  target: z.object({
    source: z.enum(['api', 'kimi-code']),
    profileId: z.string().nullable(),
    name: z.string(),
    model: z.string(),
    origin: z.string(),
    version: z.string(),
  }).strict(),
}).strict();

export type TaskQuestionInput = z.infer<typeof taskQuestionInput>;
export type QuestionTarget = TaskQuestionInput['target'];
export type TaskAnswer = { id: string; question: string; answer: string; createdAt: string };
export type QuestionContext = { workspaceId: string; target: QuestionTarget | null; subscriptions: QuestionTarget[]; answers: TaskAnswer[] };
