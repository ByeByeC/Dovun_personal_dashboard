import { expect, it } from 'vitest';
import { showCommandReceipt } from './harness-receipt.js';

const options = { waitingForStart: false, startCommandId: 'start' };

it('hides an accepted send once that command is already in the transcript', () => {
  const receipt = { commandId: 'command-2' };
  expect(showCommandReceipt(receipt, new Set(), [], options)).toBe(true);
  expect(showCommandReceipt(receipt, new Set(['command-2']), [], options)).toBe(false);
  expect(showCommandReceipt(receipt, new Set(), ['command-2'], options)).toBe(false);
  expect(showCommandReceipt(receipt, new Set(), [], { waitingForStart: false, startCommandId: 'command-2' })).toBe(false);
  expect(showCommandReceipt(null, new Set(), [], options)).toBe(false);
});
