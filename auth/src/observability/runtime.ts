import { resourceFromAttributes } from '@opentelemetry/resources';
import { metrics, trace } from '@opentelemetry/api';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { httpTelemetry } from './http-telemetry';

export function startTelemetry(env: NodeJS.ProcessEnv = process.env) {
  if (env.OTEL_ENABLED !== 'true') return undefined;
  const ratio = Number(env.OTEL_AUTH_TRACE_SAMPLE_RATIO || '0.1');
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    throw new Error('OTEL_AUTH_TRACE_SAMPLE_RATIO must be between 0 and 1');
  }
  const resource = resourceFromAttributes({ 'service.name': 'ticketing-auth' });
  // The official exporters honor standard OTEL_EXPORTER_OTLP_* variables.
  const sdk = new NodeSDK({
    resource,
    autoDetectResources: false,
    textMapPropagator: new W3CTraceContextPropagator(),
    instrumentations: [],
    logRecordProcessors: [],
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) }),
    spanProcessors: [new BatchSpanProcessor({
      exporter: new OTLPTraceExporter({ timeoutMillis: 3000 }),
      maxQueueSize: 1024,
      maxExportBatchSize: 128,
      exportTimeoutMillis: 3500,
    })],
    metricReaders: [new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({ timeoutMillis: 3000 }),
      exportIntervalMillis: 10000,
      exportTimeoutMillis: 3500,
    })],
  });
  sdk.start();
  return {
    middleware: httpTelemetry(metrics.getMeter('ticketing-auth'), trace.getTracer('ticketing-auth')),
    async shutdown() {
      await sdk.shutdown();
    },
  };
}

export const telemetry = startTelemetry();
