import assert from 'node:assert/strict';

export async function verifyFixtureModel(origin, run, { discoveredModels = [], extraModels = [], beforeResponse, responseEvents } = {}) {
  const model = 'workbench-fixture-model';
  const requestedModels = [];
  const responses = [];
  const item = {
    id: 'msg_fixture', type: 'message', status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text: 'OK', annotations: [] }],
  };
  const response = {
    id: 'resp_fixture', object: 'response', status: 'completed', model, output: [item],
    usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
  };
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'OK' },
    { type: 'response.output_text.done', item_id: item.id, output_index: 0, content_index: 0, text: 'OK' },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ];
  const provider = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/v1/models' && discoveredModels.length) {
        return Response.json({ data: discoveredModels.map(model => typeof model === 'string' ? { id: model } : model) });
      }
      if (path !== '/v1/responses') return new Response(null, { status: 404 });
      const payload = await request.json();
      requestedModels.push(payload.model);
      responses.push(payload);
      await beforeResponse?.(payload);
      const selectedEvents = await responseEvents?.(payload) || events;
      return new Response(selectedEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  try {
    const saved = await fetch(origin + '/api/workbench/login/custom-api', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: provider.url.origin + '/v1', apiKey: 'local-fixture-key', model, extraModels }),
    });
    assert.equal(saved.status, 200);
    const checked = await fetch(origin + '/api/workbench/verify', { method: 'POST' });
    assert.equal(checked.status, 200);
    assert.equal((await checked.json()).model, 'ready');
    return await run?.(model, requestedModels, responses);
  } finally {
    await provider.stop(true);
  }
}
