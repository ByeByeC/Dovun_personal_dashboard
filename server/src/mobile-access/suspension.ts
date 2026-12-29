import { runtimeEnv } from '../shared/runtime-env.js';

const controls = ['pairing', 'writes', 'execution'] as const;
type Control = typeof controls[number];

// Local operational override only. Never edit grants or the task database
// to pause a pilot. An unknown switch must not accidentally reopen access.
export function suspended(control: Control) {
  const values = (runtimeEnv('MOBILE_PAUSE') ?? '').split(',').map(value => value.trim()).filter(Boolean);
  return values.includes(control) || values.some(value => !controls.some(item => value === item));
}
