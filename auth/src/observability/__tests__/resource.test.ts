import { createTelemetryResource } from '../resource';

it('distinguishes runtime resources without exporting machine or user identity', () => {
  const first = createTelemetryResource().attributes;
  const second = createTelemetryResource().attributes;
  expect(first['service.name']).toBe('ticketing-auth');
  expect(first['service.instance.id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(first['service.instance.id']).not.toBe(second['service.instance.id']);
  expect(Object.keys(first).sort()).toEqual(['service.instance.id', 'service.name']);
});
