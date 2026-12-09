// Internal-only OpenAI-compatible stub. The operator controls responses by
// replacing /control/semantic-responses.json; this does not alter app routes.
const http = require('node:http');
const fs = require('node:fs');
let generation;
let decisionCursor = 0;
let answerCursor = 0;
http.createServer((request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.writeHead(404).end(); return;
  }
  let bytes = 0;
  const chunks = [];
  request.on('data', chunk => {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) { request.destroy(); return; }
    chunks.push(chunk);
  });
  request.on('end', () => {
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const config = JSON.parse(fs.readFileSync('/control/semantic-responses.json', 'utf8'));
      if (config.generation !== generation) {
        generation = config.generation;
        decisionCursor = 0;
        answerCursor = 0;
      }
      // LLMService marks its customer-answer generation calls with temperature
      // 0.4 and does not attach the semantic-decision tool. Keep the candidate
      // startup probe (an empty body) on the decision queue.
      const isAnswer = body.temperature === 0.4 && !Array.isArray(body.tools);
      const queue = isAnswer ? config.answerResponses : config.responses;
      const index = isAnswer ? answerCursor++ : decisionCursor++;
      if (!Array.isArray(queue) || index >= queue.length) {
        response.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"no scripted response"}'); return;
      }
      const scripted = queue[index];
      console.log(JSON.stringify({ event: 'scripted_response', generation, mode: isAnswer ? 'answer' : 'decision', index }));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(isAnswer
        ? { choices: [{ message: { content: typeof scripted === 'string' ? scripted : JSON.stringify(scripted) } }] }
        : { choices: [{ message: { tool_calls: [{ type: 'function',
          function: { name: 'propose_yana_decision', arguments: JSON.stringify(scripted) } }] } }] }));
    } catch { response.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"invalid response configuration"}'); }
  });
}).listen(18081, '0.0.0.0');
