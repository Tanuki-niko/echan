// Keep one auxiliary voice model resident. Kitten and Drama use protocol 4
// pipes. Vox uses a local llama-server with the same cancellation lifecycle.
import { VoxServer, voxCommand, voxInput } from './vox.js';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { dataDir } from '../shared/paths.js';

const folder = fileURLToPath(new URL('.', import.meta.url));
const idleMs = 60000;
const progressIdleMs = 5 * idleMs;

export function kittenPaths() {
  const base = path.join(dataDir(), 'kitten');
  const python =
    process.env.ECHAN_KITTEN_PYTHON ||
    path.join(base, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const cache = process.env.ECHAN_KITTEN_CACHE || path.join(base, 'cache');
  return { python, cache };
}

/** @param {string} speech @param {boolean} whisper */
export function workerCommand(speech, whisper) {
  if (whisper) {
    const model =
      process.env.ECHAN_ENGLISH_DRAMA ||
      path.join(os.homedir(), 'Models', 'drama-3', 'Drama-35B-A3B-v3-Q4_K.gguf');
    return [
      speech,
      'worker',
      model,
      '--add-voice',
      'echan=' + path.join(folder, 'voices', 'echan-en-whisper.voice.gguf'),
    ];
  }
  const { python, cache } = kittenPaths();
  return [python, '-I', '-u', path.join(folder, 'kitten.py'), cache];
}

/** @typedef {{pcm:Buffer,rate:number}} Take */
/** @typedef {{resolve:(a:Take)=>void,reject:(e:Error)=>void, request:string, chunks:Buffer[], bytes:number, timer:NodeJS.Timeout, watch:NodeJS.Timeout}} Pending */

class Worker {
  /** @type {Pending|null} */
  pending = null;
  /** @type {NodeJS.Timeout|undefined} */
  idle;
  /** @type {NodeJS.Timeout|undefined} */
  force;
  rate = 0;
  draining = false;
  keepAliveMs = idleMs;
  closed = false;
  /** @param {string[]} command @param {boolean} mandarin */
  constructor(command, mandarin) {
    this.command = command;
    const [bin, ...args] = command;
    const vox = (this.vox = mandarin ? new VoxServer() : null);
    this.label = vox ? 'VoxCPM2' : args[0] === 'worker' ? 'Drama 3 whisper' : 'KittenTTS 2';
    const child = spawn(bin, args, {
      stdio: 'pipe',
      windowsHide: true,
      ...(vox && {
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^LLAMA_/i.test(k))),
          LLAMA_API_KEY: vox.key,
        },
      }),
    });
    this.child = child;
    child.on('error', () => this.stop('cannot start worker'));
    child.stdin.on('error', () => this.stop('broken input'));
    child.once('close', () => {
      this.stop('worker exited');
      clearTimeout(this.force);
      if (worker === this) worker = undefined;
    });
    if (vox) {
      for (const input of [child.stdout, child.stderr]) {
        const log = createInterface({ input });
        log.on('error', () => this.stop('broken output'));
        log.on('line', (line) => {
          if (vox.ready(line)) this.sendVox(vox);
        });
      }
      return;
    }
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout });
    lines.on('error', () => this.stop('broken output'));
    lines.on('line', (line) => this.receive(line));
  }
  /** @param {VoxServer} vox */
  sendVox(vox) {
    const p = this.pending;
    if (!p) return;
    vox.render(p.request).then(
      (take) => {
        if (this.pending === p) this.finish(p, take);
      },
      () => this.stop('synthesis failed')
    );
  }
  /** @param {Pending} p @param {Take} take */
  finish(p, take) {
    this.clear();
    this.idle = setTimeout(() => this.stop(), this.keepAliveMs);
    p.resolve(take);
  }
  // The single Kitten pipe returns requests in order. If a new reply
  // arrives during startup, only send the latest request. Once submitted,
  // drain the old response before sending anything else on that pipe.
  supersede() {
    this.pending?.reject(new Error(this.label + ': cancelled'));
    this.clear();
    this.draining = this.rate !== 0;
  }
  /** @param {string} line */
  receive(line) {
    const p = this.pending;
    if (!p) return;
    try {
      const message = JSON.parse(line);
      if (message.type === 'ready') {
        const rate = message.model.sample_rate;
        if (
          this.rate ||
          message.protocol !== 4 ||
          !Number.isInteger(rate) ||
          rate < 8000 ||
          rate > 192000
        )
          return this.stop('unsupported worker');
        this.rate = rate;
        this.child.stdin.write(p.request);
      } else if (message.type === 'chunk') {
        if (this.draining) return;
        const pcm = Buffer.from(message.pcm, 'base64');
        p.bytes += pcm.length;
        if (pcm.length % 2 || p.bytes > this.rate * 2 * 60) return this.stop('invalid PCM');
        p.chunks.push(pcm);
      } else if (message.type === 'end') {
        if (
          !this.draining &&
          (!p.bytes || message.stop !== 'complete' || message.samples * 2 !== p.bytes)
        )
          return this.stop('incomplete audio');
        if (this.draining) {
          this.draining = false;
          this.child.stdin.write(p.request);
        } else this.finish(p, { pcm: Buffer.concat(p.chunks), rate: this.rate });
      } else if (message.type !== 'progress') {
        const code = message.error?.code;
        this.stop(typeof code === 'string' && /^\w{1,48}$/.test(code) ? code : 'worker failed');
      }
    } catch {
      this.stop('invalid worker response');
    }
  }
  clear() {
    if (this.pending) {
      clearTimeout(this.pending.timer);
      clearInterval(this.pending.watch);
      this.pending = null;
    }
    clearTimeout(this.idle);
  }
  stop(reason = 'cancelled') {
    if (this.closed) return;
    this.closed = true;
    this.vox?.controller.abort();
    this.pending?.reject(new Error(this.label + ': ' + reason + ' (see docs/voice.md)'));
    this.clear();
    this.force = setTimeout(() => this.child.kill('SIGKILL'), 1000);
    this.child.kill();
  }
  /** Keep the old model as the sole worker until the OS confirms exit.
   * @param {number} ms
   */
  waitForClose(ms) {
    return new Promise((resolve, reject) => {
      const closed = () => {
        clearTimeout(timer);
        resolve(undefined);
      };
      const timer = setTimeout(
        () => {
          this.child.off('close', closed);
          reject(new Error(this.label + ': shutdown timeout'));
        },
        Math.min(ms, 5000)
      );
      this.child.once('close', closed);
    });
  }
  /** @param {string} request @param {number} ms @param {()=>boolean} alive @returns {Promise<Take>} */
  render(request, ms, alive) {
    clearTimeout(this.idle);
    return new Promise((resolve, reject) => {
      this.pending = {
        request,
        resolve,
        reject,
        chunks: [],
        bytes: 0,
        timer: setTimeout(() => this.stop('timeout'), ms),
        watch: setInterval(() => {
          if (!alive()) this.stop();
        }, 100),
      };
      if (this.vox?.port) this.sendVox(this.vox);
      else if (this.rate && !this.draining) this.child.stdin.write(request);
    });
  }
}

/** @type {Worker|undefined} */
let worker;
let generation = 0;
export function stopEnglish() {
  generation++;
  worker?.stop();
}

/**
 * @param {Pick<import('./config.js').VoiceConfig,'speech'|'synthTimeoutMs'> & {language?:string,progress?:{enabled:boolean}}} config
 * @param {string} text @param {boolean} whisper @param {number|undefined} seed
 * @param {()=>boolean} alive
 * @returns {Promise<Take>}
 */
export async function englishTake(config, text, whisper, seed, alive) {
  if (!alive()) throw Error('cancelled');
  const mandarin = config.language === 'zh';
  const input = mandarin ? voxInput(text, whisper, seed) : null;
  const command = mandarin ? voxCommand() : workerCommand(config.speech, whisper);
  const ticket = ++generation;
  const kitten = !mandarin && !whisper;
  if (
    worker &&
    !worker.closed &&
    kitten &&
    worker.pending &&
    worker.command.join('\0') === command.join('\0')
  ) {
    worker.supersede();
  } else if (
    worker &&
    (worker.closed || worker.pending || worker.command.join('\0') !== command.join('\0'))
  ) {
    worker.stop();
    if (worker) await worker.waitForClose(config.synthTimeoutMs);
    if (ticket !== generation || !alive()) throw Error('cancelled');
  }
  worker ??= new Worker(command, mandarin);
  worker.keepAliveMs = kitten && config.progress?.enabled ? progressIdleMs : idleMs;
  if (input) return worker.render(input, config.synthTimeoutMs, alive);
  const request = {
    type: 'synthesize',
    id: 'take',
    text: whisper ? '[whispers] ' + text : text,
    voice: 'echan',
    seed: seed ?? (whisper ? 42 : 13),
  };
  const active = worker;
  const take = active.render(JSON.stringify(request) + '\n', config.synthTimeoutMs, alive);
  if (!active.draining) return take;
  try {
    return await take;
  } catch (error) {
    // Failure came from the discarded line. Retry only if this request
    // was never sent and has not itself been stopped or replaced.
    if (!active.draining || ticket !== generation || !alive()) throw error;
    return englishTake(config, text, whisper, seed, alive);
  }
}
