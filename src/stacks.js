'use strict'

/* The stack registry — the one place that knows what each full-system loop is made of. Every
 * consumer derives from it: jest.config.js (which scenario file to run, the poll-budget class, the
 * report suite name), src/env.ts (validation of HARNESS_STACK, the checkouts the run report
 * records, the mock's host-facing URL), src/containers.ts (compose profile, readiness),
 * src/report/report.ts (suite order) and scripts/nightly.sh (which checkouts to pull, via the CLI
 * at the bottom). Adding a loop is one entry here plus its compose profile, scenario and workflow
 * — never another if/else keyed on the stack name — and `verifyStacks()` below checks that the
 * entry and those three artefacts agree, every time the harness starts.
 *
 * Plain CommonJS on purpose: jest.config.js is loaded before ts-jest exists, so this cannot be
 * TypeScript (hence the require() exemption below — the lint rule assumes an ES-module world).
 * src/env.ts imports it under `allowJs`, and its `StackName` type is `keyof typeof stacks` —
 * derived from this object, not restated.
 *
 * The stack key is the harness's name for a loop — the HARNESS_STACK value, the report suite, the
 * workflow, the compose profile, the mock (`<key>-mock`, CLAUDE.md) and the env prefix — and is
 * distinct from `providerId`, dmi-api's id for the provider. They coincide for most loops, but a
 * provider with several API generations gets one dmi-api id per generation (`antech` is classic
 * Antech, V3; `antech-v6` the next), and the harness keys the classic loop `antech-v3` so that
 * nothing derived from the key — files, env variables, the workflow's `paths:` glob — can be
 * mistaken for the V6 loop's. Keys must not be prefixes of one another for the same reason
 * (`verifyStacks()` refuses that). `providerId` has no reader yet: each scenario still carries
 * its own literal (`providerId: 'idexx'` in the seed options), so the two must be kept in step
 * by hand until the first consumer makes the scenarios read it from here. */

/* eslint-disable @typescript-eslint/no-var-requires */
const fs = require('fs')
const path = require('path')
/* eslint-enable @typescript-eslint/no-var-requires */

const stacks = {
  idexx: {
    providerId: 'idexx',
    scenario: 'scenarios/idexx-full-stack.e2e.ts',
    composeProfile: 'idexx',
    /* The sibling checkouts this loop's containers are built from: for a loop like this one, the
     * real integration's repo; for a loop hosted by a shared engine container, the host repo plus
     * the provider module(s) injected into it. The first is always the repo the image is built
     * from (the run report reads its lockfile for the published dmi-engine-common version). Each
     * variable overrides that checkout's location, with the same default docker-compose.yml uses,
     * and the run report records every one of them.
     * Several loops may list the same checkout (same repo, same variable): the nightly pulls it
     * once, and `verifyStacks()` refuses a variable that names different repos in different loops. */
    checkouts: [{ repo: 'dmi-engine-idexx-integration', dirVariable: 'DMI_IDEXX_INTEGRATION_DIR' }],
    /* The mock's host-facing endpoint: its published port, the URL variable that overrides the
     * whole thing, and the name readiness logs call it. Readiness is `<baseUrl>/status`. One name
     * per mock: label, urlVariable and portVariable all derive from `<stack>-mock` (CLAUDE.md). */
    mock: {
      label: 'idexx-mock',
      urlVariable: 'HARNESS_IDEXX_MOCK_URL',
      portVariable: 'HARNESS_IDEXX_MOCK_PORT',
      defaultPort: 3012,
    },
    /* idexx exposes IDEXX_*_POLLING_INTERVAL_MS, which the harness dials down to ~3s. */
    slowPoll: false,
  },
  'antech-v3': {
    /* Classic Antech. dmi-api's id for the provider is the bare `antech` (it predates V6); the
     * harness key carries the generation, see the header. The integration repo keeps its own
     * name too — it is `dmi-engine-antech-integration` on GitHub. */
    providerId: 'antech',
    scenario: 'scenarios/antech-v3-full-stack.e2e.ts',
    composeProfile: 'antech-v3',
    checkouts: [{ repo: 'dmi-engine-antech-integration', dirVariable: 'DMI_ANTECH_V3_INTEGRATION_DIR' }],
    mock: {
      label: 'antech-v3-mock',
      urlVariable: 'HARNESS_ANTECH_V3_MOCK_URL',
      portVariable: 'HARNESS_ANTECH_V3_MOCK_PORT',
      defaultPort: 3013,
    },
    /* The scenario's waits are sized for the integration's default 30 s poll, which compose dials
     * down to 3 s (HARNESS_ANTECH_V3_POLL_MS): against an integration older than its
     * ANTECH_*_POLLING_INTERVAL_MS a result can sit for a full 30 s tick, so the per-test budget
     * absorbs a missed one rather than reading a healthy-but-slow loop as a hang. */
    slowPoll: true,
  },
  zoetis: {
    providerId: 'zoetis',
    scenario: 'scenarios/zoetis-full-stack.e2e.ts',
    composeProfile: 'zoetis',
    checkouts: [{ repo: 'dmi-engine-zoetis-integration', dirVariable: 'DMI_ZOETIS_INTEGRATION_DIR' }],
    mock: {
      label: 'zoetis-mock',
      urlVariable: 'HARNESS_ZOETIS_MOCK_URL',
      portVariable: 'HARNESS_ZOETIS_MOCK_PORT',
      defaultPort: 3014,
    },
    /* Waits sized for a 30 s poll, as antech-v3's (HARNESS_ZOETIS_POLL_MS). */
    slowPoll: true,
  },
  'antech-v6': {
    /* Antech's newer API generation — a different provider in dmi-api (`antech-v6`, next to the
     * classic `antech`), and a different KIND of loop: the integration is an npm module hosted by
     * the `dmi-engine` container, so the loop is built from three checkouts — the host engine and
     * the two provider modules it imports (the Wisdom Panel one is loaded too, as in production,
     * so its version is recorded as well). The engine runs as prod does, split into
     * an `api` process (MQTT handlers) and a `worker` process (Bull polling), from one image. */
    providerId: 'antech-v6',
    scenario: 'scenarios/antech-v6-full-stack.e2e.ts',
    composeProfile: 'antech-v6',
    checkouts: [
      { repo: 'dmi-engine', dirVariable: 'DMI_ENGINE_DIR' },
      { repo: 'dmi-engine-antech-v6-integration', dirVariable: 'DMI_ANTECH_V6_INTEGRATION_DIR' },
      { repo: 'dmi-engine-wisdom-panel-integration', dirVariable: 'DMI_WISDOM_PANEL_INTEGRATION_DIR' },
    ],
    mock: {
      label: 'antech-v6-mock',
      urlVariable: 'HARNESS_ANTECH_V6_MOCK_URL',
      portVariable: 'HARNESS_ANTECH_V6_MOCK_PORT',
      defaultPort: 3015,
    },
    /* ANTECH_V6_POLLING_INTERVAL_MS is env-configurable; the compose profile dials it to ~3s. */
    slowPoll: false,
  },
  'wisdom-panel': {
    /* Wisdom Panel (Mars pet DNA; dmi-api provider id `wisdom-panel`) — the second loop hosted by
     * the `dmi-engine` container, and the same KIND of loop as antech-v6: the integration is an
     * npm module the engine imports, so the loop is built from the SAME three checkouts (the host
     * engine and both provider modules) and runs the same two engine services under its own
     * compose profile, against its own mock. Listing the shared checkouts again is deliberate:
     * the run report records what this loop was built from, and `verifyStacks()` requires a
     * shared variable to name the same repo everywhere. */
    providerId: 'wisdom-panel',
    scenario: 'scenarios/wisdom-panel-full-stack.e2e.ts',
    composeProfile: 'wisdom-panel',
    checkouts: [
      { repo: 'dmi-engine', dirVariable: 'DMI_ENGINE_DIR' },
      { repo: 'dmi-engine-antech-v6-integration', dirVariable: 'DMI_ANTECH_V6_INTEGRATION_DIR' },
      { repo: 'dmi-engine-wisdom-panel-integration', dirVariable: 'DMI_WISDOM_PANEL_INTEGRATION_DIR' },
    ],
    mock: {
      label: 'wisdom-panel-mock',
      urlVariable: 'HARNESS_WISDOM_PANEL_MOCK_URL',
      portVariable: 'HARNESS_WISDOM_PANEL_MOCK_PORT',
      defaultPort: 3016,
    },
    /* WISDOM_PANEL_POLLING_INTERVAL_MS is env-configurable (the engine's default is 10 minutes);
     * the compose profile dials it to ~3s. */
    slowPoll: false,
  },
}

/* The loop HARNESS_FULL_STACK=1 runs when HARNESS_STACK is unset. */
const defaultStack = 'idexx'

/* dmi-engine-common, the library every loop's integration code is built on. It is no loop's
 * checkout: each image installs it from GitHub Packages at the version its lockfile pins. It is
 * built from a checkout only on request, when `dirVariable` names one (README, "Running a common
 * candidate"), and so it is in no entry's `checkouts` — the nightly would pull it, every workflow
 * would have to set it, and every slot tree would carry it. Every loop honours the variable:
 * docker-compose.yml builds the engine image against it itself, and `composeFile` is the override
 * the harness adds for the images built from their own repos' Dockerfiles. `service`, `context` and
 * `setArg` name where compose's own resolution of the variable can be read back (see
 * composeCommonCheckout below). */
const commonCheckout = {
  repo: 'dmi-engine-common',
  dirVariable: 'DMI_ENGINE_COMMON_DIR',
  composeFile: 'docker-compose.common-checkout.yml',
  service: 'dmi-engine-api',
  context: 'engine-common',
  setArg: 'COMMON_CHECKOUT',
}

/* DMI_ENGINE_COMMON_DIR as compose resolves it, read back from compose rather than re-derived: the
 * engine service rendered by `docker compose config` (a named service renders whatever profiles are
 * active), its `engine-common` build context and its COMMON_CHECKOUT build arg, which compose sets
 * to 1 exactly when the variable is set and not empty. Compose takes the variable from the
 * environment, else from the project's .env in any form it accepts there (`export`, `KEY: value`,
 * quotes, the last of several definitions), so no second reading of .env can disagree with what it
 * builds. Every loop honours it, the standalone images included: the harness adds their override
 * exactly when this says the variable is set, and the override interpolates the same variable with
 * the same rule for an empty value. Returns the context's absolute path when set, else undefined.
 * @param {string} harnessRoot @param {NodeJS.ProcessEnv} [environment]
 * @returns {string | undefined} */
function composeCommonCheckout (harnessRoot, environment = process.env) {
  const { service, context, setArg, dirVariable } = commonCheckout
  const build = composeConfig(harnessRoot, ['config', '--format', 'json', service], environment, `how it resolves ${dirVariable}`)
    .services?.[service]?.build
  if (typeof build?.additional_contexts?.[context] !== 'string') {
    throw new Error(`docker compose config renders no '${context}' build context on ${service}: the compose file predates ${dirVariable}`)
  }
  return build.args?.[setArg] === '1' ? build.additional_contexts[context] : undefined
}

/* The services a loop would build without the checkout `dir`, as compose renders the loop with the
 * override the harness adds for it (`-f <composeFile> --profile <profile>`). Every image built from
 * outside dmi-e2e must have `dir` as its build context or as an additional one; dmi-e2e's own (the
 * broker, the mocks) are not meant to, and an override's `<service>-published` base is covered by the
 * image built FROM it (`service:<name>`). A loop with no block in the override is named here, so a
 * run can be refused before its report records a checkout that loop's image never got.
 * @param {string} harnessRoot @param {string} profile @param {string} dir
 * @param {NodeJS.ProcessEnv} [environment]
 * @returns {string[]} */
function composeBuildsWithoutCommon (harnessRoot, profile, dir, environment = process.env) {
  const args = ['-f', path.join(harnessRoot, commonCheckout.composeFile), '--profile', profile, 'config', '--format', 'json']
  const services = Object.entries(composeConfig(harnessRoot, args, environment, `which images the ${profile} loop builds`).services ?? {})
  const contexts = (build) => [build.context, ...Object.values(build.additional_contexts ?? {})].filter((value) => typeof value === 'string')
  const bases = new Set(services.flatMap(([, { build }]) => build == null ? [] : contexts(build))
    .filter((value) => value.startsWith('service:'))
    .map((value) => value.slice('service:'.length)))
  const inHarness = (context) => {
    const relative = path.relative(harnessRoot, path.resolve(context))
    return !relative.startsWith('..') && !path.isAbsolute(relative)
  }
  const target = path.resolve(dir)
  return services
    .filter(([name, { build }]) => build != null && !bases.has(name) && !inHarness(build.context) &&
      !contexts(build).some((value) => !value.startsWith('service:') && path.resolve(value) === target))
    .map(([name]) => name)
}

/* `docker compose -f docker-compose.yml <args>` with `environment` (so compose reads the project's
 * .env as it would for a run), parsed as the JSON `config --format json` prints. `question` says, in
 * the error, what the harness was asking. */
function composeConfig (harnessRoot, args, environment, question) {
  /* eslint-disable-next-line @typescript-eslint/no-var-requires */
  const { execFileSync } = require('child_process')
  const full = ['compose', '-f', path.join(harnessRoot, 'docker-compose.yml'), ...args]
  let rendered
  try {
    rendered = execFileSync('docker', full, { cwd: harnessRoot, env: environment, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    /* stderr is '' (not null) when compose failed without a word, and null when docker never ran. */
    throw new Error(`could not ask compose ${question} (docker compose ${args.join(' ')}): ${String(error.stderr ?? '').trim() || error.message}`)
  }
  return JSON.parse(rendered)
}

/* Validates a raw HARNESS_STACK value against the registry. Both parsers — jest.config.js and
 * src/env.ts — go through here, so an unknown value is refused by both; one can no longer
 * silently coerce a typo to the default loop while the other throws.
 * @param {string | undefined} raw
 * @returns {keyof typeof stacks} */
function resolveStack (raw) {
  const value = raw == null || raw === '' ? defaultStack : String(raw).toLowerCase()
  if (!Object.prototype.hasOwnProperty.call(stacks, value)) {
    throw new Error(`HARNESS_STACK must be one of ${Object.keys(stacks).join(', ')}; got '${raw}'`)
  }
  return /** @type {keyof typeof stacks} */ (value)
}

/* Short name of the jest suite an invocation runs: 'fast', or the stack under
 * HARNESS_FULL_STACK=1. Names the run's report directory (reports/<suite>/).
 * @param {boolean} fullStack
 * @param {keyof typeof stacks} stack */
function suiteName (fullStack, stack) {
  return fullStack ? stack : 'fast'
}

/* Checks that every entry agrees with the artefacts it points at, and throws naming the loop and
 * the field otherwise. A registry key can be validated when HARNESS_STACK is read, but a wrong
 * field inside an entry fails late and misleadingly without this: a scenario path that does not
 * exist is jest's generic "No tests found"; a compose profile nobody declares boots MySQL, Mongo
 * and ActiveMQ alone and surfaces as a readiness timeout naming the mock; a scenario renamed out
 * of its workflow's `paths:` glob keeps every check green while the workflow silently stops
 * triggering, and a loop with no workflow at all is simply never run by CI. jest.config.js runs
 * this at load, so every run — local or CI — trips on a bad entry before anything is built.
 * `node src/stacks.js check` runs it by hand. */
function verifyStacks () {
  const root = path.resolve(__dirname, '..')
  const problems = []
  const fail = (key, field, problem) => problems.push(`${key}.${field}: ${problem}`)

  /* Every profile any service declares, so a profile that would start nothing is caught. */
  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8')
  const declaredProfiles = new Set()
  for (const list of compose.matchAll(/profiles:\s*\[([^\]]*)\]/g)) {
    for (const name of list[1].matchAll(/'([^']+)'/g)) declaredProfiles.add(name[1])
  }

  for (const [key, entry] of Object.entries(stacks)) {
    /* Keys are used as env-var suffixes only through `dirVariable`, never derived, so hyphens are
     * fine; anything beyond lowercase words is not (they name compose profiles, suites, files). */
    if (!/^[a-z0-9][a-z0-9-]*$/.test(key)) fail(key, 'key', 'must be lowercase letters, digits and hyphens')
    if (typeof entry.providerId !== 'string' || entry.providerId === '') fail(key, 'providerId', 'missing')
    if (!fs.existsSync(path.join(root, entry.scenario))) fail(key, 'scenario', `no such file: ${entry.scenario}`)
    if (!declaredProfiles.has(entry.composeProfile)) {
      fail(key, 'composeProfile', `'${entry.composeProfile}' is declared by no service in docker-compose.yml (declared: ${[...declaredProfiles].sort().join(', ')})`)
    }
    if (!Array.isArray(entry.checkouts) || entry.checkouts.length === 0) {
      fail(key, 'checkouts', 'must list at least one sibling checkout')
    } else {
      const variables = new Set()
      entry.checkouts.forEach((checkout, i) => {
        const variable = checkout?.dirVariable ?? ''
        if (typeof checkout?.repo !== 'string' || checkout.repo === '') fail(key, `checkouts[${i}].repo`, 'missing')
        if (!/^[A-Z][A-Z0-9_]*$/.test(variable)) {
          fail(key, `checkouts[${i}].dirVariable`, 'must be an environment variable name')
        } else if (!compose.includes(`\${${variable}`)) {
          /* A checkout the run report records must be an input to some image build, or its
           * "under test" row is decorative — a version nothing ran. */
          fail(key, `checkouts[${i}].dirVariable`, `${variable} is referenced by no build context in docker-compose.yml — the run report would record a checkout nothing is built from`)
        }
        if (variables.has(variable)) fail(key, 'checkouts', `${variable} is listed twice`)
        variables.add(variable)
      })
    }
    for (const field of ['label', 'urlVariable', 'portVariable']) {
      if (typeof entry.mock?.[field] !== 'string' || entry.mock[field] === '') fail(key, `mock.${field}`, 'missing')
    }
    if (!Number.isInteger(entry.mock?.defaultPort)) fail(key, 'mock.defaultPort', 'must be an integer')
    if (typeof entry.slowPoll !== 'boolean') fail(key, 'slowPoll', 'must be a boolean')

    /* Every loop runs in CI from its own workflow, `.github/workflows/e2e-<key>.yml` (its own
     * because `paths:` filters are per workflow), and must keep its scenario inside that
     * workflow's `paths:` glob — the glob is `scenarios/<key>*.e2e.ts` by convention, so the
     * scenario must start with the key. A loop without a workflow is refused: the harness would
     * run it locally, and CI would never run it, with nothing to say so. */
    const workflow = path.join(root, '.github', 'workflows', `e2e-${key}.yml`)
    if (!fs.existsSync(workflow)) {
      fail(key, 'workflow', `no .github/workflows/e2e-${key}.yml — every loop needs its own workflow, or CI never runs it`)
    } else {
      const text = fs.readFileSync(workflow, 'utf8')
      const glob = `scenarios/${key}*.e2e.ts`
      if (!text.includes(`'${glob}'`)) fail(key, 'workflow', `e2e-${key}.yml does not filter on '${glob}'`)
      if (!(entry.scenario.startsWith(`scenarios/${key}`) && entry.scenario.endsWith('.e2e.ts'))) {
        fail(key, 'scenario', `${entry.scenario} is outside the workflow glob '${glob}'`)
      }
      /* CI must point every checkout variable at the checkout it made. Compose's `../<repo>`
       * defaults happen to coincide with the runner's workspace layout, so a variable the workflow
       * forgot would keep CI green while testing whatever the default resolves to. */
      for (const { dirVariable } of Array.isArray(entry.checkouts) ? entry.checkouts : []) {
        if (typeof dirVariable === 'string' && !text.includes(`${dirVariable}:`)) fail(key, 'workflow', `e2e-${key}.yml does not set ${dirVariable}`)
      }
    }
  }

  /* Across loops. A checkout shared by several loops is ONE checkout: a variable must always name
   * the same repo, or two loops would pull and record different things under one location. And
   * since every workflow's `paths:` glob is `scenarios/<key>*.e2e.ts`, a key that is a prefix of
   * another key's would fire its workflow on the other loop's scenario edits too — the reason the
   * classic Antech loop is `antech-v3` and not `antech` beside `antech-v6`. */
  const repoOf = new Map()
  const mockNameOwner = new Map()
  const keys = Object.keys(stacks)
  for (const key of keys) {
    for (const { repo, dirVariable } of Array.isArray(stacks[key].checkouts) ? stacks[key].checkouts : []) {
      const other = repoOf.get(dirVariable)
      if (other != null && other.repo !== repo) fail(key, 'checkouts', `${dirVariable} names ${repo} here but ${other.repo} in ${other.key}`)
      repoOf.set(dirVariable, { key, repo })
    }
    /* One name per mock (CLAUDE.md) also means one mock per name: two loops sharing a label or a
     * variable would read each other's endpoint. */
    for (const field of ['label', 'urlVariable', 'portVariable']) {
      const value = stacks[key].mock?.[field]
      if (typeof value !== 'string') continue
      const owner = mockNameOwner.get(`${field}=${value}`)
      if (owner != null && owner !== key) fail(key, `mock.${field}`, `'${value}' is also ${owner}'s`)
      mockNameOwner.set(`${field}=${value}`, key)
    }
    for (const otherKey of keys) {
      if (otherKey !== key && otherKey.startsWith(key)) {
        fail(key, 'key', `is a prefix of '${otherKey}' — the workflow glob 'scenarios/${key}*.e2e.ts' would match ${otherKey}'s scenario too`)
      }
    }
  }

  /* The common checkout must be an input to the engine build and to the override, or setting its
   * variable would record a checkout in the run report that some image was not built from. */
  const override = path.join(root, commonCheckout.composeFile)
  if (!compose.includes(`\${${commonCheckout.dirVariable}`)) problems.push(`commonCheckout: ${commonCheckout.dirVariable} is referenced by no build context in docker-compose.yml`)
  if (!compose.includes(`${commonCheckout.setArg}: \${${commonCheckout.dirVariable}:+1}`)) {
    problems.push(`commonCheckout: docker-compose.yml passes no ${commonCheckout.setArg}: \${${commonCheckout.dirVariable}:+1} build arg, which the harness reads back`)
  }
  if (!fs.existsSync(override)) {
    problems.push(`commonCheckout: no ${commonCheckout.composeFile}`)
  } else if (!fs.readFileSync(override, 'utf8').includes(`\${${commonCheckout.dirVariable}`)) {
    problems.push(`commonCheckout: ${commonCheckout.composeFile} does not build from ${commonCheckout.dirVariable}`)
  }

  /* The validator itself: a registry whose gate stopped throwing would pass everything above. */
  let refused = false
  try { resolveStack('no-such-stack') } catch { refused = true }
  if (!refused) problems.push("resolveStack: accepted 'no-such-stack' — the HARNESS_STACK gate is open")

  if (problems.length > 0) {
    throw new Error(`stack registry (src/stacks.js) is inconsistent:\n  - ${problems.join('\n  - ')}`)
  }
}

module.exports = { stacks, defaultStack, commonCheckout, composeCommonCheckout, composeBuildsWithoutCommon, resolveStack, suiteName, verifyStacks }

/* CLI for shell callers (scripts/nightly.sh, scripts/slot-tree.sh), so no script re-derives what
 * the registry knows:
 *   node src/stacks.js list                → one key per line
 *   node src/stacks.js checkouts <key>     → one "<repo> <dirVariable>" line per checkout the loop
 *                                            is built from — exit 1 naming the key if unknown
 *   node src/stacks.js common              → "<repo> <dirVariable> <composeFile>" of the opt-in
 *                                            dmi-engine-common checkout
 *   node src/stacks.js common-dir [<dir>]  → the checkout compose would build the engine against
 *                                            from the dmi-e2e checkout <dir> (default: this one),
 *                                            or nothing when DMI_ENGINE_COMMON_DIR is unset there
 *   node src/stacks.js check               → verifyStacks(), exit 1 with the problems if any */
if (require.main === module) {
  const [command, key] = process.argv.slice(2)
  try {
    if (command === 'list') {
      console.log(Object.keys(stacks).join('\n'))
    } else if (command === 'checkouts') {
      const { checkouts } = stacks[resolveStack(key)]
      console.log(checkouts.map(({ repo, dirVariable }) => `${repo} ${dirVariable}`).join('\n'))
    } else if (command === 'common') {
      console.log(`${commonCheckout.repo} ${commonCheckout.dirVariable} ${commonCheckout.composeFile}`)
    } else if (command === 'common-dir') {
      const dir = composeCommonCheckout(path.resolve(key ?? path.join(__dirname, '..')))
      if (dir != null) console.log(dir)
    } else if (command === 'check') {
      verifyStacks()
      console.log(`stack registry ok: ${Object.keys(stacks).join(', ')}`)
    } else {
      throw new Error('usage: node src/stacks.js list | checkouts <key> | common | common-dir [<dir>] | check')
    }
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
