import type { RequestHandler } from 'express';
import { context, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { Meter, Tracer } from '@opentelemetry/api';

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'CONNECT', 'TRACE']);

/** No URLs, queries, headers, bodies, or user identifiers become attributes. */
export function httpTelemetry(meter: Meter, tracer: Tracer): RequestHandler {
  const requests = meter.createCounter('http.server.request.count', { unit: '{request}' });
  const duration = meter.createHistogram('http.server.request.duration', {
    unit: 's',
    advice: { explicitBucketBoundaries: [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10] },
  });

  return (req, res, next) => {
    const method = METHODS.has(req.method) ? req.method : '_OTHER';
    const started = process.hrtime.bigint();
    const parent = propagation.extract(context.active(), req.headers);
    const span = tracer.startSpan('HTTP ' + method, {
      kind: SpanKind.SERVER,
      attributes: { 'http.request.method': method },
    }, parent);
    let completed = false;

    const finish = (aborted: boolean) => {
      if (completed) return;
      completed = true;
      res.removeListener('finish', onFinish);
      res.removeListener('close', onClose);
      // Express assigns the *configured template* after routing. Never fall back
      // to req.path/originalUrl: unmatched requests could explode cardinality.
      const path = req.route?.path;
      const route = typeof path === 'string' && path.startsWith('/') ? path : '_unmatched';
      const attributes = {
        'http.request.method': method,
        'http.route': route,
        ...(aborted ? { 'error.type': 'client_aborted' } : { 'http.response.status_code': res.statusCode }),
      };
      requests.add(1, attributes);
      duration.record(Number(process.hrtime.bigint() - started) / 1e9, attributes);
      span.setAttributes(attributes);
      span.updateName(method + ' ' + route);
      if (aborted || res.statusCode >= 500) {
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      span.end();
    };
    const onFinish = () => finish(false);
    const onClose = () => finish(!res.writableFinished);
    res.once('finish', onFinish);
    res.once('close', onClose);
    context.with(trace.setSpan(parent, span), next);
  };
}
