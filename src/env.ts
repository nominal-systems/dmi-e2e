import { existsSync, lstatSync, readFileSync, realpathSync } from 'fs'
import * as path from 'path'
import { applySlot } from './slots'
import { commonCheckout, composeBuildsWithoutCommon, composeCommonCheckout, resolveStack, stacks, suiteName } from './stacks'

/* Harness configuration, resolved once from process.env against defaults that match
 * docker-compose.yml. This repo has no dependency on dmi-api's source: it locates a dmi-api
 * checkout on disk purely to bootstrap it (build, migrate, run), never to import from it. */

function str (name: string, fallback: string): string {
  const value = process.env[name]
  return value == null || value === '' ? fallback : value
}

function int (name: string, fallback: number): number {
  const value = process.env[name]
  if (value == null || value === '') return fallback
  const parsed = Number(value)
  if (Number.isNaN(parsed)) throw new Error(`${name} must be a number, got '${value}'`)
  return parsed
}

function flag (name: string, fallback: boolean): boolean {
  const value = process.env[name]
  if (value == null || value === '') return fallback
  return value === '1' || value.toLowerCase() === 'true'
}

/* A key of the stack registry (src/stacks.js) — derived from the registry, never restated. */
export type StackName = keyof typeof stacks

export interface MysqlEnv {
  host: string
  port: number
  user: string
  password: string
  database: string
}

export interface HarnessEnv {
  /* Root of this repo (dmi-e2e). */
  harnessRoot: string
  /* Root of a dmi-api checkout. Only used for process orchestration. */
  dmiApiDir: string
  composeFile: string
  /* The harness slot this run occupies (src/slots.js): 0 unless HARNESS_SLOT or a `.harness-slot`
   * file in this checkout says otherwise. It moves every host port by +10 per slot and names the
   * compose project, so runs in different slots share nothing. `slotSource` says where it came
   * from ('HARNESS_SLOT', '.harness-slot' or 'default'). */
  slot: number
  slotSource: string
  composeProject: string
  /* Host that published container ports are reachable on. A single knob (default 127.0.0.1) so the
   * suite can run against a remote docker host unchanged; the per-service *_HOST vars default to it. */
  host: string
  appPort: number
  baseUrl: string
  admin: { username: string, password: string }
  /* aes-256-ctr keys dmi-api's provider-configuration encryption; must be exactly 32 bytes. */
  secretKey: string
  jwtSecretKey: string
  mysql: MysqlEnv
  mongoUri: string
  activemq: { hostname: string, port: number }
  /* Redis's published host port (full-stack only: the fast suite starts no Redis). The engines reach
   * it over the compose network; the harness only asks it whether it answers (src/services.ts). */
  redis: { hostname: string, port: number }
  /* HARNESS_FULL_STACK=1 selects a full-system suite: dmi-api under a normal NODE_ENV against a real
   * provider loop (redis + a provider mock + its integration), instead of the default fast suite
   * (NODE_ENV=seed, dmi-api alone). */
  fullStack: boolean
  /* Which full-system loop HARNESS_FULL_STACK=1 runs — a key of the stack registry in
   * src/stacks.js, where a loop's scenario, compose profile, integration checkout and mock endpoint
   * are defined. Ignored unless fullStack is set. */
  stack: StackName
  /* Short name of the jest suite this invocation runs — 'fast', or the stack name under
   * HARNESS_FULL_STACK=1. Names the run's report directory (reports/<suite>/). */
  suite: string
  /* The sibling checkouts the selected full-system loop builds its containers from — as the stack
   * registry lists them, with the same DMI_*_DIR defaults docker-compose.yml uses. Only read to
   * record what was under test in the run report. Empty for the fast suite. `fromVariable` names the
   * DMI_*_DIR that put a checkout somewhere other than beside this one. */
  checkouts: Array<{ name: string, dir: string, fromVariable?: string }>
  /* In full-stack mode: the dmi-engine-common dmi-api itself runs with, which is always its own
   * checkout's (dmi-api is a host process, not an image) — with where that was read from. The
   * images' is commonUnderTest() below, which asks compose. */
  dmiApiCommon?: { version: string, location: string }
  /* Run reports. Every run writes reports/<suite>/ (the jest-html-reporters page, summary.json and
   * run.json) and rebuilds reports/index.html. HARNESS_PUBLISH_REPORT=1 additionally copies the
   * suite that just ran into publishDir on teardown — the directory an nginx serves — and rebuilds
   * the index THERE over every suite it holds, so publishing one suite never hides another's latest
   * run. Off by default so a developer's run never writes outside the repo. */
  report: { dir: string, publish: boolean, publishDir: string }
  idexx: {
    /* Host-facing base URL of the VetConnect Plus mock (published port). Tests drive the mock's
     * control plane (/__control__/*) and readiness (/status) through this. */
    mockBaseUrl: string
    /* Compose-network base URLs the idexx integration container uses to reach the mock, stored
     * verbatim in the dmi-api provider configuration so they must resolve inside the compose
     * network. Ordering (/api/v1) and results (/api/v3) are served by the one mock, so both point at
     * it. */
    orderingBaseUrl: string
    resultBaseUrl: string
    /* Provider-configuration PIMS headers and integration credentials. All DUMMY — the mock never
     * authenticates for real. Never point these (or the base URLs) at live *.vetconnectplus.com. */
    pimsId: string
    pimsVersion: string
    username: string
    password: string
    locale: string
  }
  /* Classic Antech (V3) — the `antech-v3` stack; dmi-api's provider id is the bare `antech`. */
  antechV3: {
    /* Host-facing base URL of the antech-v3 mock (published port). Tests drive the mock's control
     * plane (/__control__/*) and readiness (/status) through this. */
    mockBaseUrl: string
    /* Compose-network base URL the antech integration container uses to reach the mock, stored
     * verbatim in the dmi-api provider configuration so it must resolve inside the compose network.
     * The integration appends /api/v1.1/<endpoint> to it. */
    baseUrl: string
    /* Antech's web host. The integration only string-builds submission/manifest URIs from it and
     * never calls it over HTTP, but it is a required provider-configuration option — so it points at
     * the mock too rather than at a live Antech host. */
    uiBaseUrl: string
    /* Provider-configuration PIMS identifier, and the integration credentials. All DUMMY — the mock
     * never authenticates for real. Never point these (or the base URLs) at a live Antech host. */
    pimsIdentifier: string
    username: string
    password: string
    clinicId: string
    /* dmi-api declares LabId as an `integer` provider option and validates it with is-my-json-valid,
     * which rejects a string — so this stays a number all the way to POST /integrations. */
    labId: number
  }
  /* Antech V6 — the `antech-v6` stack and dmi-api provider id; a library module hosted by the
   * `dmi-engine` container, not a container of its own. */
  antechV6: {
    /* Host-facing base URL of the antech-v6 mock (published port). Tests drive the mock's control
     * plane (/__control__/*) and readiness (/status) through this. */
    mockBaseUrl: string
    /* Compose-network base URL the engine uses to reach the mock, stored verbatim in the dmi-api
     * provider configuration so it must resolve inside the compose network. The integration appends
     * /Users/v6/Login, /LabResults/v6/<endpoint> etc. to it. */
    baseUrl: string
    /* Antech's web host, only ever string-built into a pre-order's submissionUri (never fetched by
     * the integration); a required provider-configuration option, so it points at the mock too. */
    uiBaseUrl: string
    /* Provider-configuration PIMS identifier: the integration requires 3-4 characters and builds it
     * into generated ClinicAccessionIDs. */
    pimsIdentifier: string
    /* Integration options, all DUMMY — the mock never authenticates for real. Never point these (or
     * the base URLs) at a live Antech host. `labId` is declared `string` by dmi-api's migration
     * (unlike classic antech's integer `LabId`); the integration parseInts it. */
    username: string
    password: string
    clinicId: string
    labId: string
  }
  /* Wisdom Panel — the `wisdom-panel` stack and dmi-api provider id; like antech-v6, a library
   * module hosted by the `dmi-engine` container. Note the inverted config split: the credentials
   * are PROVIDER CONFIGURATION (org-level) here, and the integration options carry only the
   * hospital's identity — the opposite of every other provider. */
  wisdomPanel: {
    /* Host-facing base URL of the wisdom-panel mock (published port). Tests drive the mock's control
     * plane (/__control__/*) and readiness (/status) through this. */
    mockBaseUrl: string
    /* Compose-network base URL the engine uses to reach the mock, stored verbatim in the dmi-api
     * provider configuration so it must resolve inside the compose network. The integration appends
     * /oauth/token, /api/v1/kits, /api/voyager/pet etc. to it. Never point at a live Wisdom Panel
     * host. */
    baseUrl: string
    /* Provider-configuration credentials (OAuth2 password grant) and the organization unit every
     * activation is filed under. All DUMMY — the mock never authenticates for real. */
    username: string
    password: string
    organizationUnitId: string
    /* Integration options: the clinic's identity as Wisdom Panel knows it. `hospitalNumber` is the
     * filter key of BOTH polls (the mock scopes its feeds by it) and is sent on every activation. */
    hospitalName: string
    hospitalNumber: string
    hospitalPhone: string
  }
  zoetis: {
    /* Host-facing base URL of the Zoetis mock (published port). Tests drive the mock's control plane
     * (/__control__/*) and readiness (/status) through this. */
    mockBaseUrl: string
    /* Compose-network base URL the zoetis integration container uses to reach the mock, stored
     * verbatim in the dmi-api provider configuration so it must resolve inside the compose network.
     * The integration appends /vetsync/v1/<endpoint> to it. Never point at a live Zoetis host
     * (vetscanconnect.zoetis.com or otherwise). */
    baseUrl: string
    /* Provider-configuration credentials and the integration option, all DUMMY — the mock never
     * authenticates for real. The integration joins two of them into the HTTP Basic username as
     * `<partnerId>\<clientId>` (a domain-style user) with partnerPassword as the password, which is
     * why partnerId and clientId come from different places: partnerId/partnerPassword are provider
     * CONFIGURATION, clientId is an INTEGRATION option ("FUSE Client ID"). All four zoetis provider
     * options are declared `string` by dmi-api's migrations — unlike antech, there is no
     * integer-typed option to trip over. */
    partnerId: string
    partnerPassword: string
    clientId: string
  }
  /* Orchestration. Set HARNESS_BASE_URL to point at a dmi-api you started yourself, in which case
   * the harness neither builds nor spawns one, and never touches DMI_API_DIR. */
  manageContainers: boolean
  manageApp: boolean
  build: boolean
  keepUp: boolean
  timeouts: { depsReadyMs: number, appReadyMs: number, requestMs: number, migrationsMs: number }
}

const harnessRoot = path.resolve(__dirname, '..')

/* First, before any port is read: the slot writes its compose project name and every host port not
 * already set into process.env, which is also what every `docker compose` the harness runs is
 * handed — so the ports below and the ports the containers publish are the same numbers, read from
 * one place. The defaults live in src/slots.js (and the registry, for the mocks). */
const slot = applySlot(process.env, harnessRoot)

/* A host port, as the slot left it. Every port variable is set by now, so there is no default to
 * restate here; one missing means src/slots.js does not list a port this file reads. */
function port (name: string): number {
  const value = int(name, -1)
  if (value < 0) throw new Error(`${name} is not a host port the slot table (src/slots.js) knows`)
  return value
}

const host = str('HARNESS_HOST', '127.0.0.1')
const appPort = port('HARNESS_APP_PORT')
const explicitBaseUrl = process.env.HARNESS_BASE_URL
const baseUrl = str('HARNESS_BASE_URL', `http://${host}:${appPort}`)

const fullStack = flag('HARNESS_FULL_STACK', false)
const stack = resolveStack(process.env.HARNESS_STACK)

/* Host-facing base URL of a loop's mock (published port) — what its /status and /__control__ plane
 * answer on. The registry names the variables; this resolves them, so the per-provider blocks
 * below and the stack-agnostic readiness wait in containers.ts cannot disagree. */
export function mockBaseUrlFor (stackName: StackName): string {
  const { mock } = stacks[stackName]
  return str(mock.urlVariable, `http://${host}:${port(mock.portVariable)}`)
}

function checkoutsUnderTest (): Array<{ name: string, dir: string, fromVariable?: string }> {
  if (!fullStack) return []
  return stacks[stack].checkouts.map(({ repo, dirVariable }) => ({
    name: repo,
    dir: path.resolve(str(dirVariable, path.join(harnessRoot, '..', repo))),
    ...(process.env[dirVariable] != null && process.env[dirVariable] !== '' ? { fromVariable: dirVariable } : {}),
  }))
}

const dmiApiDir = path.resolve(str('DMI_API_DIR', path.join(harnessRoot, '..', 'dmi-api')))
const manageApp = flag('HARNESS_MANAGE_APP', explicitBaseUrl == null)
const COMMON_PACKAGE = '@nominal-systems/dmi-engine-common'

function readJson (file: string): any {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/* dmi-engine-common as the loop's images get it. */
export interface CommonUnderTest {
  /* The checkout DMI_ENGINE_COMMON_DIR names, which every image is built against; `fromVariable`
   * says where the variable came from. */
  checkout?: { dir: string, fromVariable: string }
  /* No checkout: the published version the image installs, as the lockfile of the repo it is built
   * from pins it (the registry lists that repo first). */
  published?: string
  /* Why neither is known. */
  unknown?: string
  /* The fast suite builds no image, so a set variable is only logged as ignored. */
  ignored?: string
}

let common: CommonUnderTest | undefined

/* What compose resolves DMI_ENGINE_COMMON_DIR to is read back from compose itself
 * (composeCommonCheckout in src/stacks.js), never re-read from .env here: a reading of its own could
 * disagree with what compose builds, and the run report would record a common the images did not
 * get. Asked once per process, on first use — setup and teardown share one, and a scenario worker
 * never asks. With the variable set, the run is refused unless compose resolves it to a
 * dmi-engine-common checkout. */
export function commonUnderTest (): CommonUnderTest {
  common ??= resolveCommon()
  return common
}

function resolveCommon (): CommonUnderTest {
  const { dirVariable } = commonCheckout
  if (!env.manageContainers) return env.fullStack ? { unknown: 'unknown: HARNESS_MANAGE_CONTAINERS=0, the harness builds no image' } : {}
  const dir = composeCommonCheckout(harnessRoot, process.env)
  if (!env.fullStack) return dir == null ? {} : { ignored: dir }
  if (dir == null) return { published: publishedCommon() }
  /* Compose takes a variable from the environment whenever it is there, empty or not. */
  const fromEnvironment = process.env[dirVariable] != null
  if (readJson(path.join(dir, 'package.json'))?.name !== COMMON_PACKAGE) {
    throw new Error(
      `${dirVariable} (${fromEnvironment ? 'in the environment' : `in ${path.join(harnessRoot, '.env')}`}) resolves, for compose, to ` +
        `${dir}, which holds no checkout of @nominal-systems/dmi-engine-common. Point it at one, or unset it to build ` +
        'against the published package.',
    )
  }
  /* Every image this loop builds must take the checkout, or the report would record one it ran without. */
  const without = composeBuildsWithoutCommon(harnessRoot, stacks[env.stack].composeProfile, dir, process.env)
  if (without.length > 0) {
    throw new Error(
      `${dirVariable} names a dmi-engine-common checkout, but the ${env.stack} loop would build ${without.join(', ')} ` +
        `without it: give ${without.length === 1 ? 'that service' : 'each'} a block in ${commonCheckout.composeFile}, as the ` +
        `other standalone integrations have, or unset ${dirVariable} to run this loop against the published package.`,
    )
  }
  return { checkout: { dir, fromVariable: fromEnvironment ? dirVariable : `${dirVariable}, from .env` } }
}

/* The published dmi-engine-common in the loop's images, as the lockfile of the repo they are built
 * from pins it — claimed only while every checkout's declared range admits that version. A loop
 * hosted by the engine installs its provider modules over the engine's lockfile (stage 2 of the
 * engine image), and npm keeps the locked version only for a module whose range admits it: a module
 * asking for a newer one gets that newer one, and the version is then not claimed. */
function publishedCommon (): string {
  const [root] = env.checkouts
  const version = readJson(path.join(root.dir, 'package-lock.json'))?.packages?.[`node_modules/${COMMON_PACKAGE}`]?.version
  if (typeof version !== 'string') return `in the image, version unknown: ${root.name}'s lockfile pins none`
  const apart = env.checkouts.flatMap(({ name, dir }) => {
    const range = readJson(path.join(dir, 'package.json'))?.dependencies?.[COMMON_PACKAGE]
    return typeof range !== 'string' || caretAdmits(range, version) ? [] : [`${name} asks for ${range}`]
  })
  return apart.length === 0
    ? `${version} in the image, as ${root.name}'s lockfile pins it`
    : `in the image, version unknown: ${root.name}'s lockfile pins ${version}, but ${apart.join(' and ')}`
}

/* Whether the caret range `^a.b.c` (a > 0) admits `version`: the one form these repos declare their
 * dmi-engine-common in. Any other form counts as not admitting it, so the report never claims a
 * version it cannot vouch for. */
function caretAdmits (range: string, version: string): boolean {
  const floor = /^\^([1-9]\d*)\.(\d+)\.(\d+)$/.exec(range)?.slice(1).map(Number)
  const found = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number)
  if (floor == null || found == null) return false
  return found[0] === floor[0] && (found[1] !== floor[1] ? found[1] > floor[1] : found[2] >= floor[2])
}

/* The dmi-engine-common dmi-api runs with. dmi-api is a host process started from DMI_API_DIR, never
 * an image, so it always loads what that checkout's node_modules holds: DMI_ENGINE_COMMON_DIR does
 * not reach it. Read from the installed copy (and where it came from), else from the lockfile,
 * saying which. Only read for the run report. */
function dmiApiCommonUnderTest (): { version: string, location: string } | undefined {
  if (!fullStack) return undefined
  if (!manageApp) return { version: 'unknown: dmi-api is external', location: `external, at ${baseUrl}` }
  const own = `dmi-api's own; ${commonCheckout.dirVariable} does not reach it`
  const installedDir = path.join(dmiApiDir, 'node_modules', COMMON_PACKAGE)
  const installed = readJson(path.join(installedDir, 'package.json'))?.version
  if (typeof installed === 'string') {
    return { version: `${installed}, installed in its node_modules${installedFrom(installedDir)} (${own})`, location: installedDir }
  }
  const locked = readJson(path.join(dmiApiDir, 'package-lock.json'))?.packages?.[`node_modules/${COMMON_PACKAGE}`]?.version
  return typeof locked === 'string'
    ? { version: `${locked}, as its lockfile pins it: none installed in its node_modules (${own})`, location: path.join(dmiApiDir, 'package-lock.json') }
    : { version: `unknown: neither installed in its node_modules nor in its lockfile (${own})`, location: dmiApiDir }
}

/* Where dmi-api's installed copy came from. A link (`npm link`, `npm install <dir>`) and yalc (which
 * copies files in and leaves npm's record of the registry install as it was) are read first, since
 * npm's own record would name the registry for them; else that record's host or path. */
function installedFrom (installedDir: string): string {
  if (lstatSync(installedDir).isSymbolicLink()) return ` as a link to ${realpathSync(installedDir)}`
  if (readJson(path.join(dmiApiDir, 'yalc.lock'))?.packages?.[COMMON_PACKAGE] != null) return ' from yalc'
  const resolved = readJson(path.join(dmiApiDir, 'node_modules', '.package-lock.json'))?.packages?.[`node_modules/${COMMON_PACKAGE}`]?.resolved
  if (typeof resolved !== 'string') return ''
  return /^https?:\/\//.test(resolved) ? ` from ${new URL(resolved).host}` : ` from ${resolved}`
}

export const env: HarnessEnv = {
  harnessRoot,
  dmiApiDir,
  composeFile: path.join(harnessRoot, 'docker-compose.yml'),
  slot: slot.slot,
  slotSource: slot.source,
  composeProject: slot.project,
  host,
  appPort,
  baseUrl,
  admin: {
    username: str('HARNESS_ADMIN_USERNAME', 'admin'),
    password: str('HARNESS_ADMIN_PASSWORD', 'admin'),
  },
  secretKey: str('HARNESS_SECRET_KEY', 'harness_secret_key_exactly_32_by'),
  jwtSecretKey: str('HARNESS_JWT_SECRET_KEY', 'harness-jwt-secret'),
  mysql: {
    host: str('HARNESS_MYSQL_HOST', host),
    port: port('HARNESS_MYSQL_PORT'),
    user: str('HARNESS_MYSQL_USER', 'root'),
    password: str('HARNESS_MYSQL_PASSWORD', 'harness'),
    database: str('HARNESS_MYSQL_DATABASE', 'dmi_harness'),
  },
  mongoUri: str(
    'HARNESS_MONGO_URI',
    `mongodb://${host}:${port('HARNESS_MONGO_PORT')}/dmi_harness`,
  ),
  activemq: {
    hostname: str('HARNESS_ACTIVEMQ_HOST', host),
    port: port('HARNESS_ACTIVEMQ_PORT'),
  },
  redis: {
    hostname: host,
    port: port('HARNESS_REDIS_PORT'),
  },
  fullStack,
  stack,
  suite: suiteName(fullStack, stack),
  checkouts: checkoutsUnderTest(),
  dmiApiCommon: dmiApiCommonUnderTest(),
  report: {
    /* Mirrored in jest.config.js, which is loaded before ts-jest and cannot import this module. */
    dir: path.resolve(str('HARNESS_REPORT_DIR', path.join(harnessRoot, 'reports'))),
    publish: flag('HARNESS_PUBLISH_REPORT', false),
    publishDir: path.resolve(str('HARNESS_REPORT_PUBLISH_DIR', '/opt/homebrew/var/www/dmi-e2e')),
  },
  idexx: {
    mockBaseUrl: mockBaseUrlFor('idexx'),
    orderingBaseUrl: str('HARNESS_IDEXX_ORDERING_URL', 'http://idexx-mock:3000'),
    resultBaseUrl: str('HARNESS_IDEXX_RESULT_URL', 'http://idexx-mock:3000'),
    pimsId: str('HARNESS_IDEXX_PIMS_ID', 'dmi-e2e-harness'),
    pimsVersion: str('HARNESS_IDEXX_PIMS_VERSION', '1.0.0'),
    username: str('HARNESS_IDEXX_USERNAME', 'harness-user'),
    password: str('HARNESS_IDEXX_PASSWORD', 'harness-pass'),
    locale: str('HARNESS_IDEXX_LOCALE', 'en'),
  },
  antechV3: {
    mockBaseUrl: mockBaseUrlFor('antech-v3'),
    baseUrl: str('HARNESS_ANTECH_V3_BASE_URL', 'http://antech-v3-mock:3000'),
    uiBaseUrl: str('HARNESS_ANTECH_V3_UI_BASE_URL', 'http://antech-v3-mock:3000'),
    /* Antech documents this as a 3-4 letter PIMS identifier; it only ever appears in a generated
     * requisition id, and the harness supplies its own requisitionId anyway. */
    pimsIdentifier: str('HARNESS_ANTECH_V3_PIMS_IDENTIFIER', 'HRN'),
    username: str('HARNESS_ANTECH_V3_USERNAME', 'harness-user'),
    password: str('HARNESS_ANTECH_V3_PASSWORD', 'harness-pass'),
    clinicId: str('HARNESS_ANTECH_V3_CLINIC_ID', '900001'),
    labId: int('HARNESS_ANTECH_V3_LAB_ID', 1),
  },
  antechV6: {
    mockBaseUrl: mockBaseUrlFor('antech-v6'),
    baseUrl: str('HARNESS_ANTECH_V6_BASE_URL', 'http://antech-v6-mock:3000'),
    uiBaseUrl: str('HARNESS_ANTECH_V6_UI_BASE_URL', 'http://antech-v6-mock:3000'),
    pimsIdentifier: str('HARNESS_ANTECH_V6_PIMS_IDENTIFIER', 'HRN'),
    username: str('HARNESS_ANTECH_V6_USERNAME', 'harness-user'),
    password: str('HARNESS_ANTECH_V6_PASSWORD', 'harness-pass'),
    clinicId: str('HARNESS_ANTECH_V6_CLINIC_ID', '900001'),
    labId: str('HARNESS_ANTECH_V6_LAB_ID', '1'),
  },
  wisdomPanel: {
    mockBaseUrl: mockBaseUrlFor('wisdom-panel'),
    baseUrl: str('HARNESS_WISDOM_PANEL_BASE_URL', 'http://wisdom-panel-mock:3000'),
    username: str('HARNESS_WISDOM_PANEL_USERNAME', 'harness-user'),
    password: str('HARNESS_WISDOM_PANEL_PASSWORD', 'harness-pass'),
    organizationUnitId: str('HARNESS_WISDOM_PANEL_ORGANIZATION_UNIT_ID', 'harness-org-unit'),
    hospitalName: str('HARNESS_WISDOM_PANEL_HOSPITAL_NAME', 'Harness Animal Hospital'),
    hospitalNumber: str('HARNESS_WISDOM_PANEL_HOSPITAL_NUMBER', '700001'),
    hospitalPhone: str('HARNESS_WISDOM_PANEL_HOSPITAL_PHONE', '555-0100'),
  },
  zoetis: {
    mockBaseUrl: mockBaseUrlFor('zoetis'),
    baseUrl: str('HARNESS_ZOETIS_BASE_URL', 'http://zoetis-mock:3000'),
    partnerId: str('HARNESS_ZOETIS_PARTNER_ID', 'harness-partner'),
    partnerPassword: str('HARNESS_ZOETIS_PARTNER_PASSWORD', 'harness-pass'),
    clientId: str('HARNESS_ZOETIS_CLIENT_ID', 'harness-client'),
  },
  manageContainers: flag('HARNESS_MANAGE_CONTAINERS', true),
  manageApp,
  build: flag('HARNESS_BUILD', true),
  keepUp: flag('HARNESS_KEEP_UP', false),
  timeouts: {
    depsReadyMs: int('HARNESS_DEPS_READY_MS', 180_000),
    appReadyMs: int('HARNESS_APP_READY_MS', 180_000),
    requestMs: int('HARNESS_REQUEST_MS', 30_000),
    /* dmi-api ships large data migrations (breed/ref tables, some 57,000 rows, each its own commit).
     * The harness runs them only on the MySQL it starts (with HARNESS_MANAGE_CONTAINERS=0 the schema
     * is yours, and nothing waits on this), which keeps its data in memory: seconds. On a disk they
     * took minutes (docker-compose.yml). Generous by default. */
    migrationsMs: int('HARNESS_MIGRATIONS_MS', 900_000),
  },
}

if (Buffer.byteLength(env.secretKey, 'utf8') !== 32) {
  throw new Error(
    `HARNESS_SECRET_KEY must be exactly 32 bytes (aes-256-ctr), got ${Buffer.byteLength(env.secretKey, 'utf8')}`,
  )
}

/* Called only on the paths that actually need a checkout, so `HARNESS_BASE_URL=... npm test`
 * against an already-running dmi-api works with no checkout present at all. */
export function requireDmiApiDir (): string {
  if (!existsSync(path.join(env.dmiApiDir, 'package.json'))) {
    throw new Error(
      `No dmi-api checkout at ${env.dmiApiDir}. Set DMI_API_DIR, or set HARNESS_BASE_URL to ` +
        'point at a dmi-api you are running yourself.',
    )
  }
  if (!existsSync(path.join(env.dmiApiDir, 'node_modules'))) {
    throw new Error(
      `${env.dmiApiDir} has no node_modules. Run 'npm install' there first — it needs a ` +
        'GHP_TOKEN with read:packages, because dmi-api resolves @nominal-systems/* from GitHub ' +
        'Packages. See the README.',
    )
  }
  return env.dmiApiDir
}

/* Environment handed to dmi-api's `migration:run` and to the app process. dotenv (via dmi-api's
 * loadEnv) never overwrites keys already present in the environment, so these win over any .env the
 * checkout happens to have.
 *
 * Fast mode (default): NODE_ENV=seed is load-bearing — dmi-api's orders.service short-circuits
 * before the MQTT round-trip to the engine, which is not part of that suite.
 *
 * Full-stack mode (HARNESS_FULL_STACK=1): a normal NODE_ENV so createOrder actually RPCs the engine
 * over MQTT, and a modest ENGINE_RESPONSE_TIMEOUT so an unanswered engine fails in ~10s rather than
 * hanging for dmi-api's 90s default. 'development' (not 'production') keeps fastify cookies non-
 * secure over the harness's plain HTTP; only `=== 'seed'` changes order behaviour, so any non-seed
 * value is "normal" here. */
export function appEnv (): NodeJS.ProcessEnv {
  const { fullStack } = env
  return {
    ...process.env,
    NODE_ENV: fullStack ? 'development' : 'seed',
    PORT: String(env.appPort),
    BASE_URL: '',
    JWT_SECRET_KEY: env.jwtSecretKey,
    SECRET_KEY: env.secretKey,
    ADMIN_AUTH_STRATEGY: 'jwt',
    ADMIN_USERNAME: env.admin.username,
    ADMIN_PASSWORD: env.admin.password,
    DATABASE_TYPE: 'mysql',
    DATABASE_HOST: env.mysql.host,
    DATABASE_PORT: String(env.mysql.port),
    DATABASE_USERNAME: env.mysql.user,
    DATABASE_PASSWORD: env.mysql.password,
    DATABASE_DATABASE: env.mysql.database,
    DATABASE_SYNCHRONIZE: 'false',
    DATABASE_RUN_MIGRATIONS: 'false',
    DATABASE_LOGGING: 'false',
    MONGO_URI: env.mongoUri,
    ACTIVEMQ_PROTOCOL: 'mqtt',
    ACTIVEMQ_HOSTNAME: env.activemq.hostname,
    ACTIVEMQ_PORT: String(env.activemq.port),
    ACTIVEMQ_USERNAME: '',
    ACTIVEMQ_PASSWORD: '',
    STATSIG_ENABLED: 'false',
    /* Fast mode: the engine is absent; fail fast. Full-stack: a real engine RPC round-trips, so
     * allow ~10s (still well under the 90s default) before giving up on it. */
    ENGINE_RESPONSE_TIMEOUT: fullStack ? '10000' : '2000',
    /* dmi-api's own defaults (src/config/configuration.ts), set here so that a .env in the checkout
     * (.env.example has SHUTDOWN_DELAY_MS=0) cannot change them unseen: the dmi-api#399 test reads
     * them from this environment to check that its hold can show the drain. One set in the harness's
     * own environment still wins, and that test then sees it. */
    SHUTDOWN_DELAY_MS: str('SHUTDOWN_DELAY_MS', '4000'),
    SHUTDOWN_TIMEOUT_MS: str('SHUTDOWN_TIMEOUT_MS', '10000'),
  }
}
