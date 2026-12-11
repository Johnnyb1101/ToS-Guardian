'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { createPublicSessionIngress } = require('./private-owner-gateway');

function startPublicSessionIngress(config) {
  const { listenHost = '127.0.0.1', listenPort, behindTlsTerminator = false, ordinaryOrigin } = config;
  if (!net.isIP(listenHost) ||
      (!['127.0.0.1', '::1'].includes(listenHost) && behindTlsTerminator !== true) ||
      !Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535 ||
      (ordinaryOrigin === 'http://127.0.0.1:3000' && listenPort === 3000)) {
    throw new Error('Invalid public ingress listener');
  }
  if (Object.keys(config).some(key => !['listenHost', 'listenPort', 'behindTlsTerminator', 'ordinaryOrigin'].includes(key))) {
    throw new Error('Unexpected public ingress configuration');
  }
  const server = createPublicSessionIngress({
    ordinaryOrigin,
  });
  return server.listen(listenPort, listenHost);
}

if (require.main === module) {
  try {
    const file = process.argv[2];
    if (process.argv.length !== 3 || !path.isAbsolute(file)) throw new Error('Expected an absolute configuration path');
    startPublicSessionIngress(JSON.parse(fs.readFileSync(file, 'utf8'))).on('error', () => {
      console.error('Public session ingress listener failed');
      process.exitCode = 1;
    });
  } catch {
    console.error('Could not start public session ingress. Check its configuration.');
    process.exitCode = 1;
  }
}

module.exports = { createPublicSessionIngress, startPublicSessionIngress };
