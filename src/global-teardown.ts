import { ChildProcess } from 'child_process'
import * as path from 'path'
import { composeDown } from './containers'
import { stopDmiApi, stopEveryDmiApi } from './dmi-api'
import { env } from './env'
import { buildIndex, publish } from './report/report'
import { releaseSlot } from './slots'
import { closePool } from './sql'

/* Mirrors the declaration in global-setup.ts. Identical `var` declarations in the global scope
 * merge, so neither file has to import the other just to see the handle. */
declare global {
  // eslint-disable-next-line no-var
  var __HARNESS_APP__: ChildProcess | undefined
}

export default async function globalTeardown (): Promise<void> {
  try {
    await teardown()
  } finally {
    /* Released even when teardown fails, and after the stack is down, so the next run in this slot
     * never starts into containers still being removed. A kept-up stack outlives the lock; the
     * adoption check in globalSetup covers that case. */
    releaseSlot(env.slot)
  }
}

async function teardown (): Promise<void> {
  const log = (message: string): void => console.log(`[harness] ${message}`)

  await closePool()

  const app = globalThis.__HARNESS_APP__
  if (app != null) {
    log('stopping dmi-api')
    await stopDmiApi(app)
    globalThis.__HARNESS_APP__ = undefined
  }
  /* And any dmi-api a scenario started again after stopping that one, which this process holds no
   * handle to: a run must not leave one holding the slot's port, whether its test passed or not. A
   * failure here does not cut teardown short: the report and the stack's removal still happen, and
   * it is thrown once they have. */
  let stopFailure: unknown
  if (env.manageApp) {
    try {
      const stopped = await stopEveryDmiApi()
      if (stopped.length > 0) log(`stopped dmi-api (pid ${stopped.join(', ')}), started again by a scenario`)
    } catch (error) {
      stopFailure = error
      console.error(`[harness] stopping dmi-api failed: ${(error as Error).message}`)
    }
  }

  /* The reporters have already written reports/<suite>/ (jest runs onRunComplete before
   * globalTeardown). Index it, and publish it when asked. A report problem must not turn a
   * finished run into a failed one — or mask a real red — so it is logged, never thrown. */
  try {
    const index = buildIndex(env.report.dir)
    log(`run report: ${path.join(env.report.dir, env.suite, 'index.html')} (index: ${index})`)
    if (env.report.publish) {
      const { publishDir, published } = publish([env.suite])
      log(`HARNESS_PUBLISH_REPORT=1 — published ${published.join(', ') || 'nothing'} to ${publishDir}`)
    }
  } catch (error) {
    console.error(`[harness] report step failed: ${(error as Error).message}`)
  }

  if (env.keepUp) {
    log('HARNESS_KEEP_UP=1 — leaving containers running')
  } else if (env.manageContainers) {
    log('removing dependency containers and volumes')
    await composeDown(true)
  }

  if (stopFailure != null) throw stopFailure
}
