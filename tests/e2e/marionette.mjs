// Minimal Marionette client (Firefox's native automation protocol). Used by the e2e check because
// WebDriver BiDi refuses to navigate to moz-extension:// pages. Frames are `<length>:<json>`.
import net from 'node:net';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Default maximum time for one Marionette command (override with `commandTimeoutMs` or E2E_COMMAND_TIMEOUT_MS). */
const DEFAULT_COMMAND_TIMEOUT_MS = Number(process.env.E2E_COMMAND_TIMEOUT_MS) || 60_000;

/**
 * Polls `probe` (an async function) until it returns a truthy value; returns `{ value, ms }`.
 * A probe error is NOT treated as success: it is kept and reported if the timeout is reached.
 */
export async function waitFor(probe, { timeoutMs = 10_000, intervalMs = 100, what = 'condition' } = {}) {
  const t0 = Date.now();
  let lastError;
  for (;;) {
    try {
      const value = await probe();
      if (value) return { value, ms: Date.now() - t0 };
      lastError = undefined;
    } catch (e) {
      lastError = e;
    }
    if (Date.now() - t0 >= timeoutMs) {
      throw new Error(`timeout after ${timeoutMs} ms waiting for ${what}${lastError ? ` (last error: ${lastError.message})` : ''}`);
    }
    await sleep(intervalMs);
  }
}

/** `files`: { nameInProfile: sourcePath } copied into the fresh profile before start. */
export async function launchFirefox({ executable, port, prefs = {}, files = {}, commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS }) {
  const profile = mkdtempSync(join(tmpdir(), 'firehistory-e2e-'));
  for (const [name, src] of Object.entries(files)) copyFileSync(src, join(profile, name));
  const all = {
    'marionette.port': port,
    'browser.shell.checkDefaultBrowser': false,
    'browser.startup.homepage_override.mstone': 'ignore',
    'datareporting.policy.dataSubmissionEnabled': false,
    'toolkit.telemetry.reportingpolicy.firstRun': false,
    'app.update.disabledForTesting': true,
    ...prefs,
  };
  writeFileSync(join(profile, 'user.js'), Object.entries(all).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n'));
  const proc = spawn(executable, ['--marionette', '--headless', '--no-remote', '--profile', profile], { stdio: 'ignore', env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });

  let socket;
  for (let i = 0; i < 100 && !socket; i++) {
    socket = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => resolve(s));
      s.once('error', () => resolve(undefined));
    });
    if (!socket) await sleep(200);
  }
  if (!socket) {
    proc.kill();
    throw new Error('Marionette did not start');
  }

  let buffer = Buffer.alloc(0);
  let id = 0;
  const pending = new Map();
  let closedError; // set once the socket is gone: every pending and later command fails with it
  let greeting;
  let greetingFailed;
  const greeted = new Promise((ok, ko) => {
    greeting = ok;
    greetingFailed = ko;
  });
  const failAll = (err) => {
    if (!closedError) closedError = err;
    greetingFailed(closedError);
    for (const [msgId, p] of pending) {
      pending.delete(msgId);
      p.reject(closedError);
    }
  };
  socket.on('error', (e) => failAll(new Error(`Marionette socket error: ${e.message}`)));
  socket.on('close', () => failAll(new Error('Marionette socket closed (Firefox exited or crashed)')));
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const colon = buffer.indexOf(0x3a); // ':'
      if (colon < 0) return;
      const len = Number(buffer.subarray(0, colon).toString('ascii')); // byte length
      if (buffer.length < colon + 1 + len) return;
      const json = buffer.subarray(colon + 1, colon + 1 + len).toString('utf8');
      buffer = buffer.subarray(colon + 1 + len);
      const msg = JSON.parse(json);
      if (!Array.isArray(msg)) {
        greeting(msg);
        continue;
      }
      const [, msgId, error, result] = msg;
      const p = pending.get(msgId);
      pending.delete(msgId);
      if (error) p?.reject(new Error(`${error.error}: ${error.message}`));
      else p?.resolve(result);
    }
  });
  await greeted;

  const send = (name, params = {}) => new Promise((resolve, reject) => {
    if (closedError) return reject(closedError);
    const msgId = ++id;
    const timer = setTimeout(() => {
      pending.delete(msgId);
      reject(new Error(`Marionette command ${name} timed out after ${commandTimeoutMs} ms`));
    }, commandTimeoutMs);
    pending.set(msgId, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    const json = JSON.stringify([0, msgId, name, params]);
    socket.write(`${Buffer.byteLength(json)}:${json}`);
  });

  await send('WebDriver:NewSession', { capabilities: {} });

  return {
    send,
    /**
     * Runs `body` (a function body, may use `arguments`) in the current context and returns its value.
     * An exception thrown by the script is rethrown here as an Error.
     */
    async exec(body, args = []) {
      const { value } = await send('WebDriver:ExecuteAsyncScript', {
        script: `const done = arguments[arguments.length - 1]; (async () => { ${body} })().then((v) => done({ ok: v === undefined ? null : v }), (e) => done({ __error: String(e && e.stack ? e + ' | ' + e.stack : e) }));`,
        args,
      });
      if (value && typeof value === 'object' && '__error' in value) throw new Error(`script error: ${value.__error}`);
      return value?.ok;
    },
    async close() {
      try {
        await send('Marionette:Quit', { flags: ['eForceQuit'] });
      } catch (e) {
        // Quitting closes the socket, so that one error is expected; anything else is reported.
        if (!/socket closed|socket error|ECONNRESET|EPIPE/.test(e.message)) console.warn(`warning: Marionette:Quit failed: ${e.message}`);
      }
      socket.destroy();
      if (proc.exitCode === null) {
        await Promise.race([new Promise((r) => proc.once('exit', r)), sleep(5000)]);
        if (proc.exitCode === null) proc.kill();
      }
      // Child processes may hold profile files a little longer: retry, and only warn if it still fails.
      let lastError;
      for (let i = 0; i < 10; i++) {
        try {
          rmSync(profile, { recursive: true, force: true });
          return;
        } catch (e) {
          lastError = e;
          await sleep(500);
        }
      }
      console.warn(`warning: could not remove the test profile ${profile}: ${lastError?.message}`);
    },
  };
}
