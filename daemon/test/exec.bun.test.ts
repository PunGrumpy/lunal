import { execSync } from 'node:child_process'
import { afterEach, expect, test } from 'bun:test'
import { readExecStream, runCommand } from '../src/exec.ts'

const sleepProcs = () => {
  try {
    return execSync('pgrep -xf "sleep 100"', { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
  } catch {
    return []
  }
}

afterEach(() => {
  for (const pid of sleepProcs()) {
    try {
      process.kill(Number(pid), 'SIGKILL')
    } catch {
      // gone
    }
  }
})

test('a short timeout ends promptly and leaves no background sleep children', async () => {
  const before = sleepProcs().length
  const start = Date.now()
  const result = await runCommand({ command: 'sleep 100 & sleep 100', timeoutMs: 250 })
  const elapsed = Date.now() - start
  expect(result.timedOut).toBe(true)
  expect(elapsed).toBeLessThan(3_000)
  await Bun.sleep(300)
  expect(sleepProcs().length).toBe(before)
})

test('readExecStream returns when a blocked read is cancelled', async () => {
  const stream = new ReadableStream<Uint8Array>({
    pull() {
      return new Promise(() => {})
    },
  })
  const abort = new AbortController()
  const reading = readExecStream(stream, abort.signal)
  await Bun.sleep(20)
  abort.abort()
  const start = Date.now()
  await reading
  expect(Date.now() - start).toBeLessThan(500)
})

test('timeout returns while a child keeps stdout open', async () => {
  const start = Date.now()
  const result = await runCommand({ command: 'tail -f /dev/null', timeoutMs: 250 })
  const elapsed = Date.now() - start
  expect(result.timedOut).toBe(true)
  expect(elapsed).toBeLessThan(2_000)
})

test('timeout kills the command process group', async () => {
  const killed: number[] = []
  const kill = process.kill
  process.kill = (pid, signal) => {
    killed.push(pid)
    return kill(pid, signal)
  }
  try {
    await runCommand({ command: 'sleep 100 & sleep 100', timeoutMs: 200 })
    expect(killed.some((pid) => pid < 0)).toBe(true)
  } finally {
    process.kill = kill
  }
})
