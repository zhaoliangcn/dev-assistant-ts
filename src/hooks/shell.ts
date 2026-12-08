import { spawn, type ChildProcess } from 'node:child_process'

/**
 * Shell 执行（hook 命令运行器）。
 * 用 sh -c 执行，支持超时、stdout/stderr 捕获、取消。
 *
 * POSIX 下以独立进程组启动并按组终止：仅杀 sh 会漏掉孙进程，
 * 而孙进程继承的 stdout/stderr 管道会让 'close' 永不触发（超时形同虚设）。
 */

export interface ShellRunOptions {
  command: string
  cwd: string
  env?: Record<string, string>
  timeoutMs?: number
  signal?: AbortSignal
}

export interface ShellRunResult {
  success: boolean
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
  aborted: boolean
  durationMs: number
}

/** 终止整个进程树（POSIX 用进程组；Windows 用 taskkill /T） */
function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid
  if (pid === undefined) return
  if (process.platform === 'win32') {
    if (signal === 'SIGKILL') {
      try {
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }).on(
          'error',
          () => undefined,
        )
      } catch {
        // ignore
      }
    } else {
      try {
        child.kill(signal)
      } catch {
        // ignore
      }
    }
    return
  }
  try {
    process.kill(-pid, signal)
  } catch {
    // 进程组已不存在时回退到单进程 kill
    try {
      child.kill(signal)
    } catch {
      // ignore
    }
  }
}

export function runShell(opts: ShellRunOptions): Promise<ShellRunResult> {
  const started = Date.now()
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32'
    const child = spawn('sh', ['-c', opts.command], {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      // POSIX：独立进程组，超时/取消时可连同孙进程一起终止
      detached: !isWin,
    })

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false
    const timers: NodeJS.Timeout[] = []

    const addTimer = (fn: () => void, ms: number): void => {
      const t = setTimeout(fn, ms)
      t.unref?.()
      timers.push(t)
    }
    const clearTimers = (): void => {
      for (const t of timers) clearTimeout(t)
      timers.length = 0
    }

    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimers()
      opts.signal?.removeEventListener('abort', onAbort)
      // 释放管道并解除事件循环引用：即便存在不可杀的孙进程也不再无限等待
      child.stdout?.destroy()
      child.stderr?.destroy()
      child.unref?.()
      resolve({
        success: code === 0 && !timedOut && !aborted,
        stdout,
        stderr,
        exitCode: code,
        timedOut,
        aborted,
        durationMs: Date.now() - started,
      })
    }

    const terminate = (): void => {
      killProcessTree(child, 'SIGTERM')
      addTimer(() => killProcessTree(child, 'SIGKILL'), 5_000)
      // 兜底：管道被不可杀进程持有时，有界等待后按超时/取消返回，避免永久挂起
      addTimer(() => finish(null), 7_000)
    }

    const onTimeout = (): void => {
      if (settled) return
      timedOut = true
      terminate()
    }

    const onAbort = (): void => {
      if (settled) return
      aborted = true
      terminate()
    }

    addTimer(onTimeout, Math.max(1, opts.timeoutMs ?? 30_000))
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    if (opts.signal?.aborted) onAbort()

    child.stdout?.on('data', (c: Buffer) => {
      stdout += c.toString('utf8')
      if (stdout.length > 100_000) {
        // 防止 hook 输出无限增长
        stdout = `${stdout.slice(0, 100_000)}\n…(输出截断)`
      }
    })
    child.stderr?.on('data', (c: Buffer) => {
      stderr += c.toString('utf8')
      if (stderr.length > 50_000) {
        stderr = `${stderr.slice(0, 50_000)}\n…(输出截断)`
      }
    })

    child.on('error', (err) => {
      stderr = `${stderr}\n${err.message}`
      finish(null)
    })

    child.on('close', (code) => {
      finish(code)
    })
  })
}
