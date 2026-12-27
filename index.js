/**
 * Desktop notifications for DeepSeek Harness.
 *
 * The Host runs this plugin in the background DSH Host.  It listens to the
 * durable turn boundary and approval waterfall and sends a D-Bus desktop
 * notification through `notify-send`.  Notifications carry only an event label
 * and the session/workspace name: no prompt, response, tool argument, error
 * text or token.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'

export const name = 'dsh-desktop-notifications'

const APP_NAME = 'DeepSeek Harness'
const DEFAULT_NOTIFIER = 'notify-send'

export const DEFAULTS = Object.freeze({
  notifyOnTurnComplete: true,
  notifyOnFailure: true,
  notifyOnApproval: true,
  nameSource: 'workspace',
  includeSubagentSessions: false,
  suppressWhileDesktopOpen: true,
  notifier: DEFAULT_NOTIFIER,
  urgency: 'normal',
})

export const Config = z.object({
  notifyOnTurnComplete: z.boolean().default(DEFAULTS.notifyOnTurnComplete),
  notifyOnFailure: z.boolean().default(DEFAULTS.notifyOnFailure),
  notifyOnApproval: z.boolean().default(DEFAULTS.notifyOnApproval),
  nameSource: z.union([z.const('session'), z.const('workspace')]).default(DEFAULTS.nameSource),
  includeSubagentSessions: z.boolean().default(DEFAULTS.includeSubagentSessions),
  suppressWhileDesktopOpen: z.boolean().default(DEFAULTS.suppressWhileDesktopOpen),
  notifier: z.string().default(DEFAULTS.notifier),
  urgency: z.union([z.const('low'), z.const('normal'), z.const('critical')]).default(
    DEFAULTS.urgency,
  ),
})

export function resolveConfig(config = {}) {
  const result = { ...DEFAULTS }
  if (!config || typeof config !== 'object') return result
  for (const key of ['notifyOnTurnComplete', 'notifyOnFailure', 'notifyOnApproval']) {
    if (typeof config[key] === 'boolean') result[key] = config[key]
  }
  if (config.nameSource === 'session' || config.nameSource === 'workspace') {
    result.nameSource = config.nameSource
  }
  if (typeof config.includeSubagentSessions === 'boolean') {
    result.includeSubagentSessions = config.includeSubagentSessions
  }
  if (typeof config.suppressWhileDesktopOpen === 'boolean') {
    result.suppressWhileDesktopOpen = config.suppressWhileDesktopOpen
  }
  if (typeof config.notifier === 'string' && config.notifier.trim()) {
    result.notifier = config.notifier.trim()
  }
  if (config.urgency === 'low' || config.urgency === 'normal' || config.urgency === 'critical') {
    result.urgency = config.urgency
  }
  return result
}

const URL_RE = /https?:\/\/[^\s<>"']+/gi
const QUERY_SECRET_RE = /\b(token|access_token|auth_token|api[_-]?key|key|secret|password)\s*[=:]\s*([^\s,;]+)/gi
const PREFIXED_SECRET_RE = /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g

/**
 * Make one notification-safe string: redact links and secret-looking values,
 * collapse whitespace and bound the result.
 */
export function sanitizeText(value, limit = 120) {
  let text = String(value ?? '')
  text = text.replace(URL_RE, '[link]')
  text = text.replace(QUERY_SECRET_RE, '$1=[redacted]')
  text = text.replace(PREFIXED_SECRET_RE, '[redacted]')
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ')
  text = text.replace(/\s+/g, ' ').trim()
  if (text.length > limit) {
    text = `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`
  }
  return text
}

function safeService(ctx, key) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(key) : undefined
  } catch {
    return undefined
  }
}

function basename(path) {
  const parts = String(path || '').split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || ''
}

function findWorkspace(ctx, session) {
  const registry = safeService(ctx, 'workspaceRegistry')
  if (!registry || typeof registry.list !== 'function') return undefined
  try {
    const list = registry.list() || []
    const id = session?.id
    const cwd = session?.header?.cwd
    return list.find(
      (workspace) =>
        (id && Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(id)) ||
        (cwd && workspace?.path === cwd),
    )
  } catch {
    return undefined
  }
}

/** Resolve the allowed session/workspace display name. */
export function sessionDisplayName(session, ctx, config = {}) {
  const settings = resolveConfig(config)
  const titleService = safeService(ctx, 'sessionTitle')
  let sessionTitle = ''
  if (titleService && typeof titleService.get === 'function') {
    try {
      sessionTitle = titleService.get(session)?.title || ''
    } catch {
      sessionTitle = ''
    }
  }
  const workspaceTitle = findWorkspace(ctx, session)?.title || ''
  const cwdName = basename(session?.header?.cwd)
  const preferred =
    settings.nameSource === 'workspace'
      ? workspaceTitle || cwdName
      : sessionTitle || workspaceTitle || cwdName
  return sanitizeText(preferred, 120)
}

export function describeTurnEnd(event, config = {}) {
  const settings = resolveConfig(config)
  if (!event || event.type !== 'turn/end') return null
  const kind = event.data?.reason?.kind
  if (kind === 'completed' && settings.notifyOnTurnComplete) {
    return { title: 'Turn completed', icon: 'dialog-information', kind: 'completed' }
  }
  if (kind === 'error' && settings.notifyOnFailure) {
    return { title: 'Turn failed', icon: 'dialog-error', kind: 'failure' }
  }
  return null
}

export function describeApproval(config = {}) {
  const settings = resolveConfig(config)
  if (!settings.notifyOnApproval) return null
  return { title: 'Approval needed', icon: 'dialog-warning', kind: 'approval' }
}

export function shouldNotifyForSession(session, config = {}) {
  const settings = resolveConfig(config)
  if (!session) return false
  if (!settings.includeSubagentSessions && session.header?.origin === 'subagent') {
    return false
  }
  return true
}

export function runtimeDir(env = process.env) {
  if (env.DSH_DESKTOP_RUNTIME_DIR) return env.DSH_DESKTOP_RUNTIME_DIR
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, 'dsh-desktop')
  const state = env.XDG_STATE_HOME || join(env.HOME || homedir(), '.local', 'state')
  return join(state, 'dsh-desktop')
}

export function parseShellPid(contents) {
  const pid = Number.parseInt(String(contents ?? '').trim(), 10)
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

export function isDshShellCmdline(cmdline) {
  const value = String(cmdline ?? '')
  return value.includes('dsh_desktop') || value.includes('dsh-desktop')
}

function liveDesktopProcess(markerName, options = {}) {
  const env = options.env ?? process.env
  const presencePath =
    options.presencePath ?? join(runtimeDir(env), markerName)
  const readFile =
    options.readFile ?? ((path) => readFileSync(path, 'utf8'))
  let contents
  try {
    contents = readFile(presencePath)
  } catch {
    return false
  }
  const pid = parseShellPid(contents)
  if (pid === null) return false
  const isAlive =
    options.isAlive ??
    ((candidate) => {
      try {
        process.kill(candidate, 0)
        return true
      } catch (error) {
        return error?.code === 'EPERM'
      }
    })
  if (!isAlive(pid)) return false
  const readCmdline =
    options.readCmdline ??
    ((candidate) => {
      try {
        return readFile(`/proc/${candidate}/cmdline`)
      } catch {
        return ''
      }
    })
  return isDshShellCmdline(readCmdline(pid))
}

/**
 * Whether the desktop shell's window is currently mapped.
 *
 * The desktop app writes its PID while its window is visible and removes it
 * when the window hides to the tray or closes.  A stale marker whose PID is
 * dead, or whose /proc entry is not the desktop shell, is ignored.
 */
export function desktopShellOpen(options = {}) {
  return liveDesktopProcess('shell.pid', options)
}

/**
 * Whether the desktop app process is running, even with its window hidden.
 *
 * The app writes ``app.pid`` for its whole lifetime.  The plugin uses this
 * only to decide whether there is a tray icon that should show attention.
 */
export function desktopAppRunning(options = {}) {
  return liveDesktopProcess('app.pid', options)
}

export function attentionPath(env = process.env) {
  return join(runtimeDir(env), 'attention')
}

/**
 * Ask a running desktop shell to show its attention tray icon.
 *
 * The marker is a content-free flag; the app clears it when its window becomes
 * visible.  It is only written while the desktop app process is alive, so no
 * stale flag is left for a future start after the app was closed.
 */
export function markTrayAttention(options = {}) {
  const env = options.env ?? process.env
  if (!desktopAppRunning({ ...options, env })) return false
  try {
    mkdirSync(runtimeDir(env), { recursive: true, mode: 0o700 })
    writeFileSync(attentionPath(env), `${Date.now()}\n`, { mode: 0o600 })
    return true
  } catch {
    return false
  }
}

export function notificationArgs(notification, config = {}) {
  const settings = resolveConfig(config)
  const title = sanitizeText(notification?.title, 120) || APP_NAME
  const body = sanitizeText(notification?.body, 300)
  const icon = sanitizeText(notification?.icon, 60) || 'dialog-information'
  const urgency =
    notification?.urgency === 'low' ||
    notification?.urgency === 'normal' ||
    notification?.urgency === 'critical'
      ? notification.urgency
      : settings.urgency
  const args = [
    `--app-name=${APP_NAME}`,
    `--icon=${icon}`,
    `--urgency=${urgency}`,
  ]
  args.push(title)
  if (body) args.push(body)
  return args
}

export function runNotifier(notification, config = {}, spawnImpl = spawn) {
  const settings = resolveConfig(config)
  const command = settings.notifier
  if (!command) return false
  try {
    const child = spawnImpl(command, notificationArgs(notification, settings), {
      stdio: 'ignore',
    })
    if (child && typeof child.on === 'function') child.on('error', () => {})
    if (child && typeof child.unref === 'function') child.unref()
    return true
  } catch {
    return false
  }
}

export function notifyForSessionEvent(
  ctx,
  session,
  event,
  config = {},
  spawnImpl = spawn,
) {
  const settings = resolveConfig(config)
  const description = describeTurnEnd(event, settings)
  if (!description) return false
  if (!shouldNotifyForSession(session, settings)) return false
  if (settings.suppressWhileDesktopOpen && desktopShellOpen()) return false
  const body = sessionDisplayName(session, ctx, settings) || APP_NAME
  const sent = runNotifier(
    {
      title: description.title,
      body,
      icon: description.icon,
      urgency: settings.urgency,
    },
    settings,
    spawnImpl,
  )
  if (sent) markTrayAttention()
  return sent
}

export function notifyForApprovalRequest(
  ctx,
  request,
  config = {},
  spawnImpl = spawn,
) {
  const settings = resolveConfig(config)
  const description = describeApproval(settings)
  if (!description) return false
  if (request?.signal?.aborted) return false
  let session = request?.agent?.session
  if (!session && request?.agent?.id) {
    const sessions = safeService(ctx, 'sessions')
    if (sessions && typeof sessions.get === 'function') {
      try {
        session = sessions.get(request.agent.id)
      } catch {
        session = undefined
      }
    }
  }
  if (session && !shouldNotifyForSession(session, settings)) return false
  if (settings.suppressWhileDesktopOpen && desktopShellOpen()) return false
  const body = sessionDisplayName(session, ctx, settings) || APP_NAME
  const sent = runNotifier(
    {
      title: description.title,
      body,
      icon: description.icon,
      urgency: settings.urgency,
    },
    settings,
    spawnImpl,
  )
  if (sent) markTrayAttention()
  return sent
}

export function apply(ctx, config = {}) {
  const settings = resolveConfig(config)
  ctx.on('session/event', (session, event) => {
    try {
      notifyForSessionEvent(ctx, session, event, settings)
    } catch {
      // Notification failures must never disturb the session log.
    }
  })
  ctx.on('approval/request', (request, next) => {
    try {
      notifyForApprovalRequest(ctx, request, settings)
    } catch {
      // A notification failure must not block or veto the approval itself.
    }
    return next()
  })
}
