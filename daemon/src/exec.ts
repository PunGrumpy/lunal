import type { ExecResult } from '@lunal/shared'
import * as p from './params.ts'
import type { Rpc } from './rpc.ts'
import { markPathStale } from './login-path.ts'

/** Most output kept per stream: a noisy command can't blow up memory or the message. */
const MAX_OUTPUT_BYTES = 1024 * 1024
const MAX_TIMEOUT_MS = 30 * 60_000

/** Reads a stream to text, keeping the first MAX_OUTPUT_BYTES and draining the rest. */
export const readExecStream = async (stream: ReadableStream<Uint8Array>, abort: AbortSignal) => {
  const reader = stream.getReader()
  const onAbort = () => void reader.cancel().catch(() => {})
  if (abort.aborted) onAbort()
  else abort.addEventListener('abort', onAbort, { once: true })
  const chunks: Uint8Array[] = []
  let kept = 0
  let dropped = false
  try {
    while (!abort.aborted) {
      const { done, value } = await reader.read()
      if (done) break
      if (kept >= MAX_OUTPUT_BYTES) {
        dropped = true
        continue
      }
      const piece = value.subarray(0, MAX_OUTPUT_BYTES - kept)
      chunks.push(piece)
      kept += piece.length
      if (piece.length < value.length) dropped = true
    }
  } catch (error) {
    if (!abort.aborted) throw error
  } finally {
    abort.removeEventListener('abort', onAbort)
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return dropped ? `${text}\n[output truncated at ${MAX_OUTPUT_BYTES} bytes]` : text
}

const killCommand = (pid: number, kill: (pid: number, signal?: number | NodeJS.Signals) => boolean) => {
  if (process.platform !== 'win32') {
    try {
      kill(-pid, 'SIGKILL')
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  try {
    kill(pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

/** Runs a command in a login shell (so tools installed by nvm, pyenv… are on PATH). */
export const runCommand = async (input: {
  command: string
  cwd?: string
  env?: Record<string, string>
  timeoutMs: number
}): Promise<ExecResult> => {
  markPathStale()
  const proc = Bun.spawn(['bash', '-lc', input.command], {
    cwd: input.cwd,
    env: { ...process.env, ...input.env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    detached: process.platform !== 'win32',
  })
  let timedOut = false
  const abort = new AbortController()
  const timer = setTimeout(() => {
    timedOut = true
    abort.abort()
    if (proc.pid) killCommand(proc.pid, process.kill)
  }, input.timeoutMs)
  try {
    const [stdout, stderr, code] = await Promise.all([
      readExecStream(proc.stdout, abort.signal),
      readExecStream(proc.stderr, abort.signal),
      proc.exited,
    ])
    return { exitCode: timedOut ? null : code, stdout, stderr, timedOut }
  } finally {
    clearTimeout(timer)
  }
}

export const registerExec = (rpc: Rpc) =>
  rpc.on('exec', async (raw) => {
    const params = p.object(raw)
    return runCommand({
      command: p.string(params, 'command', 100_000),
      cwd: p.optionalPath(params, 'cwd'),
      env: p.env(params),
      timeoutMs: p.int(params, 'timeoutMs', 1000, MAX_TIMEOUT_MS),
    })
  })
