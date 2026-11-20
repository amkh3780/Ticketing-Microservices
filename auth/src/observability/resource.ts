import { randomUUID } from 'crypto';
import { resourceFromAttributes } from '@opentelemetry/resources';

/** A per-runtime identity prevents cumulative streams from different pods colliding. */
export function createTelemetryResource() {
  return resourceFromAttributes({
    'service.name': 'ticketing-auth',
    // Random process-lifetime identity; no host, PID, pod name or user data.
    'service.instance.id': randomUUID(),
  });
}
