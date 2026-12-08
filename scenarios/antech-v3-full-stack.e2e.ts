import { randomUUID } from 'crypto'
import { ApiClient, expectOk } from '../src/api-client'
import { env } from '../src/env'
import { FOLLOWING_STATE_WAIT_MS, pollUntil, waitForEvents, waitForReportStatus } from '../src/poll'
import { lookupRefCode } from '../src/refs'
import { adminLogin, orderPayload, seedOrganization, SeededOrg } from '../src/seed'
import { closePool, countOrdersForOrganization } from '../src/sql'

/* Full-system gate for classic Antech, V3 (HARNESS_FULL_STACK=1 HARNESS_STACK=antech-v3):
 * dmi-api under a NORMAL NODE_ENV, wired over real MQTT/Bull/HTTP to the REAL
 * `dmi-engine-antech-integration` container (dmi-api provider id `antech` — it predates V6; the
 * harness key carries the generation) and the antech-v3 mock provider (src/antech-v3-mock).
 * It drives the whole loop as an integrator would — configure the antech provider pointed at the
 * mock, create an integration, start it, place an order over HTTP, let the mock produce a result,
 * and watch the order->result->report loop close — with every hop real except the provider, which is
 * the mock so the run is deterministic and never touches a live Antech host.
 *
 * The order flows: POST /orders -> dmi-api RPCs `antech/orders/create` to the integration -> the
 * integration logs in to the mock (POST Users/login -> Token, replayed as ?accessToken= on every
 * later call), POSTs the order to External/OrderPlacement, reads its status back from
 * External/GetStatus and fetches the LabOrders/PDFPIMS manifest -> dmi-api stores the order with the
 * ClinicAccessionID the mock echoed as its externalId. Then the integration's Bull results poll hits
 * External/GetStatus?serviceType=labResult; once a test seeds a result there, the integration pulls
 * the LabResults/XML document, maps it and emits `external_results` (-> report) and
 * `external_order_results` (-> order COMPLETED) back to dmi-api, then acks the batch.
 *
 * How this differs from the idexx loop, all verified against the integration's source:
 *   - Results are XML, not JSON. The mock synthesises a <LabReport> document that the integration's
 *     AntechResultMapper parses (see src/antech-v3-mock/server.js for the shape constraints).
 *   - Auth is a token in a ?accessToken= query param, not Basic + X-Pims-* headers. The integration
 *     logs in again before every single request. The mock accepts any credential VALUES (they are
 *     dummy by design) but requires them to be PRESENT.
 *   - There is no confirmOrder browser handshake — placement is a single POST, so the order is
 *     SUBMITTED the moment it lands and there is no separate submit step to assert.
 *   - The polls run every ANTECH_*_POLLING_INTERVAL_MS, which the compose profile dials down from
 *     the integration's 30 s to 3 s (HARNESS_ANTECH_V3_POLL_MS), as it does idexx's. The completion
 *     wait below is still sized for 30 s.
 *
 * A note on the mock, because it is what makes these assertions worth anything: it VALIDATES the
 * order it receives rather than defaulting the missing bits. A mock that substituted its own
 * `PetName` when the integration sent none would make the forwarding assertions below pass against
 * its own invention — and because dmi-api reconciles results on patient name + client last name, the
 * whole loop would stay green with a broken integration. Missing fields are a 400 instead. */

/* Three of the integration's default 30 s intervals plus slack before calling the loop broken: a
 * result seeded just after a tick waits a full interval, and the job is only scheduled once the
 * integration has handled the start event. Sized for the default rather than the 3 s the harness
 * sets, so that the loop still closes against an integration older than its
 * ANTECH_*_POLLING_INTERVAL_MS. A wait ends when its state arrives, so a green run never spends it. */
const COMPLETION_WAIT_MS = 120_000

/* The analyte ids the mock reports on. They are the mock's own invented codes (Antech's real analyte
 * ids are opaque numeric strings), surfaced here so the assertions read as more than magic numbers. */
const GLUCOSE = '1001'
const CREATININE = '1002'
const HEMOLYSIS_INDEX = '1003'

/* The three patient fields dmi-api ref-maps on the way to the provider, as (canonical dmi ref name ->
 * the antech code it must arrive as). Unlike zoetis, antech maps ALL THREE: species and sex, and
 * breed to a numeric BreedID.
 *
 * dmi's canonical codes are opaque, so each is looked up BY NAME over `GET /refs/*` (src/refs.ts)
 * and sent as the order's species/sex/breed; what must arrive at the mock is antech's vocabulary,
 * pinned as literals here. Input and expected output are deliberately different values: if the
 * antech provider_ref rows stopped resolving, mapPatientRefs falls back to forwarding the raw code,
 * the mock — which echoes species/breed/sex and does not validate them — stores the raw code, and
 * the value assertion below goes red naming it, instead of a well-formed order the real provider
 * would reject.
 *
 * Which rows exist is a property of dmi-api's migrations, not of anything synced from the provider —
 * the harness never runs the ref sync. They seed antech species (Canine 41, Feline 42, Bovine 45 and
 * the exotic species), sex codes (Male Sterilized -> CM, Female Sterilized -> SF, ...), and ~1,100
 * dog-breed mappings from Antech's own breed catalogue. Every dmi breed ref carries an opaque UUID
 * code shared across providers (which is why the lookup is by name), and antech's numeric BreedID
 * hangs off it as a provider ref: Labrador Retriever -> 130. Numeric antech ids arrive as numbers:
 * the integration parseInt()s an all-digit code before sending it. */
const SPECIES_REF_NAME = 'Canis familiaris'
const EXPECTED_ANTECH_SPECIES = 41
const SEX_REF_NAME = 'Male Sterilized'
const EXPECTED_ANTECH_SEX = 'CM'
const BREED_REF_NAME = 'Labrador Retriever'
const EXPECTED_ANTECH_BREED = 130

describe('antech-v3 full-stack (classic Antech mock)', () => {
  let org: SeededOrg
  let admin: ApiClient
  let orderId: string
  let externalId: string
  let requisitionId: string
  let reportId: string
  /* The test code the order is placed with, read from the mock's own service catalogue rather than
   * hard-coded here. Antech mnemonics are 4-7 character codes (SA804, S16100, …); the mock rejects
   * anything outside its catalogue, so sourcing it from there keeps the two from drifting apart —
   * and stops an IDEXX-flavoured placeholder like a bare `SA` from creeping back in. */
  let serviceCode: string
  /* Highest event seq observed before the result is seeded, so the /events assertion can prove which
   * events the RESULT loop produced rather than counting ones order creation already emitted. */
  let seqBeforeSeed = 0
  /* Canonical dmi ref codes for the order's species/sex/breed, resolved by name at setup — see the
   * ref-mapping constants above. */
  let speciesRefCode: string
  let sexRefCode: string
  let breedRefCode: string
  /* Client for the mock's host-facing control plane (/__control__/*, /status). */
  const mock = ApiClient.create(env.antechV3.mockBaseUrl)

  beforeAll(async () => {
    /* A fresh container starts clean; reset is only load-bearing for warm reruns (HARNESS_KEEP_UP),
     * where it clears the previous run's orders/results. Harmless on a cold start. */
    await mock.post('/__control__/reset').catch(() => undefined)

    const catalogue = expectOk<{ defaultCode: string, services: Array<{ mnemonic: string }> }>(
      await mock.get('/__control__/services'),
      'read the mock service catalogue',
    )
    serviceCode = catalogue.defaultCode

    const root = ApiClient.create()
    /* Quickstart bootstrap: org -> antech provider config whose baseUrl points at the mock's
     * compose-network URL -> integration carrying the (dummy) antech credentials. All three
     * configuration options are required by dmi-api, which validates them at runtime against the
     * provider_option rows seeded by its migrations (baseUrl, uiBaseUrl, PimsIdentifier as strings;
     * UserName/Password/ClinicID as strings and LabId as an integer — a stringified LabId is
     * rejected). uiBaseUrl is only ever string-built into submission/manifest URIs by the
     * integration, never fetched, but it still points at the mock rather than a live Antech host. */
    org = await seedOrganization(root, 'antech-v3', {
      providerId: 'antech',
      configuration: {
        baseUrl: env.antechV3.baseUrl,
        uiBaseUrl: env.antechV3.uiBaseUrl,
        PimsIdentifier: env.antechV3.pimsIdentifier,
      },
      integrationOptions: {
        UserName: env.antechV3.username,
        Password: env.antechV3.password,
        ClinicID: env.antechV3.clinicId,
        LabId: env.antechV3.labId,
      },
    })

    /* Resolve the canonical ref codes the order will carry, over HTTP with the org's own API key —
     * the same route an integrator would use to discover them (src/refs.ts). */
    speciesRefCode = await lookupRefCode(org.api, 'species', SPECIES_REF_NAME)
    sexRefCode = await lookupRefCode(org.api, 'sexes', SEX_REF_NAME)
    breedRefCode = await lookupRefCode(org.api, 'breeds', BREED_REF_NAME)

    /* Start the integration so it schedules its Bull results/orders polling. dmi-api's admin start
     * emits `antech/integration/create` to the engine, which the integration handles by adding the
     * repeatable jobs, then flips the integration to RUNNING (a clean 201). We log the outcome but
     * tolerate a non-2xx here rather than asserting it — the real proof that polling started is the
     * result flow closing the loop below. */
    admin = await adminLogin(root)
    const startResponse = await admin.post(`/admin/integrations/${org.integrationId}/start`)
    console.log(
      `[antech-v3-scenario] integration start -> HTTP ${startResponse.status}: ${startResponse.text.slice(0, 200)}`,
    )
  }, 120_000)

  afterAll(async () => {
    /* Stop this integration so its Bull polling jobs are removed. The jobs live in the integration
     * container's Redis, which survives between runs when HARNESS_KEEP_UP=1; leaving them scheduled
     * would let a prior run's integration keep polling the shared mock and race a later run for its
     * results. Best-effort — a normal (down -v) teardown wipes Redis anyway. */
    if (admin != null && org?.integrationId != null) {
      await admin.post(`/admin/integrations/${org.integrationId}/stop`).catch(() => undefined)
    }
    await closePool()
  })

  describe('the full stack booted and is wired', () => {
    it('dmi-api is healthy under a normal NODE_ENV', async () => {
      const response = await ApiClient.create().get('/health')

      expect(response.status).toBe(200)
      expect(response.body.status).toBe('ok')
      expect(response.body.info).toMatchObject({
        database: { status: 'up' },
        mongo: { status: 'up' },
        activemq: { status: 'up' },
      })
    })

    it('the antech-v3 mock is reachable', async () => {
      const response = await mock.get('/status')

      expect(response.status).toBe(200)
      expect(response.body.status).toBe('ok')
      expect(response.body.service).toBe('antech-v3-mock')
    })

    it('the quickstart bootstrap completed (org, antech provider config, integration)', () => {
      expect(org.organizationId).toBeTruthy()
      expect(org.providerConfigurationId).toBeTruthy()
      expect(org.integrationId).toBeTruthy()
    })

    /* Guards the mapping assertions below against passing for the wrong reason: the codes the order
     * is placed with must resolve, and must not already BE the antech codes — otherwise "the antech
     * code arrived" would hold with the mapping switched off. */
    it('the dmi refs the order will be placed with resolve, and are not already the antech codes', () => {
      expect(speciesRefCode).toBeTruthy()
      expect(sexRefCode).toBeTruthy()
      expect(breedRefCode).toBeTruthy()
      expect(speciesRefCode).not.toBe(String(EXPECTED_ANTECH_SPECIES))
      expect(sexRefCode).not.toBe(EXPECTED_ANTECH_SEX)
      expect(breedRefCode).not.toBe(String(EXPECTED_ANTECH_BREED))
    })
  })

  describe('an order round-trips through the real integration and the mock, and the loop closes', () => {
    it('POST /orders creates the order via the real antech integration (externalId assigned)', async () => {
      /* Deliberately NO `pims:patient:id` identifier (the `patient:` override below replaces
       * orderPayload()'s default patient whole), so that the loop covers both shapes an antech order
       * can take: this one without, the dmi-api#334 guard at the bottom of this file with. The antech
       * result mapper tags the patient id it extracts from a result with its own `antech:pet:id`
       * system, so a result here never carries a `pims:patient:id`; with none on the order either,
       * dmi-api's reconciliation guard (ProviderResultUtils.isMatchingOrder) compares patient name
       * and client last name, both echoed by the mock.
       *
       * autoSubmitOrder is not passed: it drives idexx's confirmOrder handshake and antech has no
       * equivalent — placement is a single POST and the order is SUBMITTED once it lands.
       *
       * species/sex/breed are canonical dmi ref codes, NOT antech codes: dmi-api maps all three to
       * the antech vocabulary on the way to the engine, and a test below asserts the mapped values
       * arrived. */
      const payload = orderPayload(org.integrationId, {
        patient: { name: 'Rex', sex: sexRefCode, species: speciesRefCode, breed: breedRefCode },
        /* testCodes is required (orderPayload no longer defaults it — a shared default is wrong for
         * every provider but the one it was written for). Pass a real Antech mnemonic read from the
         * mock's catalogue; the mock enforces that catalogue and rejects anything outside it. */
        testCodes: [{ code: serviceCode }],
      })
      requisitionId = payload.requisitionId as string

      /* dmi-api sends this as an RPC and awaits the integration's reply, so a created order (not a
       * 5xx) confirms the create RPC round-tripped end to end: login -> OrderPlacement -> GetStatus
       * -> PDFPIMS, all four against the mock. */
      const created = expectOk<{ id: string, externalId: string, status: string }>(
        await org.api.post('/orders', payload),
        'place antech order',
      )
      orderId = created.id
      externalId = created.externalId

      expect(orderId).toBeTruthy()
      /* The integration assigns the raw OrderPlacement response body as the externalId, and results
       * are later correlated by ClinicAccessionID — so the mock echoes the requisitionId back and
       * the two agree. That agreement is what lets a polled result find this order. */
      expect(externalId).toBe(requisitionId)
    }, 60_000)

    it('the mock received the order, with the tests and patient it was placed with', async () => {
      const received = expectOk<{
        clinicAccessionId: string
        labAccessionId: string
        orderStatus: number
        mnemonic: string
        petName: string
        clientLastName: string
      }>(
        await mock.get(`/__control__/orders/${requisitionId}`),
        'read order from mock control plane',
      )

      expect(received.clinicAccessionId).toBe(requisitionId)
      /* 1 == SUBMITTED in Antech's numeric order-status vocabulary: placed, no results yet. */
      expect(received.orderStatus).toBe(1)
      /* These four are the substance of this test: they are what the integration actually forwarded.
       * The mock REJECTS an order missing any of them rather than substituting a default, so a
       * regression that dropped the patient name or the tests fails at placement — it cannot reach
       * here and quietly match a mock-invented fallback. */
      expect(received.mnemonic).toBe(serviceCode)
      /* The patient/client the mock echoes back on results is what dmi-api reconciles against. */
      expect(received.petName).toBe('Rex')
      expect(received.clientLastName).toBe('Doe')
      /* The provider-assigned accession that keys the results XML and the acknowledge call. */
      expect(received.labAccessionId).toBeTruthy()
    })

    it('the mock received the order with the REF-MAPPED species, breed and sex, not the raw dmi codes', async () => {
      const received = expectOk<{ speciesId: number | string, breedId: number | string, petSex: string }>(
        await mock.get(`/__control__/orders/${requisitionId}`),
        'read order from mock control plane',
      )

      /* THE POINT OF THIS TEST. species, breed and sex are the only order fields dmi-api transforms
       * on the way to the provider, and they must arrive in ANTECH's vocabulary. Asserting the exact
       * mapped values — types included: numeric ids arrive as numbers — is what makes a silently
       * broken ref mapping fail here, naming the raw code that got through, instead of producing a
       * well-formed order the real provider would reject. The mock echoes these and never validates
       * them, so this assertion is the only thing between a mapping regression and a green run. */
      expect(received.speciesId).toBe(EXPECTED_ANTECH_SPECIES)
      expect(received.breedId).toBe(EXPECTED_ANTECH_BREED)
      expect(received.petSex).toBe(EXPECTED_ANTECH_SEX)
    })

    it('seeding a result at the mock closes the loop: the order reaches COMPLETED', async () => {
      /* Watermark the event stream before seeding, so the /events test below can distinguish events
       * the RESULT loop produced from the ones order creation already emitted. */
      const before = expectOk<{ data: Array<{ seq: number }> }>(
        await org.api.get('/events', { start_seq: 0, limit: 1000 }),
        'read the event stream before seeding',
      )
      seqBeforeSeed = before.data.reduce((max, event) => Math.max(max, event.seq ?? 0), 0)

      /* The results channel must be the ONLY route to COMPLETED, or this test proves nothing about
       * reconciliation and the two tests after it race the results poll. Seeding a result also flips
       * the mock's order status to completed, and an order the orders poll has not yet acknowledged
       * is still on the orders feed — so a result seeded before the poll's first tick lets the orders
       * channel (which applies no identity guard and files no report) complete the order in that
       * tick, while the report is filed only when the results poll fires, up to an interval later
       * (30 s, before the harness could dial it down). CI bit on exactly that: COMPLETED after 16 s,
       * the report still REGISTERED and no report:updated event when the next two tests read them. Wait for the orders poll to see and acknowledge the order
       * at SUBMITTED first; after the ack the mock never offers it on the orders feed again. */
      const acked = await pollUntil(
        async () => expectOk<{ orderAcked: boolean }>(
          await mock.get(`/__control__/orders/${requisitionId}`),
          'read the order from the mock control plane',
        ),
        (order) => order.orderAcked,
        COMPLETION_WAIT_MS,
        2_000,
      )
      expect(acked.orderAcked).toBe(true)

      /* Deterministic completion: the mock holds no results until a test seeds one, so the labResult
       * poll stays empty until this point. Seed a synthetic final ('F') result for this order; the
       * integration's next results poll then pulls the XML, maps it and pushes it back to dmi-api.
       * This is the slow step — up to a full poll interval before the poll even fires. */
      expectOk(
        await mock.post(`/__control__/orders/${requisitionId}/results`, {}),
        'seed a result at the mock',
      )

      const response = await pollUntil(
        async () => await org.api.get(`/orders/${orderId}`),
        (r) => r.body?.status === 'COMPLETED',
        COMPLETION_WAIT_MS,
        2_000,
      )

      expect(response.body.status).toBe('COMPLETED')
    }, COMPLETION_WAIT_MS * 2 + 30_000)

    it('the integration acknowledged the result batch', async () => {
      /* The results processor acks by LabAccessionID after emitting. Asserting it proves the poll ran
       * to completion rather than dying midway — worth checking explicitly here because a failing
       * antech results poll is silent, so a half-finished poll would otherwise look identical to a
       * healthy one. Polled, not read once: the processor acknowledges after it emits, so a COMPLETED
       * order does not mean the acknowledgement has reached the mock yet. */
      const received = await pollUntil(
        async () => expectOk<{ resultAcked: boolean }>(
          await mock.get(`/__control__/orders/${requisitionId}`),
          'read order from mock control plane',
        ),
        (order) => order.resultAcked,
        FOLLOWING_STATE_WAIT_MS,
        1_000,
      )

      expect({ resultAckedAfterWaiting: received.resultAcked }).toEqual({ resultAckedAfterWaiting: true })
    })

    it('a report with test results is readable over HTTP', async () => {
      /* COMPLETED above does not mean the report is filed: dmi-api handles the order's message and the
       * report's independently (src/poll.ts). Wait for FINAL rather than read the report in between. */
      await waitForReportStatus(org.api, orderId, 'FINAL', { timeoutMs: 30_000 })
      const report = expectOk<{
        id: string
        status: string
        testResultsSet: Array<{
          code: string
          observations: Array<{
            code: string
            name?: string
            valueQuantity?: { value: number, units?: string } | null
            valueString?: string
            referenceRange?: Array<{ low?: number, high?: number, text?: string }>
            interpretation?: { code?: string, text?: string } | null
            notes?: string
          }>
        }>
      }>(await org.api.get(`/orders/${orderId}/report`), 'read order report')
      reportId = report.id

      /* The seeded result is final ('F'), so FINAL is deterministic — accepting PARTIAL too would
       * let a regression that downgraded final results slip through. */
      expect(report.status).toBe('FINAL')
      expect(Array.isArray(report.testResultsSet)).toBe(true)
      expect(report.testResultsSet.length).toBeGreaterThan(0)

      /* The panel's code is the Mnemonic from the status JSON, which the mock sets to the code the
       * order was placed with. */
      expect(report.testResultsSet.map((testResult) => testResult.code)).toContain(serviceCode)

      /* Flatten the panel to its observations and assert the seeded analytes survived the whole
       * mapping chain (mock XML -> integration AntechResultMapper -> dmi-api Observation).
       *
       * The exact set is asserted, not merely a non-empty one: the mock seeds three analytes, and a
       * mapper regression that silently dropped one would otherwise pass. */
      const observations = report.testResultsSet.flatMap((testResult) => testResult.observations ?? [])
      expect(observations.map((observation) => observation.code).sort()).toEqual(
        [GLUCOSE, CREATININE, HEMOLYSIS_INDEX].sort(),
      )

      /* Glucose was seeded numeric, out-of-range-high, with units and a reference range: it must map
       * to a quantitative value with units, a bounded reference range, and specifically a HIGH
       * interpretation. The bounds and the code are asserted exactly — the mapper emits a
       * referenceRange entry for ANY <Range> text (carrying only `text` when its regex doesn't
       * match), and an inverted flag would still be "defined", so a looser check here would pass on
       * a lost range or a HIGH silently becoming LOW. The units are the fussy part: they survive
       * only because the mock emits <Units> as CDATA, the one form the mapper reads. */
      const glucose = observations.find((observation) => observation.code === GLUCOSE)
      expect(glucose).toBeDefined()
      expect(glucose?.name).toBe('Glucose')
      expect(glucose?.valueQuantity?.value).toBe(150)
      expect(glucose?.valueQuantity?.units).toBe('mg/dL')
      expect(glucose?.referenceRange).toEqual([
        expect.objectContaining({ low: 74, high: 143 }),
      ])
      /* 'H' is the wire value of dmi-engine-common's TestResultItemInterpretationCode.HIGH; LOW is
       * 'L', so this distinguishes the two rather than merely asserting a flag exists. */
      expect(glucose?.interpretation).toMatchObject({ code: 'H' })

      /* Creatinine carries a comment, which must arrive as the observation's notes — the mapper only
       * reads it from a CDATA <Comment>, so this is the assertion that keeps that branch honest. */
      const creatinine = observations.find((observation) => observation.code === CREATININE)
      expect(creatinine?.valueQuantity?.value).toBe(1.2)
      expect(creatinine?.notes).toBe('Within normal limits.')

      /* A non-numeric analyte takes the other branch of the mapper and must land as a string value
       * rather than a quantity. dmi-api serialises the absent quantity as an explicit null (it is a
       * nullable column), so normalise before asserting rather than expecting undefined. */
      const hemolysis = observations.find((observation) => observation.code === HEMOLYSIS_INDEX)
      expect(hemolysis).toBeDefined()
      expect(hemolysis?.valueString).toBe('NEGATIVE')
      expect(hemolysis?.valueQuantity ?? null).toBeNull()
    })

    it('Mongo events show the order and report lifecycle, including the result loop', async () => {
      /* A FINAL report does not mean the result's events are written yet (src/poll.ts): wait for the
       * two the result loop emits, then read the whole lifecycle from what came back. The order:updated
       * waited for is the result's, COMPLETED: the watermark is taken before the orders poll
       * acknowledges the order, so that poll's own order:updated lands after it too, and a bare
       * `order:updated` would be satisfied before any result exists. */
      const mine = await waitForEvents(org.api, { orderId, reportId }, [{ type: 'order:updated', status: 'COMPLETED' }, 'report:updated'], {
        afterSeq: seqBeforeSeed,
      })

      expect(Array.from(new Set(mine.map((event) => event.type)))).toEqual(
        expect.arrayContaining(['order:created', 'order:updated', 'report:created', 'report:updated']),
      )

      /* The set above is weaker than it looks: dmi-api emits order:created, order:updated AND
       * report:created while the order is being placed, before any result exists. So assert
       * separately on the events that appeared only AFTER the result was seeded (seq is monotonic) —
       * that is the part the result loop is actually responsible for, and the part that would go
       * missing if the poll or the reconciliation broke. */
      const afterSeed = new Set(
        mine.filter((event) => event.seq > seqBeforeSeed).map((event) => event.type),
      )

      expect(seqBeforeSeed).toBeGreaterThan(0)
      expect(Array.from(afterSeed)).toEqual(
        expect.arrayContaining(['order:updated', 'report:updated']),
      )
    })

    it('a rejected order surfaces the provider field error, not a generic fallback', async () => {
      /* Exercises the integration's error path, which the happy path never touches — the antech
       * mirror of the idexx review's finding (a mock error envelope the mapper can't read leaves
       * rejections red but the mapper's real branch unexercised). The mock rejects a code outside its
       * catalogue with a 400 whose ModelState is keyed `order.Tests` (the shape real Antech uses); the
       * integration's providerErrorMapper splits that key and surfaces the field name, and dmi-api
       * re-throws the engine error out of createOrder, so POST /orders answers non-2xx with the field
       * name in the body. A separate order (unique requisitionId) that never reaches COMPLETED — it
       * lands ERROR in dmi-api — so it does not perturb the loop asserted above. */
      const payload = orderPayload(org.integrationId, {
        patient: { name: 'Rex', sex: sexRefCode, species: speciesRefCode, breed: breedRefCode },
        testCodes: [{ code: 'NOT-A-REAL-ANTECH-CODE' }],
      })

      const response = await org.api.post('/orders', payload)
      console.log(
        `[antech-v3-scenario] rejected-order response -> HTTP ${response.status}: ${response.text.slice(0, 300)}`,
      )

      expect(response.ok).toBe(false)
      /* The field branch names the field: providerErrorMapper emits "<Field> is required by antech: …"
       * (surfaced in dmi-api's `errors[]`) ONLY when it can read the mock's `order.<Field>` ModelState.
       * Its generic fallback — "… failed with <status> status code" — is what appears when the envelope
       * is unreadable, so asserting that did NOT fire is what proves the mock reaches the real branch. */
      expect(response.text).toMatch(/Tests is required by antech/)
      expect(response.text).not.toMatch(/failed with \d+ status code/)
    }, 30_000)
  })

  /* ---- dmi-api#334 guards ----
   *
   * These tests guard the dmi-api#334 fix (dmi-api#384): an order whose `pims:patient:id` is on one
   * side only — here the order's — is completed by its own result. The guard's preconditions run as
   * a plain test in front of it, chained through the describe's own `let`s as the loop's tests are. */
  describe('reconciliation with a pims:patient:id on the order side only (dmi-api#334)', () => {
    /* The PIMS patient id this block's order is placed with — its own, explicitly, rather than
     * orderPayload()'s default, so that the guard states the shape it tests instead of inheriting it
     * from a shared default. */
    const withIdentifierPatientId = `pat-${randomUUID().slice(0, 8)}`
    let withIdentifierOrderId: string
    let withIdentifierRequisitionId: string
    let ordersBefore: number

    it('the orders poll acknowledges an order placed with a pims:patient:id, and dmi-api stores the identifier', async () => {
      /* The setup half of the guard below, kept as a test of its own so that a red names which half
       * broke. A red here means a precondition has gone — the orders poll stopped acknowledging, or
       * dmi-api stopped storing the identifier — and without it the guard could pass without
       * exercising the fix. A red below means the fix itself has regressed.
       *
       * Two preconditions. First, the order really carries a `pims:patient:id`: the guard is about
       * an identifier present on the order's side only, so the stored order must hold it, and the
       * provider must have been sent it as the PetID it echoes back on the result.
       *
       * Second, the results channel must be the ONLY route to COMPLETED, or the guard's status
       * assertion proves nothing. Seeding a result also flips the mock's order status to completed,
       * and an order the orders poll has not yet acknowledged is still on that feed — so a result
       * seeded before the poll's first tick lets the orders channel complete the order, past the
       * matching guard the test below is about (observed before the fix: COMPLETED within one tick,
       * while the result was still filed under a new order). So the orders poll must see and
       * acknowledge the order at SUBMITTED first; after that the mock never offers it on the orders
       * feed again. */
      const payload = orderPayload(org.integrationId, { testCodes: [{ code: serviceCode }] })
      /* The ref codes and the identifier are MERGED into the default patient rather than passed as a
       * `patient:` override, the way the idexx scenario's refMappedOrderPayload does it. */
      payload.patient = {
        ...(payload.patient as Record<string, unknown>),
        sex: sexRefCode,
        species: speciesRefCode,
        breed: breedRefCode,
        identifier: [{ system: 'pims:patient:id', value: withIdentifierPatientId }],
      }
      withIdentifierRequisitionId = payload.requisitionId as string

      const created = expectOk<{ id: string }>(
        await org.api.post('/orders', payload),
        'place an antech order whose patient carries a pims:patient:id',
      )
      withIdentifierOrderId = created.id

      const stored = expectOk<{ patient: { identifier: Array<{ system: string, value: string }> } }>(
        await org.api.get(`/orders/${withIdentifierOrderId}`),
        'read the stored order',
      )
      expect(stored.patient.identifier).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ system: 'pims:patient:id', value: withIdentifierPatientId }),
        ]),
      )

      const acked = await pollUntil(
        async () => expectOk<{ orderAcked: boolean, petId: string | null }>(
          await mock.get(`/__control__/orders/${withIdentifierRequisitionId}`),
          'read the order from the mock control plane',
        ),
        (order) => order.orderAcked,
        COMPLETION_WAIT_MS,
        2_000,
      )
      expect(acked.petId).toBe(withIdentifierPatientId)
      expect(acked.orderAcked).toBe(true)

      ordersBefore = await countOrdersForOrganization(org.organizationId)
    }, 60_000 + COMPLETION_WAIT_MS + 30_000)

    it('an order placed with a pims:patient:id is completed by its own result, with no duplicate order', async () => {
      /* An order whose patient carries a `pims:patient:id` — what an integrator's PIMS normally
       * sends — is completed by its result like any other: the order reaches COMPLETED, its own
       * report is filled, and the organization holds no more orders after the result than before it.
       *
       * The shape is the point: the identifier is on the ORDER's side only. The integration sends
       * Antech the order's `pims:patient:id` as the PetID and the result echoes it back, but the
       * result mapper tags the echoed id with its own `antech:pet:id` system, so the result carries
       * no `pims:patient:id` while the order dmi-api holds does. Until dmi-api#384, dmi-api's
       * matching guard (ProviderResultUtils.isMatchingOrder) refused a `pims:patient:id` present on
       * one side only: the order stayed SUBMITTED ("Skipping order update ... patient/client
       * mismatch") and its result was filed under a new orphan order (nominal-systems/dmi-api#334).
       * This test guards that fix; the idexx scenario guards the mirror shape, with the identifier
       * on the result's side only.
       *
       * The positive twin is the loop's own order: the same patient WITHOUT the identifier, whose
       * report the same kind of seeded result fills — so a red here alone points at the one-sided
       * identifier, not at the results channel. The order is the one the test above placed and saw
       * acknowledged; nothing after this test reads what it leaves behind. */
      expectOk(
        await mock.post(`/__control__/orders/${withIdentifierRequisitionId}/results`, {}),
        'seed a result at the mock for the order with a pims:patient:id',
      )

      const response = await pollUntil(
        async () => await org.api.get(`/orders/${withIdentifierOrderId}`),
        (r) => r.body?.status === 'COMPLETED',
        COMPLETION_WAIT_MS,
        2_000,
      )
      expect(response.body.status).toBe('COMPLETED')

      /* The result reaches dmi-api as two messages: the one that completes the order, and — sent
       * after it — the one that files the report, which is where a duplicate order would be created.
       * Count only once that second one has run (this order's report is FINAL, or a new order has
       * appeared), so that the first handler alone matching the order cannot pass here on timing. */
      const settled = await pollUntil(
        async () => ({
          orders: await countOrdersForOrganization(org.organizationId),
          reportStatus: (await org.api.get(`/orders/${withIdentifierOrderId}/report`)).body?.status,
        }),
        (state) => state.orders !== ordersBefore || state.reportStatus === 'FINAL',
        30_000,
        1_000,
      )
      expect(settled.reportStatus).toBe('FINAL')
      expect({ newOrdersForTheResult: settled.orders - ordersBefore }).toEqual({ newOrdersForTheResult: 0 })
    }, COMPLETION_WAIT_MS + 30_000 + 30_000)
  })
})
