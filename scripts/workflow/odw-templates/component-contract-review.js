export const meta = { name: 'component-contract-review', description: 'Audit Dovun desktop task-rail behavior across entry points without edits' };
phase('Read-only component review');
const result = await agent(
  'Read Dovun source only. Audit how desktop task details on Today, Lists, Inbox, and Planning inherit the resize handle. Trace the shared owner, identify route-dependent exceptions, and record concrete file and line evidence for each route. Propose acceptance tests for shared desktop behavior and the mobile/no-duplicate boundaries. Do not change files, launch services, access credentials, run external scripts, or contact third parties.',
  {
    label: 'Component contract reviewer',
    adapter: 'codex',
    model: args.model,
    permissions: 'read',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['owner', 'entryPoints', 'acceptance'],
      properties: {
        owner: { type: 'string', minLength: 1 },
        entryPoints: {
          type: 'array', minItems: 4,
          items: {
            type: 'object', additionalProperties: false,
            required: ['entry', 'evidence', 'finding'],
            properties: {
              entry: { type: 'string' }, evidence: { type: 'string' }, finding: { type: 'string' },
            },
          },
        },
        acceptance: { type: 'array', minItems: 1, items: { type: 'string' } },
      },
    },
  },
);
if (!result) throw new Error('The review did not provide a usable result; no implementation can start.');
return result;
