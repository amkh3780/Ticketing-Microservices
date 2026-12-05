import { gracefulShutdown } from '../shutdown';
import { spawnSync } from 'child_process';

afterEach(() => jest.useRealTimers());

async function settle() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

it('drains once across repeated signals and flushes even when database cleanup throws', async () => {
  const close = jest.fn((callback: (error?: Error) => void) => callback());
  const database = jest.fn(() => { throw new Error('database cleanup failed'); });
  const flush = jest.fn(async () => {});
  const exit = jest.fn();
  const shutdown = gracefulShutdown({ close }, [database, flush], exit);
  shutdown();
  shutdown();
  await settle();
  expect(close).toHaveBeenCalledTimes(1);
  expect(database).toHaveBeenCalledTimes(1);
  expect(flush).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledWith(1);
  expect(exit).toHaveBeenCalledTimes(1);
});

it('exits successfully after all cleanup finishes and cancels the deadline', async () => {
  jest.useFakeTimers();
  const exit = jest.fn();
  const close = (callback: (error?: Error) => void) => callback();
  gracefulShutdown({ close }, [async () => {}], exit)();
  await settle();
  expect(exit).toHaveBeenCalledWith(0);
  jest.advanceTimersByTime(10000);
  expect(exit).toHaveBeenCalledTimes(1);
});

it('enforces a deadline if draining never completes and ignores a late callback', async () => {
  jest.useFakeTimers();
  let drained!: (error?: Error) => void;
  const close = (callback: (error?: Error) => void) => { drained = callback; };
  const exit = jest.fn();
  gracefulShutdown({ close }, [], exit, 25)();
  jest.advanceTimersByTime(25);
  expect(exit).toHaveBeenCalledWith(1);
  drained();
  await settle();
  expect(exit).toHaveBeenCalledTimes(1);
});

it('reports a drain failure while still attempting cleanup', async () => {
  const close = (callback: (error?: Error) => void) => callback(new Error('close failed'));
  const flush = jest.fn(async () => {});
  const exit = jest.fn();
  gracefulShutdown({ close }, [flush], exit)();
  await settle();
  expect(flush).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledWith(1);
});

it('keeps a real process alive until the deadline when cleanup never settles', () => {
  // A Promise alone does not keep Node alive. A fake-timer test cannot catch an
  // unref'ed deadline incorrectly allowing a successful early process exit.
  const script = `
    const ts = require('typescript');
    const fs = require('fs');
    const source = ts.transpileModule(fs.readFileSync(process.argv[1], 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
    }).outputText;
    const target = { exports: {} };
    new Function('exports', 'require', 'module', source)(target.exports, require, target);
    target.exports.gracefulShutdown(
      { close: callback => callback() },
      [() => new Promise(() => {})],
      code => process.exit(code),
      25
    )();
  `;
  const child = spawnSync(process.execPath, ['-e', script, require.resolve('../shutdown')], { timeout: 5000 });
  expect(child.error).toBeUndefined();
  expect(child.signal).toBeNull();
  expect(child.status).toBe(1);
});
