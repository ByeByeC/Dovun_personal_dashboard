export const meta = { name: 'dovun-control-probe', description: 'Zero-model check of detached runs, status and notifications' };
if (args.mode === 'fail') throw new Error('Intentional Dovun control probe failure');
if (args.mode === 'hold') await checkpoint('Dovun control probe: waiting until stopped', { kind: 'confirm' });
return { ok: true, modelCalls: 0 };
