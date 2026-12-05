type ClosableServer = { close(callback: (error?: Error) => void): unknown };

/** Drain once, attempt every resource cleanup, and bound the total shutdown. */
export function gracefulShutdown(
  server: ClosableServer,
  resources: Array<() => unknown>,
  exit: (code: number) => void = code => { process.exit(code); },
  graceMillis = 10000,
) {
  let started = false;
  let exited = false;
  return () => {
    if (started) return;
    started = true;
    const complete = (code: number) => {
      if (exited) return;
      exited = true;
      clearTimeout(deadline);
      exit(code);
    };
    const deadline = setTimeout(() => complete(1), graceMillis);
    server.close(async error => {
      // Schedule each cleanup independently, including functions that can throw
      // synchronously: a database failure must not prevent telemetry flushing.
      const results = await Promise.allSettled(resources.map(cleanup => Promise.resolve().then(cleanup)));
      complete(error || results.some(result => result.status === 'rejected') ? 1 : 0);
    });
  };
}
