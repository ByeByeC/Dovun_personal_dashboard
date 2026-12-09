import { createServer } from 'node:http';

// Loopback OpenAI-compatible capture model for memory-access tests.
// It records every request body that the real ModelAdapter sends and answers from a script, so tests assert
// the wire request rather than a preview. Synthetic data only; nothing leaves the machine.

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

export async function startCaptureModel(options = {}) {
  const requests = [];
  let script = options.script ?? (() => ({ text: '收到。' }));
  const server = createServer((req, res) => { void handle(req, res); });
  async function handle(req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method !== 'POST' || !/\/chat\/completions$/.test(req.url ?? '')) return json(res, 404, { error: { message: 'not found' } });
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return json(res, 400, { error: { message: 'bad json' } }); }
    const view = { model: body.model, stream: body.stream !== false, messages: body.messages ?? [], tools: body.tools ?? [], intent: body.stream === false };
    // Recorded before the script answers, so a script sees the request it is answering as the last one
    // and a request that is deliberately held open is already on record.
    requests.push({ at: Date.now(), bytes: Buffer.concat(chunks).length, ...view });
    let answer;
    try { answer = await script(view) ?? { text: '收到。' }; } catch (error) { return json(res, 500, { error: { message: error?.message ?? error } }); }
    if (!view.stream) {
      return json(res, 200, { choices: [{ index: 0, message: { role: 'assistant', content: answer.intent ?? '{"kind":"chat"}' }, finish_reason: 'stop' }] });
    }
    const deltas = [];
    if (answer.toolCalls?.length) {
      answer.toolCalls.forEach((call, index) => deltas.push({ index, id: call.id ?? `capture_${index}`, function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } }));
    }
    const text = answer.text ?? '';
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    for (const call of deltas) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] } }] })}\n\n`);
    if (text) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: text } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: deltas.length ? 'tool_calls' : 'stop' }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: Math.ceil(view.messages.reduce((n, m) => n + String(m.content ?? '').length, 0) / 3), completion_tokens: Math.ceil((text.length + deltas.length * 20) / 3) } })}\n\n`);
    res.end('data: [DONE]\n\n');
  }
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  return {
    baseUrl,
    requests,
    setScript(fn) { script = fn; },
    /** Remove and return the requests recorded so far. */
    take() { return requests.splice(0); },
    /** Streaming chat requests only (the personal assistant also sends a non-streaming intent request). */
    chatRequests() { return requests.filter((item) => item.stream); },
    async close() { server.closeAllConnections?.(); await new Promise((resolve) => server.close(resolve)); },
  };
}
