import mongoose from 'mongoose';
import { app } from './app';
import { telemetry } from './observability/runtime';

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

function assertEnv(names: string[]) {
  const missing = names.filter((n) => !process.env[n]);
  if (missing.length) throw new Error(`Missing env vars: ${missing.join(', ')}`);
}

async function connectMongo(uri: string) {
  const max = 20;
  const delay = (ms: number) => new Promise((res) => setTimeout(res, ms));
  for (let i = 1; i <= max; i++) {
    try {
      await mongoose.connect(uri, {
        serverSelectionTimeoutMS: 5000,
        socketTimeoutMS: 20000,
      } as any);
      console.log('Connected to MongoDB');
      return;
    } catch (err) {
      console.error(`Mongo connect failed (attempt ${i}/${max}):`, (err as Error).message);
      await delay(Math.min(5000, i * 500));
    }
  }
  throw new Error('Mongo connection failed after retries');
}

async function start() {
  process.on('unhandledRejection', (err) => {
    console.error('UNHANDLED REJECTION:', err);
    process.exit(1);
  });
  process.on('uncaughtException', (err) => {
    console.error('UNCAUGHT EXCEPTION:', err);
    process.exit(1);
  });

  assertEnv(['JWT_KEY', 'MONGO_URI']);

  await connectMongo(process.env.MONGO_URI!);

  const server = app.listen(PORT, () => {
    console.log(`Auth service listening on port ${PORT} !!!`);
  });
  const shutdown = () => {
    // Stop accepting requests before closing the database and flushing telemetry.
    const deadline = setTimeout(() => process.exit(1), 10000);
    deadline.unref();
    server.close(async (error) => {
      try {
        await mongoose.disconnect();
        await telemetry?.shutdown();
        clearTimeout(deadline);
        process.exit(error ? 1 : 0);
      } catch {
        process.exit(1);
      }
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

start().catch((e) => {
  console.error('Fatal startup error:', e);
  process.exit(1);
});
