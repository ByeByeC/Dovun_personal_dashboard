import assert from 'node:assert/strict';
import { ModelAdapter } from './server/dist/agent.js';
import { initialToolGroups, mediaInstructionsFor, toolsForGroups } from './server/dist/agent/tool-loading.js';

const tools = toolsForGroups(initialToolGroups('做个 widget 图表', 'inbox', 'work'));
function tuple(offered) {
  const reply = offered.find(tool => tool.function.name === 'present_reply').function.parameters;
  const chart = reply.properties.blocks.items.anyOf.find(block => block.properties.type.const === 'chart');
  const scatter = chart.properties.spec.anyOf.find(spec => spec.properties.kind.const === 'scatter');
  return scatter.properties.series.items.properties.values.items;
}

assert(Array.isArray(tuple(tools).items));
let calls = 0;
globalThis.fetch = async (url, init) => {
  calls++;
  assert.equal(String(url), 'https://api.deepseek.com/v1/chat/completions');
  const body = JSON.parse(init.body);
  assert.equal(body.tool_choice, 'auto');
  const schema = tuple(body.tools);
  if (Array.isArray(schema.items)) return new Response(null, { status: 400 });
  assert.deepEqual(schema, { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 });
  return new Response(
    'data: {"choices":[{"index":0,"delta":{"content":"accepted"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
};
const model = new ModelAdapter({
  credentials: async () => ({ baseUrl: 'https://api.deepseek.com/v1', apiKey: 'fixture', model: 'deepseek-flash' }),
});
const reply = await model.complete([
  { role: 'system', content: mediaInstructionsFor('work') },
  { role: 'user', content: 'Synthetic widget request' },
], undefined, true, tools, 'work');
assert.equal(reply.text, 'accepted');
assert.equal(calls, 1);
console.log('PACKAGED_WIDGET_TRANSPORT_OK');
