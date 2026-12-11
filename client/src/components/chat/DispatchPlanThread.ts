import { createContext } from 'react';
import type { ChatMessage } from '@/chat.js';

export const DispatchPlanThread = createContext<{
  conversationId: string;
  visit: string;
  messages: ChatMessage[];
} | null>(null);
