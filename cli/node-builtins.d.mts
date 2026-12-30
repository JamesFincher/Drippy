// Self-contained ambient declarations for Node built-ins used by bin/**/*.mjs and cli/**/*.mjs
// so `tsc -p tsconfig.cli.json` runs offline with zero external @types/node install.

declare const process: {
  argv: string[];
  env: Record<string, string | undefined>;
  cwd(): string;
  chdir(dir: string): void;
  exit(code?: number): never;
  exitCode?: number | string | undefined;
  pid: number;
  ppid: number;
  getuid?: () => number;
  getgid?: () => number;
  platform: string;
  arch: string;
  version: string;
  versions: Record<string, string | undefined>;
  execPath: string;
  execArgv: string[];
  stdout: { write(chunk: any, ...args: any[]): boolean; isTTY?: boolean };
  stderr: { write(chunk: any, ...args: any[]): boolean; isTTY?: boolean };
  stdin: any;
  kill(pid: number, signal?: string | number): boolean;
  hrtime: { (): [number, number]; bigint(): bigint };
  on(event: string, listener: (...args: any[]) => void): any;
  once(event: string, listener: (...args: any[]) => void): any;
  off(event: string, listener: (...args: any[]) => void): any;
  removeListener(event: string, listener: (...args: any[]) => void): any;
  nextTick(cb: (...args: any[]) => void, ...args: any[]): void;
};

declare const Buffer: {
  from(data: any, encodingOrOffset?: any, length?: any): Uint8Array & { toString(enc?: string): string; equals(other: Uint8Array): boolean };
  alloc(size: number, fill?: any, encoding?: any): Uint8Array & { toString(enc?: string): string };
  allocUnsafe(size: number): Uint8Array & { toString(enc?: string): string };
  concat(list: Uint8Array[], totalLength?: number): Uint8Array & { toString(enc?: string): string };
  byteLength(value: any, encoding?: string): number;
  isBuffer(obj: any): boolean;
};

declare module "node:assert/strict" {
  const assert: any;
  export default assert;
  export const ok: any;
  export const equal: any;
  export const notEqual: any;
  export const deepEqual: any;
  export const notDeepEqual: any;
  export const strictEqual: any;
  export const match: any;
  export const throws: any;
  export const rejects: any;
  export const fail: any;
}

declare module "node:child_process" {
  export function execFileSync(cmd: string, args?: readonly string[] | any, opts?: any): any;
  export function execSync(cmd: string, opts?: any): any;
  export function spawnSync(cmd: string, args?: readonly string[] | any, opts?: any): {
    pid: number;
    stdout: any;
    stderr: any;
    status: number | null;
    signal: string | null;
    error?: Error;
  };
  export function spawn(cmd: string, args?: readonly string[] | any, opts?: any): any;
  export function execFile(cmd: string, args?: any, opts?: any, cb?: any): any;
}

declare module "node:crypto" {
  export function createHash(alg: string): { update(data: any, enc?: string): any; digest(enc?: string): any };
  export function createHmac(alg: string, key: any): { update(data: any, enc?: string): any; digest(enc?: string): any };
  export function randomBytes(size: number): Uint8Array & { toString(enc?: string): string };
  export function randomUUID(): string;
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
  export function generateKeyPairSync(type: string, options?: any): { publicKey: any; privateKey: any };
  export function createPublicKey(key: any): any;
  export function createPrivateKey(key: any): any;
  export function sign(alg: string | null, data: Uint8Array, key: any): Uint8Array & { toString(enc?: string): string };
  export function verify(alg: string | null, data: Uint8Array, key: any, signature: Uint8Array): boolean;
  const cryptoDefault: any;
  export default cryptoDefault;
}

declare module "node:fs" {
  const fs: any;
  export default fs;
  export const existsSync: (p: any) => boolean;
  export const readFileSync: (p: any, opts?: any) => any;
  export const writeFileSync: (p: any, data: any, opts?: any) => void;
  export const mkdirSync: (p: any, opts?: any) => any;
  export const rmSync: (p: any, opts?: any) => void;
  export const rmdirSync: (p: any, opts?: any) => void;
  export const unlinkSync: (p: any) => void;
  export const renameSync: (oldP: any, newP: any) => void;
  export const copyFileSync: (src: any, dest: any, mode?: number) => void;
  export const cpSync: (src: any, dest: any, opts?: any) => void;
  export const readdirSync: (p: any, opts?: any) => any[];
  export const statSync: (p: any, opts?: any) => any;
  export const lstatSync: (p: any, opts?: any) => any;
  export const realpathSync: ((p: any, opts?: any) => string) & { native(p: any): string };
  export const chmodSync: (p: any, mode: any) => void;
  export const openSync: (p: any, flags: any, mode?: any) => number;
  export const closeSync: (fd: number) => void;
  export const writeSync: (fd: number, data: any, ...rest: any[]) => number;
  export const readSync: (fd: number, buf: any, ...rest: any[]) => number;
  export const fstatSync: (fd: number) => any;
  export const mkdtempSync: (prefix: string, opts?: any) => string;
  export const symlinkSync: (target: any, p: any, type?: string) => void;
  export const accessSync: (p: any, mode?: number) => void;
  export const appendFileSync: (p: any, data: any, opts?: any) => void;
  export const constants: Record<string, number>;
}

declare module "node:module" {
  export function createRequire(url: string | URL): any;
  export function isBuiltin(id: string): boolean;
  export const builtinModules: string[];
}

declare module "node:net" {
  export function createServer(...args: any[]): any;
  export function createConnection(...args: any[]): any;
  export function connect(...args: any[]): any;
  const net: any;
  export default net;
}

declare module "node:os" {
  const os: any;
  export default os;
  export function homedir(): string;
  export function tmpdir(): string;
  export function platform(): string;
  export function arch(): string;
  export function cpus(): any[];
  export function release(): string;
  export function type(): string;
}

declare module "node:path" {
  const path: any;
  export default path;
  export function resolve(...paths: string[]): string;
  export function join(...paths: string[]): string;
  export function dirname(p: string): string;
  export function basename(p: string, ext?: string): string;
  export function extname(p: string): string;
  export function relative(from: string, to: string): string;
  export function isAbsolute(p: string): boolean;
  export function normalize(p: string): string;
  export const sep: string;
  export const posix: any;
  export const win32: any;
}

declare module "node:readline" {
  export function createInterface(opts: any): any;
  const rl: any;
  export default rl;
}

declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(location: string, options?: any);
    exec(sql: string): void;
    prepare(sql: string): {
      run(...params: any[]): any;
      get(...params: any[]): any;
      all(...params: any[]): any[];
      columns?(): any[];
      setAllowBareNamedParameters?(b: boolean): void;
    };
    close(): void;
  }
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
  export function pathToFileURL(p: string): URL;
  export { URL, URLSearchParams };
}

declare module "node:zlib" {
  const zlib: any;
  export default zlib;
  export function gzipSync(buf: any, opts?: any): Uint8Array & { length: number };
  export function gunzipSync(buf: any, opts?: any): Uint8Array & { length: number };
  export function brotliCompressSync(buf: any, opts?: any): Uint8Array;
  export function deflateSync(buf: any, opts?: any): Uint8Array;
}
