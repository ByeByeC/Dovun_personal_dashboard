import type { Prisma } from '@prisma/client';
import { DomainError } from '../domain/task.js';
import { prisma } from '../infrastructure/prisma.js';
import { commandDigest } from './commands.js';
import type { DesktopConfirmationProof } from './desktop-owner-confirmation.js';

/** Who confirms or follows up on the Hub. A direct owner session needs no proof; a relayed desktop signs the exact facts. */
export type PersonalDeliveryAuthority =
  | { source: 'hub-owner' }
  | { source: 'replica'; desktopOwner: DesktopConfirmationProof | undefined };

/** A personal confirmation has no dispatch plan row beforehand; the timeline and turn identify it instead. */
export function personalDelegationFacts(line: string, seq: number, planHash: string) {
  return { planId: `personal:${line}:${seq}`, conversationId: line, planHash };
}

/** A follow-up signs the delivery it answers, the revision its owner saw and the exact action it carries,
 *  so the action and its text cannot change between the desktop and the Hub. */
export function personalResponseFacts(requestId: string, input: { dispatchId: string; revision: string; action: string; text?: string }) {
  return {
    planId: `delivery:${input.dispatchId}`, conversationId: requestId,
    planHash: commandDigest([input.revision, input.action, input.text ?? null]),
  };
}

/** Whether the grant a personal plan was built on is still the current one. Any other plan, or one that
 *  cannot be read, is not a personal delegation and stays outside this check. */
export async function personalGrantCurrent(db: Prisma.TransactionClient | typeof prisma, inputJson: string) {
  let input: { kind?: unknown; line?: unknown; workspaceGrant?: { id?: unknown; revision?: unknown } } | null = null;
  try { input = JSON.parse(inputJson); } catch { return true; }
  if (input?.kind !== 'personal') return true;
  const grant = typeof input.line === 'string'
    ? await db.personalWorkspaceGrant.findFirst({ where: { timelineId: input.line, status: 'active' } }) : null;
  return Boolean(grant) && input.workspaceGrant?.id === grant!.id && input.workspaceGrant.revision === grant!.revision;
}

/** A personal delegation starts only while the grant its plan was built on is still the current one. */
export async function assertPersonalGrantCurrent(db: Prisma.TransactionClient | typeof prisma, inputJson: string) {
  if (!await personalGrantCurrent(db, inputJson)) {
    throw new DomainError('WORKSPACE_GRANT_CHANGED', '工作区授权已撤销或已变化，未执行', 409);
  }
}
