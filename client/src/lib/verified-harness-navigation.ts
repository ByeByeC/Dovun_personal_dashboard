import { createContext } from 'react';
import type { HarnessSessionTarget } from './harness-navigation.js';

export type VerifyHarnessTarget = (current: () => boolean) => Promise<HarnessSessionTarget | null>;
export const VerifiedHarnessNavigation = createContext<(
  verify: VerifyHarnessTarget, signal: AbortSignal
) => Promise<'opened' | 'cancelled' | 'unavailable'>>(async () => 'unavailable');
