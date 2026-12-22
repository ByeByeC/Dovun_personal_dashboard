/** An accepted send stays on the composer only until that command is already in the transcript. */
export function showCommandReceipt(
  receipt: { commandId: string } | null,
  confirmed: ReadonlySet<string>,
  outgoingIds: readonly string[],
  options: { waitingForStart: boolean; startCommandId?: string },
) {
  if (!receipt || confirmed.has(receipt.commandId) || outgoingIds.includes(receipt.commandId)) return false;
  return options.waitingForStart || receipt.commandId !== options.startCommandId;
}
