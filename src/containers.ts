import { execFile, spawn } from 'child_process'
import { realpathSync } from 'fs'
import * as net from 'net'
import * as path from 'path'
import { promisify } from 'util'
import { appEnv, commonUnderTest, env, mockBaseUrlFor, requireDmiApiDir } from './env'
import { commonCheckout, stacks } from './stacks'
import { waitForMysql } from './sql'

/* Lifecycle for the dependency stack (MySQL, Mongo, ActiveMQ) and for dmi-api's schema
 * migrations. Process orchestration may invoke dmi-api's own npm scripts — the black-box rule
 * constrains test code, not how the environment is brought up. */

/* Node >= 20.12 refuses to spawn .cmd/.bat without a shell (CVE-2024-27980). Docker is a real
 * executable and needs no shell; npm on Windows is npm.cmd and does. */
const isWindows = process.platform === 'win32'

interface RunOptions {
  cwd: string
  environment?: NodeJS.ProcessEnv
  timeoutMs?: number
  /* Buffer the child's output instead of inheriting it, and print only the tail if it fails.
   * dmi-api's migrations emit ~176k lines of TypeORM query logging on a cold database; inheriting
   * that floods the run and buries everything else. */
  capture?: boolean
}

async function run (command: string, args: string[], options: RunOptions): Promise<void> {
  const { cwd, environment, timeoutMs, capture } = options
  const useShell = isWindows && command === 'npm'
  await new Promise<void>((resolve, reject) => {
    const child = spawn(useShell ? 'npm.cmd' : command, args, {
      cwd,
      env: environment ?? process.env,
      stdio: capture === true ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      shell: useShell,
      timeout: timeoutMs,
    })

    /* Bounded ring buffer of the last output lines, so capturing a huge log costs no real memory. */
    let tail: string[] = []
    let leftover = ''
    const collect = (chunk: Buffer): void => {
      const lines = (leftover + chunk.toString()).split(/\r?\n/)
      leftover = lines.pop() ?? ''
      tail.push(...lines)
      if (tail.length > 400) tail = tail.slice(-400)
    }
    if (capture === true) {
      child.stdout?.on('data', collect)
      child.stderr?.on('data', collect)
    }

    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve()
        return
      }
      if (capture === true && tail.length > 0) {
        process.stderr.write(`\n--- last output of \`${command} ${args.join(' ')}\` ---\n`)
        process.stderr.write(tail.join('\n') + '\n---\n')
      }
      /* code is null when the process was killed by a signal (e.g. the spawn timeout). */
      const how = code == null ? `signal ${String(signal)} (likely the ${String(timeoutMs)}ms timeout)` : `code ${String(code)}`
      reject(new Error(`${command} ${args.join(' ')} exited with ${how}`))
    })
  })
}

export async function waitForTcp (
  host: string,
  port: number,
  label: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = net.createConnection({ host, port })
        socket.setTimeout(3000)
        socket.once('connect', () => {
          socket.destroy()
          resolve()
        })
        socket.once('timeout', () => {
          socket.destroy()
          reject(new Error('timeout'))
        })
        socket.once('error', (error) => {
          socket.destroy()
          reject(error)
        })
      })
      return
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }
  throw new Error(`${label} at ${host}:${port} not ready within ${timeoutMs}ms: ${String(lastError)}`)
}

/* Full-system services live behind compose profiles, so the default fast suite brings up only
 * MySQL/Mongo/ActiveMQ. Each full-system loop has its own profile (redis + its mock + its real
 * integration), named by the stack registry. `--profile` is a top-level flag and must precede the
 * subcommand. */
function composeProfile (): string {
  return stacks[env.stack].composeProfile
}

/* Every compose command the harness runs, from global setup or from a scenario: the files and
 * profile above and the slot's project, named with -p. The project also reaches compose as
 * COMPOSE_PROJECT_NAME, which applySlot (src/slots.js) writes into the environment, but -p does not
 * depend on which process's environment a call inherits: global setup's, or a scenario's, which
 * runs in a jest worker or, in band, under a copy of it. */
function composeBaseArgs (): string[] {
  const args = ['compose', '-p', env.composeProject, '-f', env.composeFile]
  /* Against a dmi-engine-common checkout, the images built from their own repos' Dockerfiles take
   * it from the override; docker-compose.yml builds the engine image against it itself. Whether
   * there is one is compose's own answer (commonUnderTest), so the two cannot disagree. */
  if (env.fullStack && commonUnderTest().checkout != null) args.push('-f', path.join(env.harnessRoot, commonCheckout.composeFile))
  if (env.fullStack) args.push('--profile', composeProfile())
  return args
}

/* Runs `docker compose <base args> <args>` and returns its output, throwing with the command and the
 * tail of its stderr when it fails. For the commands whose output the harness reads (src/services.ts);
 * composeUp and composeDown stream theirs. */
export async function compose (args: string[], timeoutMs = 120_000): Promise<{ stdout: string, stderr: string }> {
  const fullArgs = [...composeBaseArgs(), ...args]
  try {
    return await promisify(execFile)('docker', fullArgs, {
      cwd: env.harnessRoot,
      /* Plain progress whatever the caller's environment says: src/services.ts reads the containers a
       * command touches from its ` Container <name> <Verb>` lines, which COMPOSE_PROGRESS=json, quiet
       * or tty do not print. The variable, not `--progress`, which Compose before 2.19 does not know
       * (before 2.36 the variable is ignored, and progress to a pipe is plain anyway). No ANSI, since
       * plain progress refuses COMPOSE_ANSI=always. */
      env: { ...process.env, COMPOSE_PROJECT_NAME: env.composeProject, COMPOSE_PROGRESS: 'plain', COMPOSE_ANSI: 'never' },
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
    })
  } catch (error) {
    const stderr = String((error as { stderr?: string }).stderr ?? '').trim().split(/\r?\n/).slice(-10).join('\n')
    throw new Error(`docker ${fullArgs.join(' ')} failed: ${(error as Error).message.split('\n')[0]}${stderr === '' ? '' : `\n${stderr}`}`)
  }
}

/* One container of the project, as `docker compose ps` reports it. */
export interface ComposeContainer {
  id: string
  name: string
  service: string
  project: string
  /* running, paused, exited, restarting, created */
  state: string
  exitCode: number
}

/* Every container of the project (or of one of its services), stopped ones included, as compose
 * lists it. Throws if compose lists one under another project: that would be the harness's compose
 * invocation reaching another slot. */
export async function projectContainers (service?: string): Promise<ComposeContainer[]> {
  const { stdout } = await compose(['ps', '--all', '--format', 'json', ...(service == null ? [] : [service])])
  const trimmed = stdout.trim()
  /* One JSON object per line; compose before 2.21 printed one array. */
  const rows: any[] = trimmed === '' ? [] : trimmed.startsWith('[') ? JSON.parse(trimmed) : trimmed.split(/\r?\n/).map((line) => JSON.parse(line))
  const containers = rows.map((row) => ({
    id: String(row.ID),
    name: String(row.Name),
    service: String(row.Service),
    project: String(row.Project),
    state: String(row.State),
    exitCode: Number(row.ExitCode),
  }))
  const foreign = containers.filter((container) => container.project !== env.composeProject)
  if (foreign.length > 0) {
    throw new Error(`compose listed containers of another project for ${env.composeProject}: ${foreign.map((c) => `${c.name} (${c.project})`).join(', ')}`)
  }
  return containers
}

/* Refuses to start into a compose project that already has containers another checkout created.
 * compose does not refuse that itself: `up` under a project name that is taken ADOPTS the running
 * containers, the migrations then run into the other run's database, and this run's teardown
 * (`down -v`) deletes it — no error on either side. The lock (src/slots.js) keeps two live runs off
 * one slot; this covers the stack a run leaves behind after the lock is gone (HARNESS_KEEP_UP=1, or
 * a run that was killed). Containers this checkout left are ours to reuse, exactly as before. */
export async function assertProjectIsOurs (): Promise<void> {
  const { stdout } = await promisify(execFile)('docker', [
    'ps', '--all',
    '--filter', `label=com.docker.compose.project=${env.composeProject}`,
    '--format', '{{.Label "com.docker.compose.project.working_dir"}}',
  ])
  const canonical = (dir: string): string => {
    try {
      return realpathSync(dir)
    } catch {
      return dir
    }
  }
  const ours = canonical(env.harnessRoot)
  const foreign = [...new Set(stdout.split(/\r?\n/).filter((dir) => dir !== ''))].filter((dir) => canonical(dir) !== ours)
  if (foreign.length > 0) {
    throw new Error(
      `compose project '${env.composeProject}' (slot ${env.slot}) already has containers from ${foreign.join(', ')}, ` +
        `not from this checkout (${env.harnessRoot}). Starting here would adopt them and wipe their database. ` +
        `If that run is over, remove its stack with \`docker compose -p ${env.composeProject} down -v\`; ` +
        'otherwise run this one in another slot (HARNESS_SLOT, or .harness-slot in the checkout).',
    )
  }
}

export async function composeUp (): Promise<void> {
  /* `--build` in full-stack mode: the loop's mock is built from this repo, and its integration (or
   * the engine that hosts it) from sibling checkouts, a build that needs a GHP_TOKEN build-arg to
   * reach GitHub Packages. Layer caching keeps rebuilds cheap after the first. Give the first cold
   * build a generous budget. */
  const args = [...composeBaseArgs(), 'up', '-d']
  if (env.fullStack) args.push('--build')
  await run('docker', args, {
    cwd: env.harnessRoot,
    timeoutMs: env.fullStack ? 900_000 : 300_000,
  })
}

export async function composeDown (removeVolumes: boolean): Promise<void> {
  const args = [...composeBaseArgs(), 'down']
  /* With the volumes, nothing of the stack outlives this, so nothing in it needs a clean stop: killed
   * at once. The mocks and the engines do not exit on SIGTERM, and compose would otherwise wait out
   * its 10 s on each before killing it, 10 to 20 s of every run. */
  if (removeVolumes) args.push('-v', '--timeout', '0')
  await run('docker', args, { cwd: env.harnessRoot, timeoutMs: 120_000 })
}

/* Poll an HTTP endpoint until it answers 2xx. Used for the selected loop's mock, whose /status
 * answers only once its server is listening, so a 2xx means "really ready", not merely "port
 * published". */
export async function waitForHttpOk (url: string, label: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
      if (response.ok) return
      lastError = new Error(`HTTP ${response.status}`)
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new Error(`${label} at ${url} not ready within ${timeoutMs}ms: ${String(lastError)}`)
}

/* Polled rather than slept: generous readiness timeouts, no fixed sleeps. MySQL is the slow one —
 * mysql:8 bounces the server once during first-boot initialisation. In full-stack mode the loop's
 * mock is added, as below. */
export async function waitForDependencies (): Promise<void> {
  const { depsReadyMs } = env.timeouts
  const mongo = new URL(env.mongoUri)
  await waitForMysql(depsReadyMs)
  /* A mongodb:// URI may omit the port, in which case URL.port is '' and Number('') is 0. */
  await waitForTcp(mongo.hostname, Number(mongo.port !== '' ? mongo.port : 27017), 'Mongo', depsReadyMs)
  await waitForTcp(env.activemq.hostname, env.activemq.port, 'ActiveMQ', depsReadyMs)
  if (env.fullStack) {
    /* The mock must be up first: the scenario drives its control plane, and its /status opens only
     * once the mock is listening. Redis and the integration or engine containers have no
     * harness-facing endpoint — their broker/queue clients reconnect on their own and the scenario's
     * completion wait absorbs their start. */
    const { mock } = stacks[env.stack]
    await waitForHttpOk(`${mockBaseUrlFor(env.stack)}/status`, mock.label, depsReadyMs)
  }
}

/* Running dmi-api's migrations explicitly also regression-tests that they produce a working schema
 * from empty — which nothing in dmi-api checks. Output is captured (not inherited): a cold run
 * emits ~176k lines of query logging, shown only if migrations fail. */
export async function runMigrations (): Promise<void> {
  await run('npm', ['run', 'migration:run'], {
    cwd: requireDmiApiDir(),
    environment: appEnv(),
    timeoutMs: env.timeouts.migrationsMs,
    capture: true,
  })
}
