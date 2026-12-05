import { Router } from 'express';
import mongoose from 'mongoose';

let draining = false;
export const lifecycle = {
  isDraining: () => draining,
  beginDrain: () => { draining = true; },
};

export const healthRouter = Router();
// Liveness checks the HTTP process, not dependencies. A database outage must
// remove readiness without triggering a restart loop for otherwise healthy pods.
healthRouter.get('/api/users/healthz', (_req, res) => {
  res.status(200).send({ status: 'ok' });
});
healthRouter.get('/api/users/readyz', (_req, res) => {
  const ready = !lifecycle.isDraining() && mongoose.connection.readyState === 1;
  res.status(ready ? 200 : 503).send({ status: ready ? 'ready' : 'not_ready' });
});
