import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import * as plugin from '../index.js'

const TEST_RUNTIME = mkdtempSync(join(tmpdir(), 'dsh-notifications-runtime-'))
process.env.DSH_DESKTOP_RUNTIME_DIR = TEST_RUNTIME
after(() => rmSync(TEST_RUNTIME, { recursive: true, force: true }))

const SESSION = {
  id: 'session-1',
  header: { cwd: '/home/me/Project' },
}

function fakeContext() {
  return {
    get(service) {
      if (service === 'sessionTitle') {
        return { get: () => ({ title: 'My session' }) }
      }
      if (service === 'workspaceRegistry') {
        return {
          list: () => [
            {
              title: 'My workspace',
              path: '/home/me/Project',
              sessionIds: ['session-1'],
            },
          ],
        }
      }
      return undefined
    },
  }
}

test('turn-end events map to completion, failure, or nothing', () => {
  assert.equal(
    plugin.describeTurnEnd({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
      ?.title,
    'Turn completed',
  )
  assert.equal(
    plugin.describeTurnEnd({ type: 'turn/end', data: { reason: { kind: 'error' } } })
      ?.title,
    'Turn failed',
  )
  assert.equal(
    plugin.describeTurnEnd({ type: 'turn/end', data: { reason: { kind: 'aborted' } } }),
    null,
  )
  assert.equal(
    plugin.describeTurnEnd(
      { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      { notifyOnTurnComplete: false },
    ),
    null,
  )
  assert.equal(
    plugin.describeTurnEnd(
      { type: 'turn/end', data: { reason: { kind: 'error' } } },
      { notifyOnFailure: false },
    ),
    null,
  )
})

test('approval mapping can be turned off', () => {
  assert.equal(plugin.describeApproval()?.title, 'Approval needed')
  assert.equal(plugin.describeApproval({ notifyOnApproval: false }), null)
})

test('subagent sessions are filtered unless explicitly included', () => {
  const child = { id: 'child', header: { origin: 'subagent', cwd: '/tmp' } }
  assert.equal(plugin.shouldNotifyForSession(child), false)
  assert.equal(
    plugin.shouldNotifyForSession(child, { includeSubagentSessions: true }),
    true,
  )
  assert.equal(plugin.shouldNotifyForSession(SESSION), true)
})

test('notification text sanitizes links, secrets, control characters and length', () => {
  const text = plugin.sanitizeText(
    '  https://example.test/x?token=hidden token=another\napi_key=sk-1234567890abcdef  ',
  )
  assert.doesNotMatch(text, /hidden|another|sk-1234567890abcdef/)
  assert.match(text, /\[link\]/)
  assert.match(text, /token=\[redacted\]/)
  assert.doesNotMatch(text, /\n/)
  assert.equal(plugin.sanitizeText('x'.repeat(200), 20).length, 20)
})

test('session display name prefers the configured name and never reads message bodies', () => {
  const session = {
    ...SESSION,
    messages: [{ text: 'TOP SECRET PROMPT' }],
  }
  assert.equal(plugin.sessionDisplayName(session, fakeContext()), 'My workspace')
  assert.equal(
    plugin.sessionDisplayName(session, fakeContext(), { nameSource: 'session' }),
    'My session',
  )
  assert.equal(
    plugin.sessionDisplayName(session, fakeContext(), { nameSource: 'workspace' }),
    'My workspace',
  )
  assert.equal(
    plugin.sessionDisplayName(session, { get: () => undefined }, { nameSource: 'session' }),
    'Project',
  )
  const noWorkspace = {
    get(service) {
      if (service === 'sessionTitle') {
        return { get: () => ({ title: 'TOP SECRET PROMPT' }) }
      }
      return undefined
    },
  }
  assert.equal(
    plugin.sessionDisplayName(session, noWorkspace, { nameSource: 'workspace' }),
    'Project',
  )
  const tokenTitle = {
    get: () => ({ title: 'Fix token=supersecret https://example.test/x' }),
  }
  const sanitized = plugin.sessionDisplayName(
    session,
    { get: () => tokenTitle },
    { nameSource: 'session' },
  )
  assert.doesNotMatch(sanitized, /supersecret|https?:\/\//)
  assert.doesNotMatch(sanitized, /TOP SECRET/)
})

test('notification arguments carry only the event label and safe name', () => {
  const args = plugin.notificationArgs({
    title: 'Turn completed',
    body: 'My session token=supersecret',
    icon: 'dialog-information',
  })
  assert.ok(args.includes('--app-name=DeepSeek Harness'))
  assert.ok(args.includes('--icon=dialog-information'))
  assert.ok(args.includes('--urgency=normal'))
  assert.ok(args.includes('Turn completed'))
  assert.ok(args.some((arg) => arg.includes('My session')))
  assert.ok(!args.some((arg) => arg.includes('supersecret')))
})

test('runtime directory resolution matches the desktop app', () => {
  assert.equal(
    plugin.runtimeDir({ DSH_DESKTOP_RUNTIME_DIR: '/tmp/runtime' }),
    '/tmp/runtime',
  )
  assert.equal(
    plugin.runtimeDir({ XDG_RUNTIME_DIR: '/run/user/1000' }),
    '/run/user/1000/dsh-desktop',
  )
  assert.equal(
    plugin.runtimeDir({ XDG_STATE_HOME: '/tmp/state' }),
    '/tmp/state/dsh-desktop',
  )
})

test('desktopShellOpen validates the marker PID and the DSH shell command line', () => {
  assert.equal(plugin.parseShellPid('4321\n'), 4321)
  assert.equal(plugin.parseShellPid('not-a-pid'), null)
  assert.equal(plugin.parseShellPid('0'), null)
  assert.equal(plugin.isDshShellCmdline('python3\u0000-m\u0000dsh_desktop\u0000'), true)
  assert.equal(plugin.isDshShellCmdline('node\u0000other\u0000'), false)

  const dir = mkdtempSync(join(tmpdir(), 'dsh-notifications-presence-'))
  try {
    const marker = join(dir, 'shell.pid')
    writeFileSync(marker, '4321\n')
    const base = {
      env: { DSH_DESKTOP_RUNTIME_DIR: dir },
      isAlive: () => true,
      readCmdline: () => 'python3\u0000-m\u0000dsh_desktop\u0000',
    }
    assert.equal(plugin.desktopShellOpen(base), true)
    assert.equal(
      plugin.desktopShellOpen({ ...base, isAlive: () => false }),
      false,
    )
    assert.equal(
      plugin.desktopShellOpen({ ...base, readCmdline: () => 'node\u0000other\u0000' }),
      false,
    )
    rmSync(marker)
    assert.equal(plugin.desktopShellOpen(base), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('desktopAppRunning validates the separate app.pid marker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-notifications-app-'))
  try {
    const marker = join(dir, 'app.pid')
    writeFileSync(marker, '4321\n')
    const base = {
      env: { DSH_DESKTOP_RUNTIME_DIR: dir },
      isAlive: () => true,
      readCmdline: () => 'python3\u0000-m\u0000dsh_desktop\u0000',
    }
    assert.equal(plugin.desktopAppRunning(base), true)
    assert.equal(plugin.desktopAppRunning({ ...base, isAlive: () => false }), false)
    assert.equal(
      plugin.desktopAppRunning({ ...base, readCmdline: () => 'node\u0000other\u0000' }),
      false,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('markTrayAttention writes a private marker only for a live desktop app', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-notifications-attention-'))
  try {
    const marker = join(dir, 'app.pid')
    writeFileSync(marker, '4321\n')
    const base = {
      env: { DSH_DESKTOP_RUNTIME_DIR: dir },
      isAlive: () => true,
      readCmdline: () => 'python3\u0000-m\u0000dsh_desktop\u0000',
    }
    assert.equal(plugin.markTrayAttention(base), true)
    const attention = join(dir, 'attention')
    assert.equal(existsSync(attention), true)
    assert.match(readFileSync(attention, 'utf8'), /^\d+\n$/)
    assert.equal(statSync(attention).mode & 0o777, 0o600)
    rmSync(attention)
    assert.equal(
      plugin.markTrayAttention({ ...base, isAlive: () => false }),
      false,
    )
    assert.equal(existsSync(attention), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('notifications mark tray attention while the desktop app is running', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-notifications-notify-attention-'))
  const oldRuntime = process.env.DSH_DESKTOP_RUNTIME_DIR
  const child = spawn(
    process.execPath,
    ['-e', 'setTimeout(() => {}, 30000)', 'dsh_desktop'],
    { stdio: 'ignore' },
  )
  try {
    await new Promise((resolve) => child.once('spawn', resolve))
    await delay(50)
    process.env.DSH_DESKTOP_RUNTIME_DIR = dir
    writeFileSync(join(dir, 'app.pid'), `${child.pid}\n`)
    const descriptor = {
      type: 'turn/end',
      data: { reason: { kind: 'completed' } },
    }
    const fakeSpawn = () => ({ on() {}, unref() {} })
    assert.equal(
      plugin.notifyForSessionEvent(
        fakeContext(),
        SESSION,
        descriptor,
        { notifier: 'fake-notify', suppressWhileDesktopOpen: false },
        fakeSpawn,
      ),
      true,
    )
    assert.equal(existsSync(join(dir, 'attention')), true)
    rmSync(join(dir, 'attention'))
    rmSync(join(dir, 'app.pid'))
    plugin.notifyForSessionEvent(
      fakeContext(),
      SESSION,
      descriptor,
      { notifier: 'fake-notify', suppressWhileDesktopOpen: false },
      fakeSpawn,
    )
    assert.equal(existsSync(join(dir, 'attention')), false)
  } finally {
    const exited = new Promise((resolve) => child.once('exit', resolve))
    child.kill('SIGTERM')
    await exited
    if (oldRuntime === undefined) delete process.env.DSH_DESKTOP_RUNTIME_DIR
    else process.env.DSH_DESKTOP_RUNTIME_DIR = oldRuntime
    rmSync(dir, { recursive: true, force: true })
  }
})

test('notifyForSessionEvent runs the configured notifier without message content', () => {
  let captured
  const ok = plugin.notifyForSessionEvent(
    fakeContext(),
    SESSION,
    {
      type: 'turn/end',
      data: {
        reason: { kind: 'completed' },
        message: 'TOP SECRET RESPONSE',
      },
    },
    { notifier: 'fake-notify', suppressWhileDesktopOpen: false },
    (command, args, options) => {
      captured = { command, args, options }
      return { on() {}, unref() {} }
    },
  )
  assert.equal(ok, true)
  assert.equal(captured.command, 'fake-notify')
  assert.ok(!captured.args.some((arg) => arg.includes('TOP SECRET')))
  assert.ok(captured.args.includes('Turn completed'))
  assert.ok(captured.args.includes('My workspace'))
})

test('approval notifications carry no tool, reason, or prompt text', () => {
  let captured
  const request = {
    agent: { id: 'session-1', session: SESSION },
    toolName: 'bash',
    reason: 'run rm -rf with secret token=supersecret',
    signal: { aborted: false },
  }
  const ok = plugin.notifyForApprovalRequest(
    fakeContext(),
    request,
    { notifier: 'fake-notify', suppressWhileDesktopOpen: false },
    (command, args, options) => {
      captured = { command, args, options }
      return { on() {}, unref() {} }
    },
  )
  assert.equal(ok, true)
  assert.equal(captured.command, 'fake-notify')
  assert.ok(captured.args.includes('Approval needed'))
  assert.ok(captured.args.includes('My workspace'))
  assert.ok(!captured.args.some((arg) => arg.includes('bash')))
  assert.ok(!captured.args.some((arg) => arg.includes('supersecret')))
  assert.ok(!captured.args.some((arg) => arg.includes('rm -rf')))
  assert.equal(
    plugin.notifyForApprovalRequest(
      fakeContext(),
      { ...request, signal: { aborted: true } },
      { notifyOnApproval: true },
      () => {
        throw new Error('must not spawn for an aborted approval')
      },
    ),
    false,
  )
})

test('apply registers both listeners and always continues an approval waterfall', async () => {
  const listeners = new Map()
  const ctx = {
    on(name, listener) {
      listeners.set(name, listener)
    },
    get: fakeContext().get,
  }
  plugin.apply(ctx, { notifyOnApproval: false, suppressWhileDesktopOpen: false })
  assert.equal(typeof listeners.get('session/event'), 'function')
  assert.equal(typeof listeners.get('approval/request'), 'function')
  let nextCalled = false
  const result = listeners.get('approval/request')(
    { agent: { id: 'session-1', session: SESSION } },
    () => {
      nextCalled = true
      return Promise.resolve('allowed')
    },
  )
  assert.equal(nextCalled, true)
  assert.equal(await result, 'allowed')
})

test('apply sends a real notifier process for a completed turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-notifications-test-'))
  const log = join(dir, 'notifications.log')
  const notifier = join(dir, 'notifier')
  const oldLog = process.env.DSH_NOTIFICATION_TEST_LOG
  process.env.DSH_NOTIFICATION_TEST_LOG = log
  try {
    writeFileSync(
      notifier,
      '#!/usr/bin/env bash\nprintf \'%s\\n\' "$*" >> "$DSH_NOTIFICATION_TEST_LOG"\n',
    )
    chmodSync(notifier, 0o755)
    const listeners = new Map()
    const ctx = {
      on(name, listener) {
        listeners.set(name, listener)
      },
      get: fakeContext().get,
    }
    plugin.apply(ctx, {
      notifier,
      suppressWhileDesktopOpen: false,
    })
    listeners.get('session/event')(
      SESSION,
      {
        type: 'turn/end',
        data: {
          reason: { kind: 'completed' },
          message: 'TOP SECRET MESSAGE',
        },
      },
    )
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const output = readFileSync(log, 'utf8')
        if (output) {
          assert.match(output, /Turn completed/)
          assert.match(output, /My workspace/)
          assert.doesNotMatch(output, /TOP SECRET/)
          assert.doesNotMatch(output, /token=/)
          return
        }
      } catch {
        // The child may not have written the file yet.
      }
      await delay(25)
    }
    assert.fail('the notifier did not run')
  } finally {
    if (oldLog === undefined) delete process.env.DSH_NOTIFICATION_TEST_LOG
    else process.env.DSH_NOTIFICATION_TEST_LOG = oldLog
    rmSync(dir, { recursive: true, force: true })
  }
})
