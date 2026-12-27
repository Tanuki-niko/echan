import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fresh } from '../support.js';
import { voxCommand } from '../../src/voice/vox.js';
import { PassThrough } from 'node:stream';
import { wavFile } from '../../src/voice/voice.js';
import { spawn } from 'node:child_process';
import { afterEach, test, expect, vi } from 'vitest';
import { englishTake, stopEnglish, workerCommand } from '../../src/voice/english.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
const config = { speech: 'speech', synthTimeoutMs: 5000 };
function stub(delayClose = false) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  if (!delayClose) child.kill.mockImplementation(() => child.emit('close', 0));
  vi.mocked(spawn).mockReturnValueOnce(/** @type {any} */ (child));
  const send = (/** @type {object} */ x) => child.stdout.write(JSON.stringify(x) + '\n');
  const ready = (rate = 24000) =>
    send({ type: 'ready', model: { sample_rate: rate }, protocol: 4 });
  const result = () => {
    send({ type: 'progress' });
    send({ type: 'chunk', pcm: 'AQI=' });
    send({ type: 'end', stop: 'complete', samples: 1 });
  };
  return { child, send, ready, result };
}
afterEach(() => {
  stopEnglish();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

test('Vox finds the latest local build or falls back to PATH', () => {
  const home = fresh();
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.stubEnv('ECHAN_VOX_SERVER', undefined);
  vi.stubEnv('ECHAN_VOX_DIR', home);
  const exe = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  expect(voxCommand()[0]).toBe(exe);
  const root = path.join(home, '.local', 'share', 'llama.cpp');
  for (const build of ['b9', 'b10', 'b11', 'other']) {
    const dir = path.join(root, build);
    mkdirSync(dir, { recursive: true });
    if (build !== 'b11') writeFileSync(path.join(dir, exe), '');
  }
  expect(voxCommand().slice(0, 3)).toEqual([
    path.join(root, 'b10', exe),
    '-m',
    path.join(home, 'VoxCPM2-BF16.gguf'),
  ]);
});
test('uses an authenticated local Vox server, switches Sugar and Air per line and cancels on switch', async () => {
  const zh = { ...config, language: /** @type {const} */ ('zh') };
  const { child } = stub();
  const fetch = vi.fn(async () => new Response(wavFile(Buffer.alloc(160), 48000)));
  vi.stubGlobal('fetch', fetch);
  vi.stubEnv('ECHAN_VOX_SERVER', 'test-server');
  const first = englishTake(zh, '軟體更新了。', false, undefined, () => true);
  expect(spawn).toHaveBeenCalledWith(
    'test-server',
    expect.arrayContaining(['--host', '127.0.0.1', '--port', '0', '--no-ui']),
    expect.anything()
  );
  expect(JSON.stringify(vi.mocked(spawn).mock.calls[0][1])).not.toContain('軟體');
  child.stderr.write('loading model\nlistening on http://localhost:58341\n');
  await expect(first).resolves.toMatchObject({ rate: 48000, pcm: Buffer.alloc(160) });
  child.stdout.write('listening on http://localhost:12345\n');
  await englishTake(zh, '晚安。', true, undefined, () => true);
  await englishTake(zh, '晚安。', true, 7, () => true);
  await englishTake(zh, '軟體更新了。', false, undefined, () => true);
  expect(spawn).toHaveBeenCalledTimes(1);
  const calls = /** @type {any[]} */ (fetch.mock.calls);
  expect(calls[0][0]).toBe('http://127.0.0.1:58341/tts');
  const env = /** @type {any} */ (vi.mocked(spawn).mock.calls[0][2]).env;
  expect(env.LLAMA_API_KEY).toMatch(/^[a-f0-9-]{36}$/);
  expect(calls[0][1].headers.authorization).toBe('Bearer ' + env.LLAMA_API_KEY);
  expect(calls[1][0]).toBe(calls[0][0]);
  expect(calls[0][1].redirect).toBe('error');
  const normal = JSON.parse(calls[0][1].body);
  expect(normal.input).toContain('软体更新了。');
  expect(normal.speaker_ref_b64.length).toBeGreaterThan(1000);
  expect(normal.seed).toBe(42);
  const air = JSON.parse(calls[1][1].body);
  expect(air.input).toBe('(whispers with a cute, shy smile)晚安。');
  expect(air.seed).toBe(13);
  expect(air.temperature).toBe(0.85);
  expect(air.speaker_ref_b64 === normal.speaker_ref_b64).toBe(false);
  const ref = readFileSync(
    new URL('../../src/voice/voices/echan-zh-air.wav', import.meta.url),
    'base64'
  );
  expect(air.speaker_ref_b64 === ref).toBe(true);
  expect(JSON.parse(calls[2][1].body)).toEqual({ ...air, seed: 7 });
  expect(JSON.parse(calls[3][1].body)).toEqual(normal);
  const next = stub();
  const en = englishTake(config, 'Hey.', false, 13, () => true);
  expect(child.kill).toHaveBeenCalledOnce();
  next.ready();
  next.result();
  await en;
});
test.each(['http', 'bad wav', 'cancelled'])('tears down Vox on %s', async (reason) => {
  const { child } = stub();
  const fetch = vi.fn(async () => new Response('bad', { status: reason === 'http' ? 500 : 200 }));
  vi.stubGlobal('fetch', fetch);
  const first = englishTake({ ...config, language: 'zh' }, '測試', false, 13, () => true);
  child.stderr.write('listening on http://127.0.0.1:58912\n');
  if (reason === 'cancelled') stopEnglish();
  await expect(first).rejects.toThrow('VoxCPM2');
  expect(child.kill).toHaveBeenCalledOnce();
});

test('reuses ref34, passes text only through stdin, changes retry seed and closes idle worker', async () => {
  vi.useFakeTimers();
  const { child, ready, result } = stub();
  const text = 'hello "Shino"\nthere';
  const first = englishTake(config, text, false, undefined, () => true);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(vi.mocked(spawn).mock.calls)).not.toContain('Shino');
  ready();
  expect(JSON.parse(child.stdin.read())).toMatchObject({ text, seed: 13 });
  result();
  await expect(first).resolves.toEqual({ pcm: Buffer.from([1, 2]), rate: 24000 });
  const second = englishTake(config, 'again', false, 7, () => true);
  expect(JSON.parse(child.stdin.read()).seed).toBe(7);
  result();
  await second;
  expect(spawn).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(60001);
  expect(child.kill).toHaveBeenCalledOnce();
});
test.each([true, false])(
  'a final can reuse Kitten after superseding progress while loading=%s',
  async (loading) => {
    const { child, ready, result } = stub();
    const first = englishTake(config, 'stale', false, undefined, () => true);
    const rejected = expect(first).rejects.toThrow('cancelled');
    if (!loading) {
      ready();
      expect(JSON.parse(child.stdin.read()).text).toBe('stale');
    }
    const final = englishTake(config, 'fresh', false, undefined, () => true);
    if (loading) ready();
    else {
      expect(child.stdin.read()).toBeNull();
      result();
    }
    await rejected;
    expect(spawn).toHaveBeenCalledOnce();
    expect(JSON.parse(child.stdin.read()).text).toBe('fresh');
    child.stdout.write(JSON.stringify({ type: 'chunk', pcm: 'AwQ=' }) + '\n');
    child.stdout.write(JSON.stringify({ type: 'end', stop: 'complete', samples: 1 }) + '\n');
    await expect(final).resolves.toMatchObject({ pcm: Buffer.from([3, 4]) });
    expect(child.kill).not.toHaveBeenCalled();
  }
);
test('keeps Kitten warm across tool calls when progress is enabled, then releases it', async () => {
  vi.useFakeTimers();
  const { child, ready, result } = stub();
  const cfg = { ...config, language: 'en', progress: { enabled: true } };
  const first = englishTake(cfg, 'first', false, undefined, () => true);
  ready();
  result();
  await first;
  vi.advanceTimersByTime(90000);
  expect(child.kill).not.toHaveBeenCalled();
  const second = englishTake(cfg, 'next', false, undefined, () => true);
  result();
  await second;
  expect(spawn).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(300001);
  expect(child.kill).toHaveBeenCalledOnce();
});
test.each(['fatal', 'exit', 'stop', 'stale'])(
  'protects a final while discarding failed progress: %s',
  async (kind) => {
    const old = stub(true);
    let alive = true;
    const progress = englishTake(config, 'progress', false, undefined, () => alive);
    old.ready();
    expect(JSON.parse(old.child.stdin.read()).text).toBe('progress');
    const rejected = expect(progress).rejects.toThrow('cancelled');
    const final = englishTake(config, 'final', false, undefined, () => alive);
    const handled = final.catch((e) => e);
    const active = kind === 'fatal' || kind === 'exit';
    const next = active ? stub() : null;
    if (kind === 'stale') alive = false;
    if (kind === 'stop') stopEnglish();
    if (kind !== 'exit') old.send({ type: 'fatal', error: { code: 'ValueError' } });
    old.child.emit('close', 1);
    await rejected;
    if (next) {
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
      next.ready();
      expect(JSON.parse(next.child.stdin.read()).text).toBe('final');
      next.result();
      await expect(final).resolves.toMatchObject({ rate: 24000 });
    } else {
      expect(await handled).toBeInstanceOf(Error);
      expect(spawn).toHaveBeenCalledOnce();
    }
  }
);
test('switching to Drama cancels old audio and repeats the whisper instruction', async () => {
  const before = stub(true);
  const first = englishTake(config, 'old', false, undefined, () => true);
  const next = stub();
  const second = englishTake(config, 'rest', true, undefined, () => true);
  await expect(first).rejects.toThrow('cancelled');
  expect(before.child.kill).toHaveBeenCalledOnce();
  expect(spawn).toHaveBeenCalledTimes(1);
  before.child.emit('close', 0);
  await Promise.resolve();
  expect(spawn).toHaveBeenCalledTimes(2);
  next.ready(44100);
  expect(JSON.parse(next.child.stdin.read())).toMatchObject({
    text: '[whispers] rest',
    seed: 42,
    voice: 'echan',
  });
  next.result();
  await expect(second).resolves.toMatchObject({ rate: 44100 });
});
test.each(['stop', 'stale', 'timeout', 'superseded'])(
  'never overlaps a closing worker on %s',
  async (reason) => {
    vi.useFakeTimers();
    const old = stub(true);
    const first = englishTake(config, 'old', true, 1, () => true);
    old.ready();
    old.result();
    await first;
    let live = true;
    const switching = englishTake(config, 'replacement', false, 1, () => live);
    const rejected = expect(switching).rejects.toThrow(
      reason === 'timeout' ? /timeout/ : /cancelled/
    );
    expect(spawn).toHaveBeenCalledTimes(1);
    if (reason === 'stop') stopEnglish();
    if (reason === 'stale') live = false;
    if (reason === 'timeout') {
      await vi.advanceTimersByTimeAsync(5100);
      expect(old.child.kill).toHaveBeenCalledWith('SIGKILL');
      await rejected;
    }
    const latest =
      reason === 'superseded' ? englishTake(config, 'latest', false, 1, () => true) : null;
    const next = stub();
    old.child.emit('close', 0);
    await rejected;
    if (latest) {
      next.ready();
      next.result();
      await latest;
    }
    expect(spawn).toHaveBeenCalledTimes(latest ? 2 : 1);
  }
);
test('stops promptly when a job is interrupted', async () => {
  vi.useFakeTimers();
  const { child } = stub();
  let live = true;
  const take = englishTake(config, 'old', false, undefined, () => live);
  live = false;
  vi.advanceTimersByTime(105);
  await expect(take).rejects.toThrow('cancelled');
  expect(child.kill).toHaveBeenCalledOnce();
  await expect(englishTake(config, 'dead', false, 1, () => false)).rejects.toThrow('cancelled');
});
test('kills on timeout and allows a new request', async () => {
  vi.useFakeTimers();
  const { child } = stub();
  const take = englishTake(config, 'wait', false, undefined, () => true);
  vi.advanceTimersByTime(5001);
  await expect(take).rejects.toThrow('timeout');
  expect(child.kill).toHaveBeenCalledOnce();
  const next = stub();
  const retry = englishTake(config, 'retry', false, 13, () => true);
  next.ready();
  next.result();
  await expect(retry).resolves.toMatchObject({ rate: 24000 });
});
test.each(['spawn', 'exit', 'input', 'output', 'fatal', 'invalid', 'truncated', 'protocol', 'odd'])(
  'rejects %s errors without stale audio',
  async (kind) => {
    const { child, send, ready } = stub();
    const take = englishTake(config, 'private', false, undefined, () => true);
    if (kind === 'spawn') child.emit('error', new Error('no'));
    if (kind === 'exit') child.emit('close', 1);
    if (kind === 'input') child.stdin.emit('error', new Error('EPIPE'));
    if (kind === 'output') child.stdout.emit('error', new Error('no'));
    if (kind === 'fatal') send({ type: 'fatal', error: { code: 'model_file' } });
    if (kind === 'invalid') child.stdout.write('garbage\n');
    if (kind === 'truncated') send({ type: 'end', stop: 'complete', samples: 1 });
    if (kind === 'protocol') ready(0);
    if (kind === 'odd') {
      ready();
      send({ type: 'chunk', pcm: 'AQ==' });
    }
    await expect(take).rejects.toThrow('KittenTTS');
    expect(child.kill).toHaveBeenCalledOnce();
    child.emit('exit', 1);
  }
);
test('uses explicit interpreter, cache and whisper weights without shell parsing', () => {
  vi.stubEnv('ECHAN_KITTEN_PYTHON', '/test dir/python');
  vi.stubEnv('ECHAN_KITTEN_CACHE', '/test dir/cache');
  vi.stubEnv('ECHAN_ENGLISH_DRAMA', '/test dir/drama.gguf');
  expect(workerCommand('speech', false)).toEqual([
    '/test dir/python',
    '-I',
    '-u',
    expect.stringMatching(/kitten\.py$/),
    '/test dir/cache',
  ]);
  expect(workerCommand('speech', true)).toEqual([
    'speech',
    'worker',
    '/test dir/drama.gguf',
    '--add-voice',
    expect.stringMatching(/whisper\.voice\.gguf$/),
  ]);
});
