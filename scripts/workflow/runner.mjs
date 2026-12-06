// A deterministic workflow runner. It knows nothing about releases or commands.
function executionOrder({ id, version, nodes }) {
  if (!id || !Number.isSafeInteger(version) || version < 1 || !Array.isArray(nodes)) {
    throw new Error('Workflow requires an id, integer version, and node list');
  }
  const byId = new Map(), visiting = new Set(), ordered = new Set();
  for (const node of nodes) {
    if (!/^[a-z][a-z0-9-]*$/.test(node.id) || byId.has(node.id) || typeof node.run !== 'function'
      || (node.needs !== undefined && !Array.isArray(node.needs))) {
      throw new Error('Invalid or duplicate workflow node: ' + node.id);
    }
    byId.set(node.id, node);
  }
  function visit(id) {
    if (ordered.has(id)) return;
    if (visiting.has(id)) throw new Error('Dependency cycle at: ' + id);
    const node = byId.get(id);
    if (!node) throw new Error('Unknown workflow dependency: ' + id);
    visiting.add(id);
    for (const dependency of node.needs ?? []) visit(dependency);
    visiting.delete(id);
    ordered.add(id);
  }
  for (const id of byId.keys()) visit(id);
  return [...ordered].map(id => byId.get(id));
}

export async function runWorkflow(workflow, { input = null, onResult = () => {} } = {}) {
  const nodes = executionOrder(workflow);
  const results = new Map();
  for (const node of nodes) {
    const needs = node.needs ?? [];
    const blockedBy = needs.filter(id => results.get(id).status !== 'passed');
    let result;
    if (blockedBy.length) {
      result = { status: 'blocked', blockedBy };
    } else {
      try {
        const dependencies = Object.fromEntries(needs.map(id => [id, structuredClone(results.get(id).output)]));
        const output = await node.run({ input: structuredClone(input), dependencies });
        result = { status: 'passed', output: structuredClone(output) };
      } catch (error) {
        result = { status: 'failed', error: error instanceof Error ? error.message : String(error) };
      }
    }
    results.set(node.id, result);
    onResult(node.id, structuredClone(result));
  }
  return {
    workflow: workflow.id,
    version: workflow.version,
    ok: [...results.values()].every(result => result.status === 'passed'),
    nodes: Object.fromEntries(results),
  };
}
