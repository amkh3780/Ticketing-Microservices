#!/usr/bin/env node
'use strict';

// Real exporter transport check, isolated from any operator OTLP endpoint.
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');
const { once } = require('node:events');
const authRequire = createRequire(path.resolve(__dirname, '../../auth/package.json'));
const canary = 'smoke-private-value-must-never-be-exported';
const incomingTrace = '11111111111111111111111111111111';
const incomingParent = '2222222222222222';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function close(server) {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

function get(port) {
  return new Promise((resolve, reject) => {
    const request = http.get({
      host: '127.0.0.1', port,
      path: `/smoke/${canary}?token=${canary}`,
      headers: {
        traceparent: `00-${incomingTrace}-${incomingParent}-01`,
        authorization: `Bearer ${canary}`,
        cookie: `private=${canary}`,
        'x-private-data': canary,
      },
    }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.setTimeout(5000, () => request.destroy(new Error('HTTP smoke request timed out')));
    request.on('error', reject);
  });
}

async function main() {
  const payloads = [];
  const receiverErrors = [];
  const receiver = http.createServer((req, res) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 1024 * 1024) req.destroy(new Error('Unexpectedly large OTLP payload'));
      else chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        assert.equal(req.method, 'POST');
        assert.ok(['/v1/traces', '/v1/metrics'].includes(req.url));
        assert.match(req.headers['content-type'], /application\/json/);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        payloads.push({ path: req.url, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      } catch (error) {
        receiverErrors.push(error);
        res.writeHead(400);
        res.end();
      }
    });
    req.on('error', error => receiverErrors.push(error));
  });
  let server;
  let telemetry;
  let flushed = false;
  try {
    const port = await listen(receiver);
    Object.assign(process.env, {
      OTEL_ENABLED: 'true', OTEL_SDK_DISABLED: 'false',
      OTEL_AUTH_TRACE_SAMPLE_RATIO: '1',
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${port}/v1/traces`,
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: `http://127.0.0.1:${port}/v1/metrics`,
      OTEL_EXPORTER_OTLP_COMPRESSION: 'none',
      OTEL_EXPORTER_OTLP_TRACES_COMPRESSION: 'none',
      OTEL_EXPORTER_OTLP_METRICS_COMPRESSION: 'none',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
      OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json',
      OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: 'http/json',
      OTEL_EXPORTER_OTLP_HEADERS: '', OTEL_EXPORTER_OTLP_TRACES_HEADERS: '',
      OTEL_EXPORTER_OTLP_METRICS_HEADERS: '', OTEL_PROPAGATORS: 'tracecontext',
      OTEL_LOGS_EXPORTER: 'none',
    });
    // Environment must be configured before the production runtime is imported.
    ({ telemetry } = authRequire('./build/observability/runtime.js'));
    assert.ok(telemetry, 'Build auth and enable its telemetry runtime');
    const express = authRequire('express');
    const { context, trace } = authRequire('@opentelemetry/api');
    const app = express();
    app.use(telemetry.middleware);
    let contextContinued = false;
    const tracer = trace.getTracer('ticketing-otlp-smoke');
    app.get('/smoke/:id', (_req, res, next) => {
      tracer.startActiveSpan('smoke.async-child', async span => {
        try {
          await new Promise(resolve => setTimeout(resolve, 5));
          contextContinued = trace.getSpan(context.active()) === span;
          span.end();
          res.sendStatus(200);
        } catch (error) {
          span.end();
          next(error);
        }
      });
    });
    server = http.createServer(app);
    assert.equal(await get(await listen(server)), 200);
    await close(server);
    await telemetry.shutdown(); // Flush the actual HTTP exporters, not in-memory test doubles.
    flushed = true;
    assert.equal(receiverErrors.length, 0, receiverErrors[0]?.message);
    assert.equal(contextContinued, true, 'Active child span context must survive an async boundary');
    const resources = payloads.flatMap(p => [
      ...(p.body.resourceSpans || []), ...(p.body.resourceMetrics || []),
    ]);
    const instanceIds = resources.map(resource => resource.resource?.attributes?.find(
      attribute => attribute.key === 'service.instance.id')?.value.stringValue);
    assert.ok(instanceIds.length >= 2, 'Both metric and trace resources must be present');
    assert.ok(instanceIds.every(id => /^[0-9a-f-]{36}$/.test(id || '')),
      'Every export resource needs an instance UUID');
    assert.equal(new Set(instanceIds).size, 1, 'This process must share one metric/trace instance identity');
    const spans = payloads.filter(p => p.path === '/v1/traces')
      .flatMap(p => p.body.resourceSpans || [])
      .flatMap(r => r.scopeSpans || [])
      .flatMap(s => s.spans || []);
    const metrics = payloads.filter(p => p.path === '/v1/metrics')
      .flatMap(p => p.body.resourceMetrics || [])
      .flatMap(r => r.scopeMetrics || [])
      .flatMap(s => s.metrics || []);
    const parent = spans.find(span => span.name === 'GET /smoke/:id');
    const child = spans.find(span => span.name === 'smoke.async-child');
    assert.ok(parent, 'No server span was exported');
    assert.ok(child, 'No child span was exported');
    assert.equal(parent.traceId, incomingTrace);
    assert.equal(parent.parentSpanId, incomingParent);
    assert.equal(child.traceId, incomingTrace);
    assert.equal(child.parentSpanId, parent.spanId);
    const counter = metrics.find(metric => metric.name === 'http.server.request.count');
    const histogram = metrics.find(metric => metric.name === 'http.server.request.duration');
    const hasBoundedRoute = point => point.attributes?.some(attribute =>
      attribute.key === 'http.route' && attribute.value.stringValue === '/smoke/:id');
    const countPoint = counter?.sum?.dataPoints?.find(hasBoundedRoute);
    const durationPoint = histogram?.histogram?.dataPoints?.find(hasBoundedRoute);
    assert.ok(countPoint, 'No counter point with the bounded route was exported');
    assert.ok(durationPoint, 'No histogram point with the bounded route was exported');
    assert.equal(Number(countPoint.asInt ?? countPoint.asDouble), 1);
    assert.equal(Number(durationPoint.count), 1);
    const attributes = parent.attributes || [];
    assert.ok(attributes.find(a => a.key === 'http.route' && a.value.stringValue === '/smoke/:id'));
    assert.equal(JSON.stringify(payloads).includes(canary), false,
      'A raw URL, query, header, cookie, or user value leaked into exported telemetry');
    console.log('OTLP smoke passed: real trace + metric HTTP/JSON export, incoming traceparent, async child context, bounded route and no canary leakage.');
  } finally {
    await close(server);
    if (telemetry && !flushed) await telemetry.shutdown();
    await close(receiver);
  }
}

main().catch(error => {
  console.error(`OTLP smoke failed: ${error.message}`);
  process.exitCode = 1;
});
