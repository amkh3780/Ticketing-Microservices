import express from 'express';
import request from 'supertest';
import { EventEmitter } from 'events';
import type { Request, Response } from 'express';
import { SpanStatusCode } from '@opentelemetry/api';
import { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { MeterProvider, InMemoryMetricExporter, PeriodicExportingMetricReader, AggregationTemporality } from '@opentelemetry/sdk-metrics';
import { httpTelemetry } from '../http-telemetry';
import { startTelemetry } from '../runtime';

let spans: InMemorySpanExporter;
let metrics: InMemoryMetricExporter;
let traces: TracerProvider;
let meters: MeterProvider;

beforeEach(() => {
  spans = new InMemorySpanExporter();
  traces = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] });
  metrics = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  meters = new MeterProvider({ readers: [new PeriodicExportingMetricReader({ exporter: metrics, exportIntervalMillis: 60000 })] });
});
afterEach(async () => {
  await Promise.all([traces.shutdown(), meters.shutdown()]);
});

const middleware = () => httpTelemetry(meters.getMeter('test'), traces.getTracer('test'));
async function points() {
  await Promise.all([traces.forceFlush(), meters.forceFlush()]);
  return metrics.getMetrics().flatMap(resource => resource.scopeMetrics.flatMap(scope => scope.metrics));
}

it.each([200, 400, 500])('records status %i without treating client errors as server failures', async (status) => {
  const app = express();
  app.use(middleware());
  app.get('/objects/:id', (_req, res) => res.status(status).send({ ok: true }));
  await request(app).get('/objects/private-user-id?token=secret-query')
    .set('authorization', 'Bearer secret-token').set('cookie', 'session=secret-cookie').expect(status);
  const exported = await points();
  expect(spans.getFinishedSpans()).toHaveLength(1);
  const span = spans.getFinishedSpans()[0];
  expect(span.name).toBe('GET /objects/:id');
  expect(span.status.code).toBe(status >= 500 ? SpanStatusCode.ERROR : SpanStatusCode.UNSET);
  expect(span.attributes).toEqual({
    'http.request.method': 'GET', 'http.route': '/objects/:id', 'http.response.status_code': status,
  });
  const count = exported.find(metric => metric.descriptor.name === 'http.server.request.count')!;
  const duration = exported.find(metric => metric.descriptor.name === 'http.server.request.duration')!;
  expect(count.dataPoints).toHaveLength(1);
  expect(count.dataPoints[0].value).toBe(1);
  expect(duration.dataPoints).toHaveLength(1);
  expect((duration.dataPoints[0].value as { buckets: { boundaries: number[] } }).buckets.boundaries)
    .toEqual([0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10]);
  expect(JSON.stringify([span.attributes, exported])).not.toMatch(/secret|private-user-id|authorization|cookie/);
});

it('groups arbitrary unknown paths into one metric label', async () => {
  const app = express();
  app.use(middleware());
  app.all('*', (_req, res) => res.sendStatus(404));
  await request(app).get('/unknown/alice?email=private').expect(404);
  await request(app).get('/unknown/bob').expect(404);
  const count = (await points()).find(metric => metric.descriptor.name === 'http.server.request.count')!;
  expect(count.dataPoints).toHaveLength(1);
  expect(count.dataPoints[0].value).toBe(2);
  expect(count.dataPoints[0].attributes['http.route']).toBe('_unmatched');
  expect(spans.getFinishedSpans().every(span => span.name === 'GET _unmatched')).toBe(true);
});

it('records a disconnect once and removes completion listeners', async () => {
  const req = { method: 'CUSTOM-PRIVATE', headers: {}, route: { path: '/objects/:id' } } as unknown as Request;
  const res = Object.assign(new EventEmitter(), { statusCode: 200, writableFinished: false }) as unknown as Response;
  const next = jest.fn();
  middleware()(req, res, next);
  expect(next).toHaveBeenCalledTimes(1);
  res.emit('close');
  res.emit('finish');
  const count = (await points()).find(metric => metric.descriptor.name === 'http.server.request.count')!;
  expect(count.dataPoints[0].value).toBe(1);
  expect(count.dataPoints[0].attributes).toEqual({
    'http.request.method': '_OTHER', 'http.route': '/objects/:id', 'error.type': 'client_aborted',
  });
  expect(spans.getFinishedSpans()).toHaveLength(1);
  expect(spans.getFinishedSpans()[0].status.code).toBe(SpanStatusCode.ERROR);
  expect(res.listenerCount('finish')).toBe(0);
  expect(res.listenerCount('close')).toBe(0);
});

it('disables exporters by default and rejects invalid sampling ratios before startup', () => {
  expect(startTelemetry({})).toBeUndefined();
  expect(startTelemetry({ OTEL_ENABLED: 'false' })).toBeUndefined();
  for (const ratio of ['-1', '2', 'NaN']) {
    expect(() => startTelemetry({ OTEL_ENABLED: 'true', OTEL_AUTH_TRACE_SAMPLE_RATIO: ratio })).toThrow(/between 0 and 1/);
  }
});
