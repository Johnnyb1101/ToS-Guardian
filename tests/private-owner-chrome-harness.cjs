'use strict';

const { setTimeout: delay } = require('node:timers/promises');

async function until(read, description) {
  const deadline = Date.now() + 15000;
  do {
    const result = await read();
    if (result) return result;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + description);
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function connect(socket) {
  let id = 0;
  const requests = new Map();
  socket.addEventListener('message', event => {
    const { id, result, error } = JSON.parse(event.data);
    const request = requests.get(id);
    if (!request) return;
    requests.delete(id);
    clearTimeout(request.timer);
    if (error) request.reject(new Error(request.method + ': ' + error.message));
    else request.resolve(result);
  });
  return (method, params, sessionId, timeoutMs = 5000) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => {
      requests.delete(requestId);
      reject(new Error('Timed out waiting for Chrome to complete ' + method));
    }, timeoutMs);
    requests.set(requestId, { method, resolve, reject, timer });
    socket.send(JSON.stringify({ id: requestId, method, params, sessionId }));
  });
}

module.exports = { connect, listen, until };
