// Orca's plugin typings do not carry @types/node (the plugin has no dependencies). These are the
// few Node builtins the guard adapter uses, declared narrowly so `npx tsc -p .` stays useful.
declare const process: { execPath: string; env: Record<string, string | undefined>; platform: string; getuid?: () => number }

declare module 'node:child_process' {
  export type SpawnSyncResult = {
    status: number | null
    stdout: string | null
    stderr: string | null
    error?: { message?: string }
  }
  export function spawnSync(
    command: string,
    args?: readonly string[],
    options?: { cwd?: string; encoding?: 'utf8'; timeout?: number; env?: Record<string, string | undefined> },
  ): SpawnSyncResult
}

declare module 'node:crypto' {
  export function createHmac(algorithm: string, key: string): {
    update(data: string): { digest(encoding: 'hex'): string }
  }
  export function randomBytes(size: number): { toString(encoding: 'hex'): string }
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function writeFileSync(
    path: string,
    data: string,
    options?: { mode?: number; flag?: string },
  ): void
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void
  export function mkdtempSync(prefix: string): string
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
  export function statSync(path: string): { size: number; mode: number; uid: number; isFile(): boolean }
  export function openSync(path: string, flags: string): number
  export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number
  export function closeSync(fd: number): void
}

declare module 'node:path' {
  export function basename(path: string): string
  export function dirname(path: string): string
  export function join(...parts: string[]): string
  export function resolve(...parts: string[]): string
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
  export function pathToFileURL(path: string): URL
}

declare module 'node:os' {
  export function tmpdir(): string
}

declare module 'node:http' {
  export type IncomingMessage = { headers: Record<string, string | string[] | undefined> }
  export type ServerResponse = {
    setHeader(name: string, value: string): void
    end(data?: string): void
  }
  export type Server = {
    listen(port: number, host: string, callback: () => void): void
    address(): { port: number } | string | null
    close(callback: () => void): void
    closeAllConnections(): void
  }
  export function createServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Server
}
