// The VoxCPM2 GGUF uses llama.cpp's /tts protocol. Each daemon owns
// one authenticated loopback server, started on the first Mandarin line.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/** @type {((s:string)=>string)|undefined} */
let toSimplified;
/** @param {string} text */
export function simplifyMandarin(text) {
  // Defer dictionary loading until zh speech or QA actually needs it.
  const convert = (toSimplified ??= createRequire(import.meta.url)('opencc-js/t2cn').Converter({
    from: 'tw',
    to: 'cn',
  }));
  return convert(text);
}

function serverPath() {
  if (process.env.ECHAN_VOX_SERVER) return process.env.ECHAN_VOX_SERVER;
  const exe = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const root = path.join(os.homedir(), '.local', 'share', 'llama.cpp');
  if (existsSync(root)) {
    for (const dir of readdirSync(root)
      .filter((d) => /^b\d+$/.test(d))
      .sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))) {
      const candidate = path.join(root, dir, exe);
      if (existsSync(candidate)) return candidate;
    }
  }
  return exe;
}
export function voxCommand() {
  const dir = process.env.ECHAN_VOX_DIR || path.join(os.homedir(), 'Models', 'VoxCPM2');
  return [
    serverPath(),
    '-m',
    path.join(dir, 'VoxCPM2-BF16.gguf'),
    '-mm',
    path.join(dir, 'mmproj-VoxCPM2-BF16.gguf'),
    '-ngl',
    '99',
    '-c',
    '2048',
    '-np',
    '1',
    '--host',
    '127.0.0.1',
    '--port',
    '0',
    '--no-ui',
    '--no-slots',
  ];
}

const soft = '(甜美轻柔的少女音，微笑着，语气亲切自然，语速稍慢)';
const whisper = '(whispers with a cute, shy smile)';
/** @param {string} text @param {boolean} quiet @param {number|undefined} seed */
export function voxInput(text, quiet, seed) {
  return JSON.stringify({
    quiet,
    input: (quiet ? whisper : soft) + simplifyMandarin(text),
    seed: seed ?? (quiet ? 13 : 42),
    temperature: 0.85,
    n_predict: 256,
  });
}

export class VoxServer {
  key = randomUUID();
  controller = new AbortController();
  port = 0;
  /** @type {{air?: string, sugar?: string}} */
  speakers = {};
  /** @param {string} line */
  ready(line) {
    if (this.port) return false;
    const port = Number(/listening on http:\/\/(?:127\.0\.0\.1|localhost):(\d+)\b/.exec(line)?.[1]);
    if (!port || port > 65535) return false;
    this.port = port;
    return true;
  }
  /** @param {string} input */
  async render(input) {
    // Select per take so a whisper never changes the following reply.
    const { quiet, ...request } = JSON.parse(input);
    const name = quiet ? 'air' : 'sugar';
    const speaker = (this.speakers[name] ??= readFileSync(
      new URL(`./voices/echan-zh-${name}.wav`, import.meta.url),
      'base64'
    ));
    const response = await fetch('http://127.0.0.1:' + this.port + '/tts', {
      method: 'POST',
      redirect: 'error',
      signal: this.controller.signal,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.key },
      body: JSON.stringify({ ...request, speaker_ref_b64: speaker }),
    });
    if (!response.ok) throw Error('Vox synthesis failed');
    const b = Buffer.from(await response.arrayBuffer());
    // llama-server returns a non-streamed, mono 48 kHz / 16-bit PCM WAV.
    if (
      b.length <= 44 ||
      b.length > 44 + 48000 * 2 * 60 ||
      b.length % 2 ||
      b.toString('ascii', 0, 4) !== 'RIFF' ||
      b.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
      b.readUInt32LE(16) !== 16 ||
      b.readUInt16LE(20) !== 1 ||
      b.readUInt16LE(22) !== 1 ||
      b.readUInt32LE(24) !== 48000 ||
      b.readUInt16LE(34) !== 16 ||
      b.toString('ascii', 36, 40) !== 'data' ||
      b.readUInt32LE(40) !== b.length - 44
    )
      throw Error('Invalid Vox audio');
    return { pcm: b.subarray(44), rate: 48000 };
  }
}
