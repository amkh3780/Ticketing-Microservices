import { resourceFromAttributes } from '@opentelemetry/resources';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace-base';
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
  const traces = new NodeTracerProvider({
    resource,
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) }),
    spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter({ timeoutMillis: 3000 }), {
      maxQueueSize: 1024,
      maxExportBatchSize: 128,
      exportTimeoutMillis: 3500,
    })],
  });
  traces.register();
  const metrics = new MeterProvider({
    resource,
    readers: [new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({ timeoutMillis: 3000 }),
      exportIntervalMillis: 10000,
      exportTimeoutMillis: 3500,
    })],
  });
  return {
    middleware: httpTelemetry(metrics.getMeter('ticketing-auth'), traces.getTracer('ticketing-auth')),
    async shutdown() {
      await Promise.all([metrics.shutdown(), traces.shutdown()]);
    },
  };
}

export const telemetry = startTelemetry();
