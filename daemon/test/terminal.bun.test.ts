import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Rpc } from '../src/rpc.ts'
import { registerTerminal, viewTerminal } from '../src/terminal.ts'

const rpc = new Rpc()
registerTerminal(rpc)

const terminalEvents: Array<{ id: string; data: string }> = []
beforeEach(() => {
  terminalEvents.length = 0
  rpc.attach((event, data) => {
    if (event === 'terminal.data') terminalEvents.push(data as { id: string; data: string })
    return true
  })
})

const open = (id: string, extra: Record<string, unknown> = {}) => rpc.call('terminal.open', { id, cols: 80, rows: 24, ...extra })

const close = (id: string) => rpc.call('terminal.close', { id })

const shellHistory = async (id: string) => {
  const listed = await rpc.call('terminal.list', { history: true })
  expect(listed.ok).toBe(true)
  const row = (listed.result as { id: string; history?: string }[]).find((s) => s.id === id)
  return row?.history ? Buffer.from(row.history, 'base64').toString('utf8') : ''
}

const stateFile = (id: string, which: 'cwd' | 'cmd') =>
  join(tmpdir(), 'lunal-daemon', 'terminals', `${id.replace(/[^\w-]/g, '_')}.${which}`)

const waitForCwd = async (id: string, ms = 15_000) => {
  const until = Date.now() + ms
  const path = stateFile(id, 'cwd')
  while (Date.now() < until) {
    if (existsSync(path) && readFileSync(path, 'utf8').trim()) return
    await Bun.sleep(50)
  }
  throw new Error(`timed out waiting for ${id} cwd`)
}

afterEach(async () => {
  const listed = await rpc.call('terminal.list', {})
  if (listed.ok) {
    for (const shell of listed.result as { id: string }[]) await close(shell.id)
  }
  rpc.attach(null)
})

const eventText = (events: Array<{ data: string }>) => events.map((event) => Buffer.from(event.data, 'base64').toString('utf8')).join('')

describe('terminal.attach', () => {
  test('does not emit terminal.data for bytes already returned in attach', async () => {
    const id = `attach-${randomUUID()}`
    expect(await open(id)).toMatchObject({ ok: true })
    await waitForCwd(id)
    rpc.notify('terminal.input', { id, data: 'printf "p"\r' })
    await Bun.sleep(20)
    for (let attempt = 0; attempt < 20; attempt++) {
      const left = `att${randomUUID().slice(0, 6)}`
      const right = randomUUID().slice(0, 6)
      const marker = `${left}${right}`
      rpc.notify('terminal.input', { id, data: `printf '%s%s\\n' ${left} ${right}\r` })
      const until = Date.now() + 3_000
      let attached: Awaited<ReturnType<Rpc['call']>> | null = null
      while (Date.now() < until) {
        if (!(await shellHistory(id)).includes(marker)) {
          await Bun.sleep(1)
          continue
        }
        if (eventText(terminalEvents).includes(marker)) break
        terminalEvents.length = 0
        attached = await rpc.call('terminal.attach', { id, cols: 80, rows: 24 })
        break
      }
      if (!attached?.ok) continue
      const replay = Buffer.from((attached.result as { data: string }).data, 'base64').toString('utf8')
      expect(replay).toContain(marker)
      await Bun.sleep(30)
      expect(eventText(terminalEvents).includes(marker)).toBe(false)
      return
    }
    throw new Error('could not attach with replayed bytes left un-flushed and not re-emitted on terminal.data')
  }, 30_000)

  test('flushes pending outbox bytes to a direct viewer on attach without terminal.data replay', async () => {
    const id = `direct-${randomUUID()}`
    expect(await open(id)).toMatchObject({ ok: true })
    await waitForCwd(id)
    const viewerChunks: Uint8Array[] = []
    const direct = viewTerminal(id, {
      output: (chunk) => viewerChunks.push(chunk),
      close: () => {},
    })
    expect(direct).not.toBeNull()
    rpc.notify('terminal.input', { id, data: 'printf "p"\r' })
    await Bun.sleep(20)
    const viewerText = () => Buffer.concat(viewerChunks).toString('utf8')
    for (let attempt = 0; attempt < 20; attempt++) {
      const left = `dir${randomUUID().slice(0, 6)}`
      const right = randomUUID().slice(0, 6)
      const marker = `${left}${right}`
      rpc.notify('terminal.input', { id, data: `printf '%s%s\\n' ${left} ${right}\r` })
      const until = Date.now() + 3_000
      let attached: Awaited<ReturnType<Rpc['call']>> | null = null
      while (Date.now() < until) {
        if (!(await shellHistory(id)).includes(marker)) {
          await Bun.sleep(1)
          continue
        }
        if (eventText(terminalEvents).includes(marker) || viewerText().includes(marker)) break
        terminalEvents.length = 0
        attached = await rpc.call('terminal.attach', { id, cols: 80, rows: 24 })
        break
      }
      if (!attached?.ok) continue
      expect(viewerText()).toContain(marker)
      const replay = Buffer.from((attached.result as { data: string }).data, 'base64').toString('utf8')
      expect(replay).toContain(marker)
      await Bun.sleep(30)
      expect(eventText(terminalEvents).includes(marker)).toBe(false)
      direct!.detach()
      return
    }
    throw new Error('could not attach with pending outbox bytes for a direct viewer')
  }, 30_000)
})

describe('typeWhenReady', () => {
  test('from a closed terminal does not type into a reopened one with the same id', async () => {
    const id = `stale-${randomUUID()}`
    const waitDir = mkdtempSync(join(tmpdir(), 'lunal-wait-'))
    const waitFor = join(waitDir, 'block')
    writeFileSync(waitFor, '')
    try {
      expect(await open(id, { run: 'echo STALE_SHOULD_NOT_APPEAR', enter: true, waitFor })).toMatchObject({ ok: true })
      rmSync(waitFor)
      await waitForCwd(id)
      await close(id)
      const reopened = open(id, { run: 'echo FRESH_OK', enter: true })
      await Bun.sleep(200)
      expect(await reopened).toMatchObject({ ok: true })
      await Bun.sleep(1_500)
      const text = await shellHistory(id)
      expect(text).toContain('FRESH_OK')
      expect(text).not.toContain('STALE_SHOULD_NOT_APPEAR')
    } finally {
      rmSync(waitDir, { recursive: true, force: true })
    }
  })
})

describe('terminal.open once', () => {
  test('a failed spawn does not block a later once open for the same id', async () => {
    const id = `spawn-${randomUUID()}`
    const spawn = Bun.spawn
    let attempts = 0
    // @ts-expect-error test double
    Bun.spawn = (...args: Parameters<typeof spawn>) => {
      attempts++
      if (attempts === 1) throw new Error('spawn failed')
      return spawn(...args)
    }
    try {
      const bad = await open(id, { once: true })
      expect(bad.ok).toBe(false)
      const good = await open(id, { once: true })
      expect(good).toMatchObject({ ok: true, result: { pid: expect.any(Number) } })
    } finally {
      Bun.spawn = spawn
    }
  })
})
