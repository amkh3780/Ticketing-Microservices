#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');
const authRequire = createRequire(path.resolve(__dirname, '../../auth/package.json'));

// Controlled HTTP harness using auth middleware, not deployed auth or a capacity test.
async function main() {
  const endpoint = new URL(process.env.DEMO_OTLP_ENDPOINT || 'http://127.0.0.1:4318');
  assert.equal(endpoint.protocol, 'http:');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname), 'Only loopback OTLP receivers are allowed');
  const duration = Number(process.env.DEMO_TRAFFIC_SECONDS || 25);
  const rate = Number(process.env.DEMO_REQUESTS_PER_SECOND || 5);
  assert.ok(Number.isInteger(duration) && duration >= 10 && duration <= 120);
  assert.ok(Number.isInteger(rate) && rate >= 1 && rate <= 20);
  Object.assign(process.env, {
    OTEL_ENABLED: 'true', OTEL_SDK_DISABLED: 'false', OTEL_AUTH_TRACE_SAMPLE_RATIO: '0',
    OTEL_EXPORTER_OTLP_ENDPOINT: endpoint.origin,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint.origin + '/v1/traces',
    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: endpoint.origin + '/v1/metrics',
    OTEL_EXPORTER_OTLP_HEADERS: '', OTEL_EXPORTER_OTLP_TRACES_HEADERS: '', OTEL_EXPORTER_OTLP_METRICS_HEADERS: '',
    OTEL_EXPORTER_OTLP_COMPRESSION: 'none', OTEL_EXPORTER_OTLP_TRACES_COMPRESSION: 'none', OTEL_EXPORTER_OTLP_METRICS_COMPRESSION: 'none',
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json', OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json', OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/json',
    OTEL_LOGS_EXPORTER: 'none',
  });
  const { telemetry } = authRequire('./build/observability/runtime.js');
  const app = authRequire('express')();
  app.use(telemetry.middleware);
  app.get('/demo/:case', async (req, res) => {
    await pause(req.params.case === 'slow' ? 80 : 5);
    res.sendStatus(req.params.case === 'error' ? 500 : req.params.case === 'invalid' ? 400 : 200);
  });
  const server = http.createServer(app);
  let count = 0;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const started = Date.now();
    while (Date.now() - started < duration * 1000) {
      const tick = Date.now();
      const category = count % 10 === 9 ? 'error' : count % 10 === 8 ? 'invalid' : count % 10 === 7 ? 'slow' : 'ok';
      await new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/demo/' + category + '?token=demo-private-canary', headers: { authorization: 'Bearer demo-private-canary' } }, res => {
          res.resume();
          res.on('end', resolve);
        });
        req.setTimeout(2000, () => req.destroy(new Error('Synthetic request timed out')));
        req.on('error', reject);
      });
      count += 1;
      await pause(Math.max(0, 1000 / rate - (Date.now() - tick)));
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await telemetry.shutdown();
  }
  console.log(JSON.stringify({ workload: 'synthetic middleware harness; not deployed auth', requests: count, durationSeconds: duration, requestedRate: rate }));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
