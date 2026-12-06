import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelAdapter, type ModelMessage, type ModelToolDefinition } from './agent.js';
import { initialToolGroups, mediaInstructionsFor, toolsForGroups } from './agent/tool-loading.js';
import { SettingsService } from './application/settings.js';

const deepSeekUrl = 'https://api.deepseek.com/v1';
const kimiProfile = {
  id: 'fixture', source: 'kimi-code' as const, name: 'Fixture',
  baseUrl: 'https://api.kimi.com/coding/v1', apiKey: 'sk-kimi-fixture', model: 'k3.1-pro', contextWindow: 8192,
};
const messages: ModelMessage[] = [{ role: 'user', content: 'Synthetic widget request' }];

function genericAdapter(baseUrl: string, model = 'deepseek-flash') {
  const settings = new SettingsService();
  vi.spyOn(settings, 'credentials').mockResolvedValue({ baseUrl, model, apiKey: 'fixture' });
  return new ModelAdapter(settings);
}

function fixtureTool(parameters: Record<string, unknown>): ModelToolDefinition {
  return { type: 'function', function: { name: 'fixture_tool', description: 'Synthetic tool', parameters } };
}

function sse() {
  return new Response('data: {"choices":[{"index":0,"delta":{"content":"accepted"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

type RequestBody = { model: string; messages: ModelMessage[]; tools?: ModelToolDefinition[]; tool_choice?: string };

function mockUpstream(respond: (body: RequestBody) => Response = sse) {
  const fetch = vi.fn(async (_url: string, init: RequestInit) => respond(JSON.parse(String(init.body))));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

type WidgetSchema = {
  properties: Record<string, WidgetSchema>;
  items: WidgetSchema;
  anyOf: WidgetSchema[];
  const?: string;
};

function scatterValues(tools: ModelToolDefinition[]) {
  const reply = tools.find(tool => tool.function.name === 'present_reply')!.function.parameters as WidgetSchema;
  const chart = reply.properties.blocks.items.anyOf.find(block => block.properties.type.const === 'chart')!;
  const scatter = chart.properties.spec.anyOf.find(spec => spec.properties.kind.const === 'scatter')!;
  return scatter.properties.series.items.properties.values;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('model tool compatibility at fetch', () => {
  it('changes only the scatter tuple in the real widget request to official DeepSeek', async () => {
    const tools = toolsForGroups(initialToolGroups('做个 widget 图表', 'inbox', 'work'));
    const original = structuredClone(tools);
    expect(tools.map(tool => tool.function.name)).toEqual(expect.arrayContaining(['get_time', 'present_reply', 'image_search']));
    expect(scatterValues(original).items).toMatchObject({
      type: 'array', minItems: 2, maxItems: 2, items: [{ type: 'number' }, { type: 'number' }],
    });
    const replacement = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 };
    const expected = structuredClone(original);
    Object.assign(scatterValues(expected), { items: replacement });

    // Sanitized offline model of the OpenCode synthetic deepseek-flash probe.
    // The mock models only the observed status/tuple distinction.
    const accept = (offered: ModelToolDefinition[]) =>
      !offered.some(tool => tool.function.name === 'present_reply') || !Array.isArray(scatterValues(offered).items.items);
    expect(accept(original)).toBe(false);
    const fetch = mockUpstream(body => accept(body.tools ?? []) ? sse() : new Response(null, { status: 400 }));
    const adapter = genericAdapter(deepSeekUrl);
    const system: ModelMessage = { role: 'system', content: mediaInstructionsFor('work') };

    for (const name of ['get_time', 'image_search']) {
      await expect(adapter.complete(messages, undefined, true, tools.filter(tool => tool.function.name === name), 'work'))
        .resolves.toMatchObject({ text: 'accepted' });
    }
    await expect(adapter.complete([system, ...messages])).resolves.toMatchObject({ text: 'accepted' });
    await expect(adapter.complete([system, ...messages], undefined, true, tools, 'work')).resolves.toMatchObject({ text: 'accepted' });

    expect(fetch).toHaveBeenCalledTimes(4);
    const [url, init] = fetch.mock.calls[3];
    expect(url).toBe(`${deepSeekUrl}/chat/completions`);
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'deepseek-flash', messages: [system, ...messages], tools: expected, tool_choice: 'auto', stream: true,
      stream_options: { include_usage: true },
    });
    expect(tools).toEqual(original);
  });

  it('infers string enums only at schema positions on the Kimi Code subscription path', async () => {
    // eeccc4a fixed production definitions. Exercise the fallback with a synthetic legacy schema.
    const annotation = { items: [{ enum: ['annotation'] }], enum: ['literal'] };
    const legacy = { enum: ['one', 'two'], default: annotation, examples: [annotation], 'x-note': annotation };
    const properties = {
      legacy: { items: { anyOf: [legacy, { type: 'null' }] } },
      explicit: { type: ['string', 'null'], enum: ['one'] },
      mixed: { enum: ['one', 1, null] },
      numeric: { enum: [1, 2] },
      empty: { enum: [] },
      unrelated: { oneOf: [{ required: ['legacy'] }, { not: { const: 'one' } }] },
    };
    const tools = [fixtureTool({ type: 'object', properties })];
    const original = structuredClone(tools);
    const expected = [fixtureTool({
      type: 'object',
      properties: { ...properties, legacy: { items: { anyOf: [{ ...legacy, type: 'string' }, { type: 'null' }] } } },
    })];
    const fetch = mockUpstream();
    const settings = new SettingsService();
    vi.spyOn(settings, 'subscriptionProfile').mockResolvedValue(kimiProfile);
    const turn = await new ModelAdapter(settings).subscriptionTurn(kimiProfile.id, new AbortController().signal);

    const deltas = [];
    for await (const delta of turn.stream(messages, undefined, true, tools, 'work')) deltas.push(delta);

    expect(deltas).toContainEqual({ text: 'accepted' });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][0]).toBe(`${kimiProfile.baseUrl}/chat/completions`);
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({
      model: kimiProfile.model, messages, tools: expected, tool_choice: 'auto', stream: true,
    });
    expect(tools).toEqual(original);
  });

  it.each([
    ['https://api.deepseek.com.proxy.invalid/v1', 'deepseek-flash'],
    ['https://gateway.invalid/v1', 'k3.1-pro'],
  ])('passes tool schemas through at %s regardless of model ID %s', async (baseUrl, model) => {
    const tools = [fixtureTool({ properties: {
      tuple: { type: 'array', items: [{ type: 'number' }, { type: 'string' }] },
      legacy: { enum: ['one', 'two'] },
    } })];
    const fetch = mockUpstream();
    await genericAdapter(baseUrl, model).complete(messages, undefined, true, tools);
    expect(JSON.parse(String(fetch.mock.calls[0][1].body)).tools).toEqual(tools);
  });

  it('uses the closed tuple bound to preserve length without rewriting schema-like data', async () => {
    const tuple = { type: 'array', minItems: 2, items: [{ type: 'number' }, { type: 'number' }], additionalItems: false };
    const untouched = { enum: ['one', 'two'] };
    const tools = [fixtureTool({ type: 'object', properties: { point: { ...tuple, default: tuple, 'x-note': tuple }, untouched }, examples: [tuple] })];
    const original = structuredClone(tools);
    const fetch = mockUpstream();
    await genericAdapter(deepSeekUrl, 'fixture-alias').complete(messages, undefined, true, tools);
    expect(JSON.parse(String(fetch.mock.calls[0][1].body)).tools).toEqual([fixtureTool({
      type: 'object', properties: { point: { type: 'array', minItems: 2, maxItems: 2, items: { type: 'number' }, default: tuple, 'x-note': tuple }, untouched }, examples: [tuple],
    })]);
    expect(tools).toEqual(original);
  });

  it('leaves references alone and refuses to move tuple entries that may be referenced', async () => {
    const withoutTuple = fixtureTool({ definitions: { point: { type: 'number' } }, properties: { point: { $ref: '#/definitions/point' } } });
    const withTuple = fixtureTool({ properties: {
      point: { type: 'array', minItems: 2, maxItems: 2, items: [{ type: 'number' }, { type: 'number' }] },
      value: { $ref: '#/properties/point/items/0' },
    } });
    const fetch = mockUpstream();
    const adapter = genericAdapter(deepSeekUrl);
    await adapter.complete(messages, undefined, true, [withoutTuple]);
    expect(JSON.parse(String(fetch.mock.calls[0][1].body)).tools).toEqual([withoutTuple]);

    await expect(adapter.complete(messages, undefined, true, [withTuple])).rejects.toMatchObject({
      code: 'MODEL_TOOL_SCHEMA_INCOMPATIBLE',
      message: expect.stringContaining('tools[0].function.parameters.properties[0].items'),
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    { minItems: 2, maxItems: 2, items: [{ type: 'number' }, { type: 'string' }] },
    { minItems: 1, items: [{ type: 'number' }, { type: 'number' }], additionalItems: { type: 'string' } },
  ])('fails locally for an unsupported tuple, and skips schemas entirely for a no-tools request', async (tuple) => {
    const tools = [fixtureTool({ properties: { 'private fixture name': { type: 'array', ...tuple } } })];
    const fetch = mockUpstream();
    const adapter = genericAdapter(deepSeekUrl);
    const error = await adapter.complete(messages, undefined, true, tools).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: 'MODEL_TOOL_SCHEMA_INCOMPATIBLE',
      message: expect.stringContaining('tools[0].function.parameters.properties[0].items'),
    });
    expect(String(error)).not.toContain('private fixture name');
    expect(fetch).not.toHaveBeenCalled();

    await expect(adapter.complete(messages, undefined, false, tools)).resolves.toMatchObject({ text: 'accepted' });
    const body = JSON.parse(String(fetch.mock.calls[0][1].body));
    expect(body).not.toHaveProperty('tools');
    expect(body).not.toHaveProperty('tool_choice');
  });
});
