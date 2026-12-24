/* A small stand-in for an AI service, used by the tests. */

const http = require('http');

/** @param {Function} respond (requestBody, callNumber) → { status, body } or the reply object */
async function startMockAi(respond) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      requests.push({ url: req.url, authorization: req.headers.authorization, body });
      const answer = respond(body, requests.length);
      if (answer.status) {
        res.writeHead(answer.status, { 'Content-Type': 'application/json' });
        res.end(answer.body || '{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: typeof answer === 'string' ? answer : JSON.stringify(answer) } }] }));
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}

module.exports = { startMockAi };
