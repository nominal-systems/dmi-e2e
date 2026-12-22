import { createHash, randomUUID } from 'crypto'
import { ApiClient, ApiResponse, expectOk, Query } from '../src/api-client'
import { appPortInUse, DmiApiScriptRun, runDmiApiScript, runningDmiApi } from '../src/dmi-api'
import { appEnv, env } from '../src/env'
import { clearFailPoints, closeMongo, failInserts } from '../src/mongo'
import { pollUntil, waitForEvents, waitForOrderStatus, waitForReportStatus } from '../src/poll'
import { lookupRefCode } from '../src/refs'
import { adminLogin, orderPayload, OrderPayloadOverrides, seedOrganization, SeededOrg } from '../src/seed'
import {
  assertStackWhole,
  BROKER,
  Disruption,
  DMI_API,
  REDIS,
  redisAnswers,
  repeatableJobsNaming,
  restoreServices,
  serviceFaults,
  sleep,
} from '../src/services'
import { closePool, countOrdersForOrganization, query } from '../src/sql'
import { tripwire } from '../src/tripwire'

/* Full-system gate for IDEXX (HARNESS_FULL_STACK=1, HARNESS_STACK=idexx — the default):
 * dmi-api under a NORMAL NODE_ENV, wired over real MQTT/Bull/HTTP to the REAL
 * `dmi-engine-idexx-integration` container and a VetConnect Plus mock provider (src/idexx-mock). It
 * drives the whole loop as an integrator would — configure the idexx provider pointed at the mock,
 * create an integration, start it, place an order over HTTP, let the mock produce a result, and
 * watch the order->result->report loop close — with every hop real except the provider, which is the
 * mock so the run is deterministic and never touches live IDEXX.
 *
 * The order flows: POST /orders -> dmi-api RPCs `idexx/orders/create` to the integration -> the
 * integration POSTs the order to the mock's /api/v1/order and (autoSubmitOrder) runs the confirmOrder
 * browser handshake against the mock -> dmi-api stores the order with the mock's idexxOrderId as its
 * externalId. Then the integration's Bull results poll hits the mock's /api/v3/results/latest; once a
 * test seeds a result there, the integration maps it and emits `external_results` (-> report) and
 * `external_order_results` (-> order COMPLETED) back to dmi-api, then acks the batch. */

/* The three patient fields dmi-api ref-maps on the way to the provider, as (canonical dmi ref name ->
 * the IDEXX code it must arrive as). idexx maps all three: species and sex to IDEXX's upper-case
 * mnemonics, breed to a breed mnemonic.
 *
 * dmi's canonical codes are opaque UUIDs, so each is looked up BY NAME over `GET /refs/*`
 * (src/refs.ts) and sent as the order's species/sex/breed; what must arrive at the mock is IDEXX's
 * vocabulary, pinned as literals here. Input and expected output are deliberately different values:
 * if the idexx provider_ref rows stopped resolving, mapPatientRefs falls back to forwarding the raw
 * code, the mock — which echoes species/breed/sex and does not validate them — stores the raw code,
 * and the value assertion below goes red naming it, instead of a well-formed order the real provider
 * would reject.
 *
 * Which rows exist is a property of dmi-api's migrations, not of anything synced from the provider —
 * the harness never runs the ref sync. They seed idexx species (CANINE, FELINE, ...), sex codes
 * (Male Sterilized -> MALE_NEUTERED, Female Sterilized -> FEMALE_SPAYED, ...) and ~1,100 dog-breed
 * mappings keyed by the canonical breed's UUID: Labrador Retriever -> LABRADOR_RETRIEVER. */
const SPECIES_REF_NAME = 'Canis familiaris'
const EXPECTED_IDEXX_SPECIES = 'CANINE'
const SEX_REF_NAME = 'Male Sterilized'
const EXPECTED_IDEXX_SEX = 'MALE_NEUTERED'
const BREED_REF_NAME = 'Labrador Retriever'
const EXPECTED_IDEXX_BREED = 'LABRADOR_RETRIEVER'

describe('idexx full-stack (VetConnect Plus mock)', () => {
  let org: SeededOrg
  let admin: ApiClient
  let orderId: string
  let externalId: string
  let requisitionId: string
  let reportId: string
  /* Read from the mock's own /api/v1/ref/tests rather than hard-coded, so the codes the harness
   * orders are by construction ones the provider advertises — and the mock rejects anything else. One
   * in-house code (the loop's order) and one reference-lab code (the device rule's Exclude branch),
   * each picked by its `inHouse` flag rather than by position: the flag is what the integration
   * classifies the order by, so the scenario must not assume which entry is which. */
  let serviceCode: string
  let referenceLabCode: string
  /* The IVLS analyzer serial the mock's clinic owns, read from its device list. */
  let deviceSerial: string
  /* Canonical dmi ref codes for the order's species/sex/breed, resolved by name at setup — see the
   * ref-mapping constants above. */
  let speciesRefCode: string
  let sexRefCode: string
  let breedRefCode: string
  /* Client for the mock's host-facing control plane (/__control__/*, /status). */
  const mock = ApiClient.create(env.idexx.mockBaseUrl)

  /* An order payload whose patient carries the canonical dmi ref codes. The default patient is kept
   * and only its species/sex/breed replaced — NOT a `patient:` override, which would replace the
   * whole default and silently drop its `pims:patient:id` (see orderPayload). The order would still
   * reconcile, but IDEXX would then be sent dmi-api's internal patient id instead of one the
   * scenario chose, so the patient id the integration forwards would no longer be a known value.
   * The dmi-api#334 guard at the bottom of this file places an order without the identifier on
   * purpose. */
  function refMappedOrderPayload (overrides: OrderPayloadOverrides): Record<string, unknown> {
    const payload = orderPayload(org.integrationId, overrides)
    payload.patient = {
      ...(payload.patient as Record<string, unknown>),
      sex: sexRefCode,
      species: speciesRefCode,
      breed: breedRefCode,
    }
    return payload
  }

  beforeAll(async () => {
    /* A fresh container starts clean; reset is only load-bearing for warm reruns (HARNESS_KEEP_UP),
     * where it clears the previous run's seeded orders/results. Harmless on a cold start. */
    await mock.post('/__control__/reset').catch(() => undefined)

    const catalogue = expectOk<{ list: Array<{ code: string, inHouse: boolean }> }>(
      await mock.get('/api/v1/ref/tests'),
      'read the mock orderable-test catalogue',
    )
    const codeWhere = (inHouse: boolean): string => {
      const entry = catalogue.list.find((service) => service.inHouse === inHouse)
      if (entry == null) {
        throw new Error(`the mock catalogue advertises no ${inHouse ? 'in-house' : 'reference-lab'} test code; both halves of the device rule need one`)
      }
      return entry.code
    }
    serviceCode = codeWhere(true)
    referenceLabCode = codeWhere(false)

    /* The loop's ordered test is in-house (the catalogue says so), and since dmi-engine-idexx-integration
     * issue #76 the integration reads that catalogue and REFUSES an in-house order that carries no IVLS
     * device — as live IDEXX would. The order therefore names the analyzer, and the serial comes from
     * the mock's own device list rather than a literal, so the scenario cannot drift from the mock. */
    const devices = expectOk<{ ivlsDeviceList: Array<{ deviceSerialNumber: string }> }>(
      await mock.get('/api/v1/ivls/devices'),
      'read the mock IVLS device list',
    )
    deviceSerial = devices.ivlsDeviceList[0].deviceSerialNumber

    const root = ApiClient.create()
    /* Quickstart bootstrap: org -> idexx provider config whose orderingBaseUrl/resultBaseUrl point at
     * the mock's compose-network URL, carrying the (dummy) PIMS headers -> integration carrying the
     * (dummy) idexx username/password/locale. POST /integrations returns 201 without any engine RPC;
     * it leaves the integration status NEW and does NOT schedule polling. */
    org = await seedOrganization(root, 'idexx', {
      providerId: 'idexx',
      configuration: {
        orderingBaseUrl: env.idexx.orderingBaseUrl,
        resultBaseUrl: env.idexx.resultBaseUrl,
        'X-Pims-Id': env.idexx.pimsId,
        'X-Pims-Version': env.idexx.pimsVersion,
      },
      integrationOptions: {
        username: env.idexx.username,
        password: env.idexx.password,
        locale: env.idexx.locale,
      },
    })

    /* Resolve the canonical ref codes the order will carry, over HTTP with the org's own API key —
     * the same route an integrator would use to discover them (src/refs.ts). */
    speciesRefCode = await lookupRefCode(org.api, 'species', SPECIES_REF_NAME)
    sexRefCode = await lookupRefCode(org.api, 'sexes', SEX_REF_NAME)
    breedRefCode = await lookupRefCode(org.api, 'breeds', BREED_REF_NAME)

    /* Start the integration so it schedules its Bull results/orders polling. dmi-api's admin start
     * emits `idexx/integration/create` to the engine, which the integration handles by adding the
     * repeatable jobs, then flips the integration to RUNNING (a clean 201). We log the outcome but
     * tolerate a non-2xx here rather than asserting it — the real proof that polling started is the
     * result flow closing the loop below. */
    admin = await adminLogin(root)
    const startResponse = await admin.post(`/admin/integrations/${org.integrationId}/start`)
    console.log(
      `[idexx-scenario] integration start -> HTTP ${startResponse.status}: ${startResponse.text.slice(0, 200)}`,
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

    it('the VetConnect Plus mock is reachable', async () => {
      const response = await mock.get('/status')

      expect(response.status).toBe(200)
      expect(response.body.status).toBe('ok')
      expect(response.body.service).toBe('idexx-mock')
    })

    it('the quickstart bootstrap completed (org, idexx provider config, integration)', () => {
      expect(org.organizationId).toBeTruthy()
      expect(org.providerConfigurationId).toBeTruthy()
      expect(org.integrationId).toBeTruthy()
    })

    /* Guards the mapping assertions below against passing for the wrong reason: the codes the order
     * is placed with must resolve, and must not already BE the IDEXX codes — otherwise "the IDEXX
     * code arrived" would hold with the mapping switched off. */
    it('the dmi refs the order will be placed with resolve, and are not already the IDEXX codes', () => {
      expect(speciesRefCode).toBeTruthy()
      expect(sexRefCode).toBeTruthy()
      expect(breedRefCode).toBeTruthy()
      expect(speciesRefCode).not.toBe(EXPECTED_IDEXX_SPECIES)
      expect(sexRefCode).not.toBe(EXPECTED_IDEXX_SEX)
      expect(breedRefCode).not.toBe(EXPECTED_IDEXX_BREED)
    })
  })

  describe('an order round-trips through the real integration and the mock, and the loop closes', () => {
    it('POST /orders creates the order via the real idexx integration (externalId assigned)', async () => {
      /* `devices` is dmi-api's list of device serial numbers; the integration maps each to an IDEXX
       * `ivls` entry, and its device rule (see beforeAll) requires one for an in-house code.
       *
       * species/sex/breed are canonical dmi ref codes, NOT IDEXX codes: dmi-api maps all three to
       * the IDEXX vocabulary on the way to the engine, and a test below asserts the mapped values
       * arrived. */
      const payload = refMappedOrderPayload({
        testCodes: [{ code: serviceCode }],
        devices: [deviceSerial],
      })
      requisitionId = payload.requisitionId as string

      /* autoSubmitOrder=true drives the integration's confirmOrder browser handshake against the
       * mock after create. dmi-api sends this as an RPC and awaits the integration's reply, so a
       * created order (not a 5xx) confirms the create RPC round-tripped end to end. */
      const created = expectOk<{ id: string, externalId: string, status: string }>(
        await org.api.post('/orders', payload, { autoSubmitOrder: true }),
        'place idexx order',
      )
      orderId = created.id
      externalId = created.externalId

      expect(orderId).toBeTruthy()
      /* externalId is the mock's idexxOrderId; it is the key dmi-api later correlates results on. */
      expect(externalId).toBeTruthy()
    }, 30_000)

    it('the mock received the order and the confirmOrder handshake submitted it', async () => {
      /* Proves the fiddly confirmOrder flow works against the REAL integration: create-order -> follow
       * the mock's uiURL -> harvest the cookie -> XHR PUT. The mock flips the order to SUBMITTED only
       * on that PUT. (If confirmOrder ever regressed, the integration swallows the error and the order
       * would still be created — so this is asserted separately from loop closure below.) */
      const received = expectOk<{
        status: string
        corporateRequisitionId: string
        tests: string[]
        ivls: string[]
      }>(
        await mock.get(`/__control__/orders/${requisitionId}`),
        'read order from mock control plane',
      )

      expect(received.corporateRequisitionId).toBe(requisitionId)
      expect(received.status).toBe('SUBMITTED')
      /* The ordered test survived the mapping into IDEXX's dialect. The mock rejects an order whose
       * codes are outside its catalogue, so this also pins that the integration forwards them. */
      expect(received.tests).toEqual([serviceCode])
      /* The device dmi-api was given is the device the provider received: the integration's include
       * branch kept it and mapped the serial into IDEXX's `ivls` shape. A dropped or renamed device is
       * already a 400 at placement (the mock refuses a device-less in-house order); this pins the
       * value that got through. */
      expect(received.ivls).toEqual([deviceSerial])
    })

    it('the mock received the order with the REF-MAPPED species, breed and sex, not the raw dmi codes', async () => {
      const received = expectOk<{ speciesCode: string, breedCode: string, genderCode: string }>(
        await mock.get(`/__control__/orders/${requisitionId}`),
        'read order from mock control plane',
      )

      /* THE POINT OF THIS TEST. species, breed and sex are the only order fields dmi-api transforms
       * on the way to the provider, and they must arrive in IDEXX's vocabulary. Asserting the exact
       * mapped values is what makes a silently broken ref mapping fail here, naming the raw code
       * that got through, instead of producing a well-formed order the real provider would reject.
       * The mock echoes these and never validates them, so this assertion is the only thing between
       * a mapping regression and a green run. */
      expect(received.speciesCode).toBe(EXPECTED_IDEXX_SPECIES)
      expect(received.breedCode).toBe(EXPECTED_IDEXX_BREED)
      expect(received.genderCode).toBe(EXPECTED_IDEXX_SEX)
    })

    it('seeding a result at the mock closes the loop: the order reaches COMPLETED', async () => {
      /* Deterministic completion: the mock holds no results until a test seeds one. Seed a synthetic
       * COMPLETE result for this order; the integration's results poll (every few seconds) then maps
       * it and pushes it back to dmi-api. */
      expectOk(
        await mock.post(`/__control__/orders/${requisitionId}/results`, {}),
        'seed a result at the mock',
      )

      const response = await pollUntil(
        async () => await org.api.get(`/orders/${orderId}`),
        (r) => r.body?.status === 'COMPLETED',
        90_000,
        2_000,
      )

      expect(response.body.status).toBe('COMPLETED')
    }, 100_000)

    it('a report with test results is readable over HTTP', async () => {
      /* COMPLETED above does not mean the report is filed: dmi-api handles the order's message and the
       * report's independently (src/poll.ts). Read in between, the report was still REGISTERED
       * (dmi-e2e#54), so wait for FINAL; the read below then has it. */
      await waitForReportStatus(org.api, orderId, 'FINAL')
      const report = expectOk<{
        id: string
        status: string
        testResultsSet: Array<{
          code: string
          observations: Array<{
            code: string
            valueQuantity?: { value: number, units?: string }
            referenceRange?: unknown[]
            interpretation?: unknown
          }>
        }>
      }>(await org.api.get(`/orders/${orderId}/report`), 'read order report')
      reportId = report.id

      /* Exactly FINAL: the single seeded result is COMPLETE, so this is deterministic, and
       * accepting PARTIAL as well would hide a downgrade. */
      expect(report.status).toBe('FINAL')
      expect(Array.isArray(report.testResultsSet)).toBe(true)
      expect(report.testResultsSet.length).toBeGreaterThan(0)

      /* Flatten the panel to its observations and assert the seeded analytes survived the whole
       * mapping chain (mock -> integration IdexxResultMapper -> dmi-api Observation). */
      const observations = report.testResultsSet.flatMap((testResult) => testResult.observations ?? [])
      expect(observations.length).toBeGreaterThan(0)

      /* The WHOLE seeded analyte set, so a dropped observation fails rather than being ignored. */
      expect(observations.map((observation) => observation.code).sort()).toEqual(['CREA', 'GLU'])

      /* Glucose was seeded NUMERIC, out-of-range-high, with a reference range. */
      const glucose = observations.find((observation) => observation.code === 'GLU')
      expect(glucose).toBeDefined()
      expect(glucose?.valueQuantity?.value).toBe(150)
      expect(glucose?.valueQuantity?.units).toBe('mg/dL')
      /* Bounds, not merely presence: the mapper emits a range entry for any low/high pair, so the
       * numbers can drift silently while `length > 0` stays true. */
      expect(glucose?.referenceRange).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'NORMAL', low: 74, high: 143 }),
        ]),
      )
      /* The interpretation CODE, not merely its presence: `toBeDefined()` was as true of LOW as of
       * HIGH. dmi-api persists the wire value, so this is 'H' (not 'HIGH'). */
      expect(glucose?.interpretation).toMatchObject({ code: 'H' })

      /* Creatinine was seeded in range: it must carry its value and NO interpretation. */
      const creatinine = observations.find((observation) => observation.code === 'CREA')
      expect(creatinine?.valueQuantity?.value).toBe(1.2)
      expect(creatinine?.valueQuantity?.units).toBe('mg/dL')
      /* dmi-api deletes the interpretation when the item is in range; it serialises as null. */
      expect(creatinine?.interpretation ?? null).toBeNull()
    })

    it('Mongo events show the order and report lifecycle', async () => {
      /* A FINAL report does not mean its report:updated is written yet (src/poll.ts), so wait for the
       * whole lifecycle rather than read the stream once. The order:updated waited for is the one that
       * moves the order to COMPLETED: placing the order writes an order:updated too, so a bare
       * `order:updated` would hold before any result exists. */
      const lifecycle = ['order:created', { type: 'order:updated', status: 'COMPLETED' }, 'report:created', 'report:updated']
      const events = await waitForEvents(org.api, { orderId, reportId }, lifecycle)

      expect([...new Set(events.map((event) => event.type))]).toEqual(
        expect.arrayContaining(['order:created', 'order:updated', 'report:created', 'report:updated']),
      )
    })
  })

  describe('an operator republishes a report (nominal-systems/dmi-api#388)', () => {
    /* `POST /admin/reports/:id/republish` publishes the report as it now stands as a new
     * `report:updated` event, for a PIMS that lost the first one, and answers with that event. It
     * refuses a report with no results yet (every order gets an empty one when it is created, and
     * production never emits one), and a `sourceEventId` that is another report's event. */
    interface ReportWithResults {
      status?: string
      testResultsSet?: Array<{
        code: string
        observations?: Array<{ code: string, valueQuantity?: { value?: number, units?: string }, valueString?: string }>
      }>
    }
    /* Each observation as `test/code value units`, sorted: what a PIMS reads off the report. */
    const resultsOf = (report: ReportWithResults | undefined): string[] =>
      (report?.testResultsSet ?? [])
        .flatMap((result) => (result.observations ?? []).map((observation) =>
          [`${result.code}/${observation.code}`, observation.valueQuantity?.value ?? observation.valueString, observation.valueQuantity?.units]
            .filter((part) => part != null)
            .join(' ')))
        .sort()

    it('a report with results is republished as a new report:updated event the PIMS can read', async () => {
      const republished = await admin.post(`/admin/reports/${reportId}/republish`, {})
      expect(republished.status).toBe(201)
      const answer = republished.body as { eventId: string, seq: number, type: string }
      expect(answer.type).toBe('report:updated')

      /* The organization's own event stream carries it, for this report, at the seq it answered. */
      const events = expectOk<{ data: Array<{ _id: string, seq: number, type: string, data?: { reportId?: string, report?: ReportWithResults } }> }>(
        await org.api.get('/events', { start_seq: answer.seq - 1, limit: 10 }),
        'read the event stream from the republished event on',
      ).data
      const event = events.find((candidate) => candidate.seq === answer.seq)
      expect({ id: event?._id, type: event?.type, reportId: event?.data?.reportId }).toEqual({
        id: answer.eventId,
        type: 'report:updated',
        reportId,
      })

      /* And it carries the report as it now stands: its status and results as the report's own route
       * reads them, so an event published with no results, or from an older copy of the report,
       * does not pass. */
      const stored = expectOk<ReportWithResults>(await org.api.get(`/orders/${orderId}/report`), 'read the report')
      expect(resultsOf(stored).length).toBeGreaterThan(0)
      expect({ status: event?.data?.report?.status, results: resultsOf(event?.data?.report) }).toEqual({
        status: stored.status,
        results: resultsOf(stored),
      })
    }, 30_000)

    it('a report with no results is refused with 409, and another report\'s event as the source with 400 where its own is accepted', async () => {
      const created = expectOk<{ id: string }>(
        await org.api.post('/orders', refMappedOrderPayload({ testCodes: [{ code: referenceLabCode }] }), { autoSubmitOrder: true }),
        'place an order that will get no result',
      )
      const emptyReport = expectOk<{ id: string }>(
        await org.api.get(`/orders/${created.id}/report`),
        'read the empty report',
      )
      const noResults = await admin.post(`/admin/reports/${emptyReport.id}/republish`, {})
      expect({ status: noResults.status, message: noResults.body?.message }).toEqual({
        status: 409,
        message: `Report '${emptyReport.id}' has no results yet`,
      })

      /* The empty report's own `report:created`, offered as the source of the loop's report. */
      const events = expectOk<{ data: Array<{ _id: string, type: string, data?: { reportId?: string } }> }>(
        await org.api.get('/events', { start_seq: 0, limit: 1000 }),
        'list events',
      ).data

      /* The report's own event as the source is accepted, so the 400 below is about whose event it is. */
      const ownEvent = events.find((event) => event.type === 'report:updated' && event.data?.reportId === reportId)
      expect(ownEvent).toBeDefined()
      const ownSource = await admin.post(`/admin/reports/${reportId}/republish`, { sourceEventId: ownEvent?._id })
      expect({ status: ownSource.status, type: ownSource.body?.type }).toEqual({ status: 201, type: 'report:updated' })

      const otherReportsEvent = events.find((event) => event.type === 'report:created' && event.data?.reportId === emptyReport.id)
      expect(otherReportsEvent).toBeDefined()
      const wrongSource = await admin.post(`/admin/reports/${reportId}/republish`, { sourceEventId: otherReportsEvent?._id })
      expect({ status: wrongSource.status, message: wrongSource.body?.message }).toEqual({
        status: 400,
        message: `Event '${otherReportsEvent?._id}' belongs to another report`,
      })
    }, 30_000)
  })

  describe('the device rule, Exclude branch: a reference-lab-only order reaches the provider without a device', () => {
    /* The loop above executes the rule's Include half (an in-house order must carry a device), and
     * there the mock enforces the provider's side too. This is the OTHER half: the integration reads the
     * catalogue, classifies an all-reference-lab order as Exclude, and STRIPS whatever devices the
     * PIMS sent before placement. Nothing enforces that half at the mock — whether live IDEXX would
     * even object to a device on a reference-lab order has never been probed, so a mock refusal would
     * be invention — which makes this assertion the only detector of the branch being skipped: by a
     * regression, or by someone flipping the integration's IDEXX_DEVICE_RULE_ENABLED kill switch off.
     *
     * So the order DELIBERATELY sends the device (input ≠ expected output, the same falsifiability
     * pattern as the ref-mapping test) and pins that none arrived. Placement-scoped: no result is
     * seeded — the mock stamps every result with an IVLS run summary, which a reference-lab result
     * would not carry — and it is a separate order (its own requisitionId), so it does not perturb
     * the loop asserted above. */
    let referenceLabRequisitionId: string

    it('POST /orders with a reference-lab code AND a device is accepted', async () => {
      const payload = refMappedOrderPayload({
        testCodes: [{ code: referenceLabCode }],
        devices: [deviceSerial],
      })
      referenceLabRequisitionId = payload.requisitionId as string

      const created = expectOk<{ id: string, externalId: string }>(
        await org.api.post('/orders', payload, { autoSubmitOrder: true }),
        'place idexx reference-lab order',
      )

      expect(created.id).toBeTruthy()
      expect(created.externalId).toBeTruthy()
    }, 30_000)

    it('the mock received the reference-lab test and NO device: the integration stripped the one it was given', async () => {
      const received = expectOk<{ status: string, tests: string[], ivls: string[] }>(
        await mock.get(`/__control__/orders/${referenceLabRequisitionId}`),
        'read reference-lab order from mock control plane',
      )

      expect(received.status).toBe('SUBMITTED')
      expect(received.tests).toEqual([referenceLabCode])
      /* THE POINT OF THIS TEST: the device dmi-api was given must NOT reach the provider. `[]`, not
       * "falsy": a mock that fabricated a device here, or an integration that forwarded the one it
       * should have dropped, both fail naming the serial. */
      expect(received.ivls).toEqual([])
    })
  })

  describe("a refused order surfaces the provider's error, not a generic fallback", () => {
    /* The happy path never touches the integration's error path. The mock answers a refused order
     * the way the live endpoint does — an INVALID_ORDER entry, then the field-level entries under
     * IDEXX's own codes — and the integration's providerErrorMapper reads that envelope's
     * `errorCode`/`message`/`index` and renders each entry into dmi-api's `errors[]`. These two tests
     * are what make the envelope's codes and shape non-decorative: renaming a code goes red here and
     * nowhere else. */

    it('an order for a code outside the catalogue is refused end to end, naming the code', async () => {
      /* An unknown code takes the device rule's Passthrough branch (the integration forwards whatever
       * devices the PIMS sent), reaches the mock, and is refused there as INVALID_LAB_SERVICE_ID with
       * the code in the message — the one refusal dmi-api cannot intercept first, since it does not
       * know the provider's catalogue. A separate order (its own requisitionId) that lands ERROR in
       * dmi-api, so it does not perturb the loop asserted above. */
      const payload = refMappedOrderPayload({
        testCodes: [{ code: 'NOT-A-REAL-IDEXX-CODE' }],
        devices: [deviceSerial],
      })

      const response = await org.api.post('/orders', payload, { autoSubmitOrder: true })
      console.log(
        `[idexx-scenario] refused-order response -> HTTP ${response.status}: ${response.text.slice(0, 300)}`,
      )

      expect(response.ok).toBe(false)
      /* The provider's code and the mock's message both reach dmi-api's errors[], which proves the
       * mapper read the envelope. Its fallback must NOT fire: "… failed with <status> status code"
       * appears when the envelope is unreadable. */
      expect(response.text).toMatch(/INVALID_LAB_SERVICE_ID/)
      expect(response.text).toMatch(/NOT-A-REAL-IDEXX-CODE/)
      expect(response.text).not.toMatch(/failed with \d+ status code/)
      /* And each entry is worded from its code's family: an INVALID_* code is a value the provider
       * refused, not a missing one. The field-level entry carries `index` (the offending test's
       * position), which the mapper used to read as "required" — telling the operator that a test code
       * they supplied was missing (dmi-engine-idexx-integration#85); it is reported as a position. The
       * whole array, so an entry the mapper drops goes red too, not only a mislabelled one. */
      expect(response.body.errors).toEqual([
        'INVALID_ORDER is invalid for idexx: Invalid order, see data for field level details',
        'INVALID_LAB_SERVICE_ID is invalid for idexx (index 0): unknown test code(s): NOT-A-REAL-IDEXX-CODE',
      ])
    }, 30_000)

    it("the mock refuses an empty order with IDEXX's per-field codes, under its INVALID_ORDER entry", async () => {
      /* Driven at the mock's provider-facing API directly, the way the tests above read its catalogue
       * and device list: dmi-api validates every required field itself before an order reaches the
       * engine, so no path through the stack can make the integration send an empty order — these
       * refusals exist for an integration that drops a field it was given. This pins the vocabulary
       * and shape they would surface with, so a drift from the provider's codes is visible somewhere. */
      const response = await mock.post('/api/v1/order', {})

      expect(response.status).toBe(400)
      const errors = response.body.errors as Array<{ errorCode: string, index?: number }>
      expect(errors.map((error) => error.errorCode)).toEqual([
        'INVALID_ORDER',
        'MISSING_PATIENT',
        'MISSING_VETERINARIAN',
        'MISSING_TESTS',
      ])
    })
  })

  describe('a device lookup reports what failed, not a 404 (dmi-api#364)', () => {
    /* `GET /providers/idexx/devices` is how a PIMS lists the clinic's IVLS analyzers: dmi-api RPCs
     * `idexx/devices/list`, and the integration GETs the provider's /api/v1/ivls/devices and maps
     * each entry. The first test proves that path is live, so the failure after it is the provider's
     * and not a route that never worked. */
    it("GET /providers/idexx/devices lists the clinic's analyzer through the real integration", async () => {
      const response = await org.api.get(`/providers/idexx/devices?integrationId=${org.integrationId}`)

      expect(response.status).toBe(200)
      /* In dmi's device shape, not IDEXX's (`deviceSerialNumber`, `displayName`, `vcpActivatedStatus`):
       * the integration's device mapper ran. Its status enum spells ACTIVE as IDEXX does. */
      expect(response.body).toEqual([
        { serialNumber: deviceSerial, status: 'ACTIVE', name: 'VetLab Station (mock)' },
      ])
    }, 30_000)

    /* Regression guard (dmi-api#364): dmi-api wrapped every failure of the devices round trip in a
     * 404, so a provider failing looked like a clinic with no analyzers, and alerting that counts 5xx
     * saw nothing. The mock fails one lookup with IDEXX's 500 envelope; the integration replies with
     * its ProviderError; dmi-api must answer 502 and say who failed, with what status and why. */
    it("a provider failure is a 502 naming IDEXX, its status and its error", async () => {
      expectOk(
        await mock.post('/__control__/scenarios', {
          key: 'ivlsDevices',
          status: 500,
          body: { errors: [{ errorCode: 'UNKNOWN_ERROR', message: 'device registry unavailable' }] },
          once: true,
        }),
        'inject a failed device lookup at the mock',
      )

      const response = await org.api.get(`/providers/idexx/devices?integrationId=${org.integrationId}`)
      console.log(
        `[idexx-scenario] failed device lookup -> HTTP ${response.status}: ${response.text.slice(0, 300)}`,
      )

      expect(response.status).toBe(502)
      expect(response.body.message).toBe(
        'The provider idexx failed to list devices with status 500: UNKNOWN_ERROR error in idexx: device registry unavailable',
      )
    }, 30_000)

    /* The engine failing rather than the provider: a 200 without `ivlsDeviceList` breaks the
     * integration's mapper, the handler throws a plain TypeError, and Nest replies with its generic
     * `{ status: 'error', message: 'Internal server error' }` — the shape an engine crash has on the
     * wire (the zoetis device mapper fails this way on a single-test device). It must be a 502 too. */
    it('an engine that fails on the provider\'s answer is a 502 naming the engine', async () => {
      expectOk(
        await mock.post('/__control__/scenarios', { key: 'ivlsDevices', status: 200, body: {}, once: true }),
        'inject a device list the integration cannot map',
      )

      const response = await org.api.get(`/providers/idexx/devices?integrationId=${org.integrationId}`)

      expect(response.status).toBe(502)
      expect(response.body.message).toBe('The engine failed to list devices: Internal server error')
    }, 30_000)
  })

  describe('the audit trail of IDEXX calls: a refused write, and the capped count (nominal-systems/dmi-api#332, #408)', () => {
    /* Every IDEXX call the integration does not filter is stored by dmi-api in
     * `external_requests_v3`, and a device lookup is one such call: the integration does not cache
     * the device list, so each lookup is one record. dmi-api writes a record when the engine's copy
     * of the call reaches it, after the call has been answered, and does not wait for the write; a
     * record of the device lookups above can land late. So these tests look up through an
     * integration of their own, made here and never started, so that it polls nothing: the records
     * they read are theirs alone. Each test reads the records made since it started. */
    const DEVICES_PATH = '/api/v1/ivls/devices'
    let auditIntegrationId: string

    beforeAll(async () => {
      const practice = expectOk<{ id: string }>(
        await org.api.post('/practices', { name: `practice-audit-${randomUUID().slice(0, 8)}` }),
        'create a practice for the audit tests',
      )
      auditIntegrationId = expectOk<{ id: string }>(
        await org.api.post('/integrations', {
          practiceId: practice.id,
          providerConfigurationId: org.providerConfigurationId,
          integrationOptions: { username: env.idexx.username, password: env.idexx.password, locale: env.idexx.locale },
        }),
        'create an integration of their own for the audit tests',
      ).id
    }, 30_000)

    afterAll(async () => {
      /* A test that fails midway must not leave inserts failing: disarm before closing. */
      try {
        await clearFailPoints()
      } finally {
        await closeMongo()
      }
    })

    async function recordsSince (since: Date): Promise<{ total: number, totalCapped: boolean, data: Array<{ _id: string, url: string, status: number }> }> {
      return expectOk<{ total: number, totalCapped: boolean, data: Array<{ _id: string, url: string, status: number }> }>(
        await admin.get('/admin/external-requests', {
          providers: 'idexx',
          integrationId: auditIntegrationId,
          startDate: since.toISOString(),
          page: 1,
          limit: 200,
        }),
        'read the idexx audit trail',
      )
    }

    async function lookUpDevices (): Promise<void> {
      expectOk(await org.api.get(`/providers/idexx/devices?integrationId=${auditIntegrationId}`), 'look up the devices')
    }

    it('a record the database refuses once is stored again without its body, so the call is still recorded (nominal-systems/dmi-api#332)', async () => {
      /* One refused insert into `external_requests_v3` (the Mongo failpoint, scoped to that
       * collection, the throttling code Cosmos answers with). dmi-api logs the failure and stores the
       * record again without its body. Before #332 it read the error's name, which no longer matched
       * what the driver throws, and dropped the record with no trace. The refusal goes to the first
       * insert after the arming, whichever integration's: a late record of the loop's own can take
       * it, and this test's record is then stored with its body. So it arms again, up to three
       * times, until the refusal was its own. */
      let outcome: { refused: number, recorded: number, status?: unknown, hasBody?: boolean } = { refused: 0, recorded: 0 }
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        /* The records of an attempt before have all been read, so they are older than this. */
        const since = new Date()
        await failInserts('external_requests_v3', 1)
        let refused = 0
        let records: Array<{ _id: string, url: string, status: number }> = []
        try {
          await lookUpDevices()
          records = await pollUntil(
            async () => (await recordsSince(since)).data.filter((record) => record.url.includes(DEVICES_PATH)),
            (found) => found.length > 0,
            10_000,
            500,
          )
        } finally {
          refused = await clearFailPoints()
        }
        const record = records.length === 1
          ? expectOk<Record<string, unknown>>(await admin.get(`/admin/external-requests/${records[0]._id}`), 'read the record by its id')
          : undefined
        outcome = { refused, recorded: records.length, status: record?.status, hasBody: record != null && 'body' in record }
        if (!(refused === 1 && outcome.hasBody === true)) break
        console.log(`[idexx-scenario] attempt ${attempt}: the refused write was another record's; arming again`)
      }
      expect(outcome).toEqual({ refused: 1, recorded: 1, status: 200, hasBody: false })
    }, 60_000)

    it('up to 1,000 matching records the total is exact; past 1,000 it stops at 1,000 and says it is capped (nominal-systems/dmi-api#408)', async () => {
      /* An exact count reads every matching record, which over a busy day exhausted the database's
       * throughput, so the count stops one past 1,000 and the answer says so. The records are made
       * here: 1,001 device lookups, in batches, since nothing in the harness writes audit records
       * by itself. The exact 1,000 needs the window to hold this test's records alone: the
       * integration is the audit tests' own, and the test before this one read each record it made. */
      const since = new Date()
      for (let i = 0; i < 5; i += 1) await lookUpDevices()
      const few = await pollUntil(
        async () => await recordsSince(since),
        (now) => now.data.filter((record) => record.url.includes(DEVICES_PATH)).length >= 5,
        10_000,
        500,
      )
      expect({ exact: few.total === few.data.length, atLeastFive: few.total >= 5, totalCapped: few.totalCapped }).toEqual({
        exact: true,
        atLeastFive: true,
        totalCapped: false,
      })

      /* To 1,000 exactly, the most an exact count reports; the next one is past it. */
      const startedAt = Date.now()
      const BATCH = 25
      for (let made = 5; made < 1_000; made += BATCH) {
        await Promise.all(Array.from({ length: Math.min(BATCH, 1_000 - made) }, async () => await lookUpDevices()))
      }
      console.log(`[idexx-scenario] 995 more device lookups took ${Date.now() - startedAt} ms`)
      const atTheCap = await pollUntil(
        async () => await recordsSince(since),
        (now) => now.total >= 1_000,
        30_000,
        1_000,
      )
      expect({ total: atTheCap.total, totalCapped: atTheCap.totalCapped }).toEqual({ total: 1_000, totalCapped: false })

      await lookUpDevices()
      const pastIt = await pollUntil(
        async () => await recordsSince(since),
        (now) => now.totalCapped,
        10_000,
        500,
      )
      expect({ total: pastIt.total, totalCapped: pastIt.totalCapped, page: pastIt.data.length }).toEqual({
        total: 1_000,
        totalCapped: true,
        page: 200,
      })
    }, 180_000)
  })

  describe('a 401 from IDEXX ends that poll, and the next poll runs (dmi-engine-idexx-integration#84)', () => {
    /* Before #84 a refused poll was asked twice more, five and then ten seconds later, as any failed
     * poll is. A 401 or 403 cannot be cured by asking again, so since #84 a poll refused with one ends
     * there; the polls go on, and the next tick asks again. The mock's standing 401 on the results poll counts the
     * calls it answers, and its disarm reports the count. */
    it('a standing 401 on the results poll is met once per tick, not three times, and the poll after it is answered', async () => {
      const pollMs = Number(process.env.HARNESS_IDEXX_POLL_MS || 3_000)
      const WINDOW_MS = pollMs * 8
      expectOk(
        await mock.post('/__control__/scenarios', {
          key: 'resultsLatest',
          status: 401,
          body: { errors: [{ errorCode: 'UNAUTHORIZED', message: 'invalid credentials' }] },
        }),
        'arm a standing 401 on the results poll',
      )
      let disarmed: { scenario: { hits: number } | null } = { scenario: null }
      try {
        await sleep(WINDOW_MS)
      } finally {
        disarmed = expectOk<{ scenario: { hits: number } | null }>(
          await mock.delete('/__control__/scenarios/resultsLatest'),
          'disarm the results poll\'s 401',
        )
      }
      /* One call per tick, and a tick may straddle each end of the window. Three attempts per tick
       * would be about twice that by the end of it. */
      const ticks = Math.ceil(WINDOW_MS / pollMs)
      const hits = disarmed.scenario?.hits ?? 0
      console.log(`[idexx-scenario] a standing 401 on the results poll answered ${hits} calls in ${WINDOW_MS} ms (${ticks} ticks)`)
      expect({ hits, polled: hits >= 3, oncePerTick: hits <= ticks + 2 }).toEqual({ hits, polled: true, oncePerTick: true })

      /* The next poll runs and is answered: a one-shot empty answer, armed now, is taken. Disarmed in
       * the `finally` if it never is. */
      expectOk(
        await mock.post('/__control__/scenarios', {
          key: 'resultsLatest',
          status: 200,
          body: { count: 0, hasMoreResults: false, results: [], timestamp: new Date().toISOString() },
          once: true,
        }),
        'arm a one-shot empty answer on the next results poll',
      )
      let stillArmed: unknown
      try {
        stillArmed = (await pollUntil(
          async () => expectOk<{ scenarios: Record<string, unknown> }>(await mock.get('/__control__/scenarios'), 'list what is armed'),
          (now) => now.scenarios.resultsLatest === undefined,
          pollMs * 4,
          250,
        )).scenarios.resultsLatest
      } finally {
        await mock.delete('/__control__/scenarios/resultsLatest').catch(() => undefined)
      }
      expect({ nextPollAnswered: stillArmed === undefined }).toEqual({ nextPollAnswered: true })
    }, 60_000)
  })

  /* ---- dmi-api#334 guards ----
   *
   * These tests guard the dmi-api#334 fix (dmi-api#384): an order whose `pims:patient:id` is on one
   * side only — here the result's — is completed by its own result. The guard's precondition runs as
   * a plain test in front of it, chained through the describe's own `let`s as the loop's tests are. */
  describe('reconciliation with a pims:patient:id on the result side only (dmi-api#334)', () => {
    let noIdentifierOrderId: string
    let ordersBefore: number

    it('the result for an order placed without a pims:patient:id echoes a patient id the stored order does not carry', async () => {
      /* The setup half of the guard below, kept as a test of its own so that a red names which half
       * broke. A red here means the asymmetry the guard depends on has gone — and without it the
       * guard would pass without exercising the fix, since an order and a result with no patient id
       * on either side reconcile anyway. A red below means the fix itself has regressed.
       *
       * The asymmetry, asserted from both ends: the order dmi-api stores carries no `pims:patient:id`,
       * while the result the provider returns for it carries a patient id — dmi-api's own internal
       * patient id, which the integration sent IDEXX in place of the missing identifier, and which the
       * integration's result mapper reports back as the result's `pims:patient:id`. */
      const payload = orderPayload(org.integrationId, {
        /* A `patient:` override replaces the default patient WHOLE, identifier included — the very
         * thing refMappedOrderPayload exists to avoid, and here the point of the test. */
        patient: { name: 'Bramble', sex: sexRefCode, species: speciesRefCode, breed: breedRefCode },
        testCodes: [{ code: serviceCode }],
        devices: [deviceSerial],
      })
      const noIdentifierRequisitionId = payload.requisitionId as string

      const created = expectOk<{ id: string }>(
        await org.api.post('/orders', payload, { autoSubmitOrder: true }),
        'place an idexx order whose patient carries no identifier',
      )
      noIdentifierOrderId = created.id

      const stored = expectOk<{ patient: { id: string, identifier: Array<{ system: string, value: string }> } }>(
        await org.api.get(`/orders/${noIdentifierOrderId}`),
        'read the stored order',
      )
      ordersBefore = await countOrdersForOrganization(org.organizationId)

      const seeded = expectOk<{ result: { patient: { patientId: string } } }>(
        await mock.post(`/__control__/orders/${noIdentifierRequisitionId}/results`, {}),
        'seed a result at the mock for the order without an identifier',
      )

      /* The order's side: no `pims:patient:id`. */
      expect(stored.patient.identifier.filter((identifier) => identifier.system === 'pims:patient:id')).toEqual([])
      /* The result's side: a patient id, and specifically dmi-api's internal one (a UUID). */
      expect(stored.patient.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      expect(seeded.result.patient.patientId).toBe(stored.patient.id)
    }, 60_000)

    it('an order placed without a pims:patient:id is completed by its own result, with no duplicate order', async () => {
      /* An order whose patient carries no `identifier` at all — which dmi-api's contract allows,
       * `patient.identifier` being optional — is completed by its result like any other: the order
       * reaches COMPLETED, its own report is filled, and the organization holds no more orders after
       * the result than before it.
       *
       * The shape is the point: the identifier is on the RESULT's side only. The integration always
       * sends IDEXX a patient id — the order's `pims:patient:id` when it has one, otherwise dmi-api's
       * own internal patient id — and the result mapper reports the echoed id as the result's
       * `pims:patient:id`, while the stored order carries none. Until dmi-api#384, dmi-api's matching
       * guard (ProviderResultUtils.isMatchingOrder) refused a `pims:patient:id` present on one side
       * only: the order stayed SUBMITTED and its result was filed under a new orphan order
       * (nominal-systems/dmi-api#334). This test guards that fix; the antech-v3 scenario guards the
       * mirror shape, with the identifier on the order's side only.
       *
       * The positive twin is the loop's own completion test above: an order of the same shape placed
       * WITH the identifier, completed by the same kind of seeded result — so a red here alone points
       * at the one-sided identifier, not at the results channel. The order is the one the test above
       * placed and seeded a result for; nothing after this test reads what it leaves behind. */
      const response = await pollUntil(
        async () => await org.api.get(`/orders/${noIdentifierOrderId}`),
        (r) => r.body?.status === 'COMPLETED',
        90_000,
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
          reportStatus: (await org.api.get(`/orders/${noIdentifierOrderId}/report`)).body?.status,
        }),
        (state) => state.orders !== ordersBefore || state.reportStatus === 'FINAL',
        30_000,
        1_000,
      )
      expect(settled.reportStatus).toBe('FINAL')
      expect({ newOrdersForTheResult: settled.orders - ordersBefore }).toEqual({ newOrdersForTheResult: 0 })
    }, 90_000 + 30_000 + 20_000)
  })

  /* ---- dmi-api#371 guard ----
   *
   * The fast suite's event-store throttling scenario proves dmi-api retries a throttled event write
   * and no longer fails the request when the event store keeps refusing it. It runs dmi-api under
   * NODE_ENV=seed, though, where `createOrder` returns before the engine call, so it cannot prove the
   * outcome that matters to the clinic: the order is still sent to the provider. This proves it,
   * here after the loop so that its main flow above is untouched. */
  describe('an order survives its event store throttling every event write (dmi-api#371)', () => {
    /* dmi-api's event collection, as its Event schema names it. */
    const EVENTS = 'events_v2'

    /* What dmi-api records for an order placed with autoSubmitOrder once the integration's
     * confirmOrder handshake has run: the integration answers a confirmed order as SUBMITTED, and
     * dmi-api stores the status it answers with. (The mock-side test above pins the same status at
     * the provider.) */
    const SUBMITTED = 'SUBMITTED'

    afterAll(async () => {
      /* A test that fails midway must not leave inserts failing: disarm before closing. */
      try {
        await clearFailPoints()
      } finally {
        await closeMongo()
      }
    })

    it('an order placed while every events_v2 insert is throttled is still sent to the provider', async () => {
      /* Every insert into `events_v2` fails with 16500, the code the production event store (Azure
       * Cosmos DB's Mongo API) throttles a write with, for as long as the failpoint is armed: 1000 is
       * far more than the request can use (src/mongo.ts). `createOrder` writes three events on the
       * way — order:created before the engine call, order:updated and report:created after it — and
       * dmi-api tries each three times, waiting its 1 s no-hint fallback between tries, before it logs
       * the event as lost and carries on: two 1 s waits per event, which is why the test's timeout is
       * the loop's placement budget plus 3 × 2 s. Before the fix the first refusal escaped as a 500,
       * and the order was never sent. */
      await failInserts(EVENTS, 1000)

      /* The same order as the loop's own: an in-house code with the clinic's analyzer, ref-mapped
       * patient fields, autoSubmitOrder so the integration runs confirmOrder. */
      const payload = refMappedOrderPayload({
        testCodes: [{ code: serviceCode }],
        devices: [deviceSerial],
      })
      const throttledRequisitionId = payload.requisitionId as string
      const response = await org.api.post('/orders', payload, { autoSubmitOrder: true })
      /* Disarmed at once, before any assertion, so that a red below cannot leave the event store
       * refusing writes; the count is what the failpoint refused while it was armed. */
      const refused = await clearFailPoints()

      /* HTTP status, error message and order status compared together, so a refusal goes red naming
       * dmi-api's status and the error behind it, not a bare "expected 201". */
      expect({
        httpStatus: response.status,
        message: response.ok ? undefined : response.body?.message,
        status: response.body?.status,
      }).toEqual({ httpStatus: 201, message: undefined, status: SUBMITTED })
      const created = response.body as { id: string, externalId: string }
      expect(created.externalId).toBeTruthy()

      /* dmi-api recorded the provider's answer: the order reads back SUBMITTED, with the externalId
       * results are later correlated on. */
      const stored = expectOk<{ id: string, status: string, externalId: string }>(
        await org.api.get(`/orders/${created.id}`),
        'read the throttled order back',
      )
      expect({ id: stored.id, status: stored.status, externalId: stored.externalId })
        .toEqual({ id: created.id, status: SUBMITTED, externalId: created.externalId })

      /* THE POINT OF THIS TEST: the provider has the order, confirmed, as the loop's own order
       * reached it — and it is the order dmi-api holds, since the mock's idexxOrderId is the
       * externalId dmi-api stored. */
      const received = expectOk<{
        idexxOrderId: string
        corporateRequisitionId: string
        status: string
        tests: string[]
        ivls: string[]
      }>(
        await mock.get(`/__control__/orders/${throttledRequisitionId}`),
        'read the throttled order from the mock control plane',
      )
      expect({
        idexxOrderId: received.idexxOrderId,
        corporateRequisitionId: received.corporateRequisitionId,
        status: received.status,
        tests: received.tests,
        ivls: received.ivls,
      }).toEqual({
        idexxOrderId: created.externalId,
        corporateRequisitionId: throttledRequisitionId,
        status: 'SUBMITTED',
        tests: [serviceCode],
        ivls: [deviceSerial],
      })

      /* The event really was refused, not written: the org's feed, which the lifecycle test above
       * shows carrying the loop's own order:created, has none for this order. */
      const events = expectOk<{ data: Array<{ type: string, data?: { orderId?: string } }> }>(
        await org.api.get('/events', { start_seq: 0, limit: 1000 }),
        'list events',
      )
      expect(
        events.data
          .filter((event) => event.type === 'order:created' && event.data?.orderId === created.id)
          .map((event) => ({ type: event.type, orderId: event.data?.orderId })),
      ).toEqual([])

      /* 9 is createOrder's three event writes (order:created, order:updated, report:created) × three
       * attempts each. At least, not exactly: the integration's own polls keep running while the
       * failpoint is armed, and an event dmi-api writes for one of them in that window is refused and
       * counted too, so an exact count would depend on timing. */
      expect(refused).toBeGreaterThanOrEqual(9)
    }, 30_000 + 3 * 2_000)
  })

  /* ---- transport faults and the steps of a placement: dmi-engine-idexx-integration#81, #83, #93 ----
   *
   * Past the test catalogue (cached), a placement is up to six IDEXX calls in a row: the create
   * POST, the manifest PDF its answer points at, and with autoSubmitOrder the three steps of the
   * confirm handshake (the UI page, the order setup, the submission) and the manifest once
   * more. The tests here fail one of those calls at a time, by its route key at the mock, with a transport fault (src/mock-faults; the
   * README's "Transport faults in the mocks"): an answer held, a connection reset, a body stalled.
   * Each test arms one fault and disarms it in a `finally` (withFault), and asserts from the count the
   * disarm returns that the fault fired. The describe checks that nothing is armed when it starts,
   * and after each test that the test left nothing armed. Each test places an order of its own, so
   * the loop above sees none of it; the one test that seeds a result waits for its batch to be
   * confirmed, so the overlapping-polls test below starts on an empty feed. */
  describe('IDEXX calls that time out, reset or stall, and the steps of a placement (dmi-engine-idexx-integration#81, #83, #93)', () => {
    /* How long dmi-api waits for the engine's answer here, and the integration's timeouts for the
     * create POST and for every other call. The two integration values are read as
     * docker-compose.yml reads them, from the environment with compose's default
     * (HARNESS_IDEXX_CREATE_ORDER_TIMEOUT_MS, 5000; HARNESS_IDEXX_HTTP_TIMEOUT_MS, 30000), like the
     * overlapping-polls test's below; dmi-api's from the environment the harness starts it with. */
    const engineTimeoutMs = Number(appEnv().ENGINE_RESPONSE_TIMEOUT)
    const createOrderTimeoutMs = Number(process.env.HARNESS_IDEXX_CREATE_ORDER_TIMEOUT_MS || 5_000)
    const httpTimeoutMs = Number(process.env.HARNESS_IDEXX_HTTP_TIMEOUT_MS || 30_000)
    /* What dmi-api answers POST /orders with when the integration replies with a ProviderError: 400,
     * this message, and the integration's description of what failed as the one error. */
    const PLACEMENT_REFUSED = 'Error while trying to place an order with idexx'

    /* A fault as the mock reports it (GET /__control__/scenarios, and the answer to its disarm). */
    type Fault = {
      id: number
      fault: string
      times: number
      hits: number
      remaining: number
      open: number
      requests: Array<{ outcome: string, ms: number | null }>
    }
    type Armed = { scenarios: Record<string, unknown>, faults: Record<string, Fault> }
    /* A dmi order as dmi-api reads it back, and the same order as the mock holds it. */
    type StoredOrder = {
      id: string
      status: string
      externalId: string
      manifest: { uri: string, contentType: string, data: string } | null
    }
    type AtIdexx = {
      idexxOrderId: string
      status: string
      pdfURL: string
      manifestFetches: string[]
      pdfSha256: string
    }

    async function armedAtMock (): Promise<Armed> {
      return expectOk<Armed>(await mock.get('/__control__/scenarios'), 'list what is armed at the mock')
    }

    /* Arm one fault, run the test's step, and disarm the fault whatever the step did: by its id, so a
     * disarm that runs late cannot take a later test's fault. Returns the step's result and the fault
     * as its disarm left it, with every request it took. */
    async function withFault<T> (
      spec: { key: string, fault: string } & Record<string, unknown>,
      step: () => Promise<T>,
    ): Promise<{ result: T, fault: Fault }> {
      const armed = expectOk<{ fault: Fault }>(
        await mock.post('/__control__/scenarios', spec),
        `arm a ${spec.fault} on ${spec.key} at the mock`,
      )
      let result: T | undefined
      let fault: Fault | null = null
      try {
        result = await step()
      } finally {
        fault = expectOk<{ fault: Fault | null }>(
          await mock.delete(`/__control__/scenarios/${spec.key}?id=${armed.fault.id}`),
          `disarm the ${spec.fault} on ${spec.key}`,
        ).fault
      }
      if (fault == null) {
        throw new Error(`the ${spec.fault} armed on ${spec.key} (id ${armed.fault.id}) was gone before the test disarmed it`)
      }
      return { result: result as T, fault }
    }

    /* What a fault did, for one assertion: how many requests it took, and what became of each. */
    function fired (fault: Fault): { hits: number, outcomes: string[] } {
      return { hits: fault.hits, outcomes: fault.requests.map((request) => request.outcome) }
    }

    /* A refused placement as one value, so a red names status, message and errors together. */
    function refusal (response: ApiResponse): { status: number, message: unknown, errors: unknown } {
      return { status: response.status, message: response.body?.message, errors: response.body?.errors }
    }

    /* The loop's own order: the in-house code with the clinic's analyzer and the ref-mapped patient. */
    function placement (): { payload: Record<string, unknown>, requisitionId: string } {
      const payload = refMappedOrderPayload({ testCodes: [{ code: serviceCode }], devices: [deviceSerial] })
      return { payload, requisitionId: payload.requisitionId as string }
    }

    async function storedOrder (id: string): Promise<StoredOrder> {
      return expectOk<StoredOrder>(await org.api.get(`/orders/${id}`), 'read the dmi order back')
    }

    async function atIdexx (requisitionId: string): Promise<AtIdexx> {
      return expectOk<AtIdexx>(
        await mock.get(`/__control__/orders/${requisitionId}`),
        'read the order from the mock control plane',
      )
    }

    /* The manifest dmi-api stored, as what a test compares: its uri, its type, the digest of the
     * bytes its base64 data decodes to, and whether those begin as a PDF does. */
    function manifestOf (order: StoredOrder): { uri: string, contentType: string, sha256: string, isPdf: boolean } | null {
      if (order.manifest == null) return null
      const bytes = Buffer.from(order.manifest.data, 'base64')
      return {
        uri: order.manifest.uri,
        contentType: order.manifest.contentType,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        isPdf: bytes.subarray(0, 5).toString('latin1') === '%PDF-',
      }
    }

    afterEach(async () => {
      /* A test that failed before its `finally` ran, or timed out inside it, must not leave anything
       * armed for the next: disarm whatever is left, then fail the test that left it. */
      const left = await armedAtMock()
      for (const key of new Set([...Object.keys(left.scenarios), ...Object.keys(left.faults)])) {
        await mock.delete(`/__control__/scenarios/${key}`)
      }
      expect({ leftArmed: left }).toEqual({ leftArmed: { scenarios: {}, faults: {} } })
    })

    it('nothing is armed at the mock when these tests start', async () => {
      expect(await armedAtMock()).toEqual({ scenarios: {}, faults: {} })
    })

    /* Regression guard (dmi-engine-idexx-integration#81): the create POST has a timeout of its own,
     * IDEXX_CREATE_ORDER_TIMEOUT_MS, and a create held past it fails at the integration, which tells
     * the caller it timed out and that IDEXX may still have the order. Before #81 the integration
     * waited on a held create for as long as it was held, and dmi-api gave up on the RPC with its own
     * 504, naming nobody. The answer is held past dmi-api's timeout too, so a create that waited for
     * anything longer than its own timeout shows as that 504. The hold runs the create at the mock
     * on arrival, as IDEXX would: the order exists at the provider, never confirmed, which is what
     * "may still have processed it" warns of. */
    it('a create held past IDEXX_CREATE_ORDER_TIMEOUT_MS fails naming that timeout, and the order is at IDEXX unconfirmed', async () => {
      /* Refused at once, saying why, when the stack cannot show it: only a create timeout that dmi-api
       * outwaits reaches the caller as the integration's error, and only one that differs from the
       * HTTP timeout says which of the two the create waited for. */
      if (!(createOrderTimeoutMs > 0 && createOrderTimeoutMs < engineTimeoutMs && createOrderTimeoutMs !== httpTimeoutMs)) {
        throw new Error(
          `HARNESS_IDEXX_CREATE_ORDER_TIMEOUT_MS is ${createOrderTimeoutMs}: this test needs a create timeout under dmi-api's ` +
            `ENGINE_RESPONSE_TIMEOUT (${engineTimeoutMs} ms), or dmi-api gives up first, and other than ` +
            `HARNESS_IDEXX_HTTP_TIMEOUT_MS (${httpTimeoutMs} ms), or the error cannot say which timeout the create had`,
        )
      }
      const { payload, requisitionId } = placement()

      const { result: response, fault } = await withFault(
        { key: 'createOrder', fault: 'hold', delayMs: engineTimeoutMs + 5_000 },
        async () => await org.api.post('/orders', payload, { autoSubmitOrder: true }),
      )
      console.log(`[idexx-scenario] held create -> HTTP ${response.status}: ${response.text.slice(0, 300)}; fault ${JSON.stringify(fault)}`)

      expect(refusal(response)).toEqual({
        status: 400,
        message: PLACEMENT_REFUSED,
        errors: [`idexx did not respond within ${createOrderTimeoutMs} ms: POST /api/v1/order. idexx may still have processed it.`],
      })
      /* The integration gave up on the held create, not the mock on the integration. */
      expect(fired(fault)).toEqual({ hits: 1, outcomes: ['client-closed'] })
      expect((await atIdexx(requisitionId)).status).toBe('CREATED')
    }, engineTimeoutMs + 20_000)

    /* Regression guard (dmi-engine-idexx-integration#83, merged into #81's branch): a connection reset
     * on an IDEXX call reaches dmi-api as a ProviderError naming the cause, ECONNRESET, and the call.
     * Before #83 the cause was lost on the way: dmi-api answered 500 with a TypeError's message
     * ("Cannot read properties of undefined …") and no errors, naming neither the reset nor the call.
     * Both ways a connection can close with no answer, a TCP RST and a FIN, since a Node client words
     * them differently. The reset comes before the route runs, so the mock never has the order. */
    it.each([
      ['rst', 'read ECONNRESET'],
      ['fin', 'socket hang up'],
    ])('a create whose connection is reset (%s) fails naming ECONNRESET, not as an internal server error', async (close, cause) => {
      const { payload, requisitionId } = placement()

      const { result: response, fault } = await withFault(
        { key: 'createOrder', fault: 'reset', close },
        async () => await org.api.post('/orders', payload, { autoSubmitOrder: true }),
      )
      console.log(`[idexx-scenario] reset (${close}) create -> HTTP ${response.status}: ${response.text.slice(0, 300)}`)

      expect(refusal(response)).toEqual({
        status: 400,
        message: PLACEMENT_REFUSED,
        errors: [`A request to idexx failed without a response (ECONNRESET: ${cause}): POST /api/v1/order. idexx may still have processed it.`],
      })
      expect(fired(fault)).toEqual({ hits: 1, outcomes: ['reset'] })
      expect((await mock.get(`/__control__/orders/${requisitionId}`)).status).toBe(404)
    }, engineTimeoutMs + 10_000)

    /* Regression guard (dmi-engine-idexx-integration#83): the headers of the create's answer arrive,
     * then part of its body, then nothing, until the create timeout ends the wait. That reaches
     * dmi-api as a ProviderError saying IDEXX answered but its body did not arrive. Before #83 it
     * reached the caller as the same 500 with a TypeError's message as the reset above did. The cause
     * it names is in the HTTP client's words, as the client reports a timeout that fires once the
     * response has begun: the body's stream aborted, the same words as a body cut short (the
     * device-list test below), not the timeout. The stall runs the route, so the order exists at
     * IDEXX. */
    it('a create whose answer stalls after its headers fails naming the body that did not arrive, not as an internal server error', async () => {
      const { payload, requisitionId } = placement()

      const { result: response, fault } = await withFault(
        { key: 'createOrder', fault: 'stall', bytes: 16 },
        async () => await org.api.post('/orders', payload, { autoSubmitOrder: true }),
      )
      console.log(`[idexx-scenario] stalled create -> HTTP ${response.status}: ${response.text.slice(0, 300)}; fault ${JSON.stringify(fault)}`)

      expect(refusal(response)).toEqual({
        status: 400,
        message: PLACEMENT_REFUSED,
        errors: [`idexx answered 200 but the body did not arrive (ERR_BAD_RESPONSE: stream has been aborted): POST /api/v1/order. idexx may still have processed it.`],
      })
      expect(fired(fault)).toEqual({ hits: 1, outcomes: ['client-closed'] })
      expect((await atIdexx(requisitionId)).status).toBe('CREATED')
    }, engineTimeoutMs + 10_000)

    /* Regression guard (dmi-engine-idexx-integration#83), on a GET: the device list's headers arrive,
     * then part of its body, and then the connection closes (the stall's cap, at 2 s, well inside the
     * integration's 30 s timeout). dmi-api's devices route names the provider's failure since
     * dmi-api#364, so the caller reads what the integration made of it: IDEXX answered, the body did
     * not arrive. No "may still have processed it": a GET changes nothing at IDEXX. */
    it('a device list cut short after its headers is a 502 naming the body that did not arrive', async () => {
      const { result: response, fault } = await withFault(
        { key: 'ivlsDevices', fault: 'stall', bytes: 16, capMs: 2_000 },
        async () => await org.api.get(`/providers/idexx/devices?integrationId=${org.integrationId}`),
      )
      console.log(`[idexx-scenario] cut-short device list -> HTTP ${response.status}: ${response.text.slice(0, 300)}`)

      expect({ status: response.status, message: response.body?.message }).toEqual({
        status: 502,
        message: 'The provider idexx failed to list devices with status 502: idexx answered 200 but the body did not arrive (ERR_BAD_RESPONSE: stream has been aborted): GET /api/v1/ivls/devices.',
      })
      expect(fired(fault)).toEqual({ hits: 1, outcomes: ['capped'] })
    }, engineTimeoutMs + 10_000)

    /* What every test here leans on when it fails midway: disarming a key ends what its fault still
     * holds, there and then, and a disarm by any other arming's id leaves the fault alone. A device
     * list is held for far longer than dmi-api waits, and disarmed once the mock holds it: the
     * integration's call fails at once, its connection closed, instead of being answered late. */
    it('disarming a held call ends it at once, and a disarm by another id leaves the fault armed', async () => {
      const armed = expectOk<{ fault: Fault }>(
        await mock.post('/__control__/scenarios', { key: 'ivlsDevices', fault: 'hold', delayMs: 120_000 }),
        'hold the device list at the mock',
      )
      try {
        const pending = org.api.get(`/providers/idexx/devices?integrationId=${org.integrationId}`)
        await pollUntil(armedAtMock, (now) => now.faults.ivlsDevices?.open === 1, engineTimeoutMs, 200)

        const byAnotherId = expectOk<{ fault: Fault | null }>(
          await mock.delete(`/__control__/scenarios/ivlsDevices?id=${armed.fault.id + 1}`),
          'disarm the hold by an id it does not have',
        )
        const stillArmed = (await armedAtMock()).faults.ivlsDevices
        const cleared = expectOk<{ fault: Fault }>(
          await mock.delete(`/__control__/scenarios/ivlsDevices?id=${armed.fault.id}`),
          'disarm the hold',
        )
        const response = await pending
        console.log(`[idexx-scenario] disarmed held device list -> HTTP ${response.status}: ${response.text.slice(0, 300)}`)

        expect({ byAnotherId: byAnotherId.fault, stillArmed: stillArmed?.id }).toEqual({ byAnotherId: null, stillArmed: armed.fault.id })
        expect(fired(cleared.fault)).toEqual({ hits: 1, outcomes: ['destroyed'] })
        /* Closed by the mock's disarm, with a FIN, long before dmi-api's own timeout: a hold left to
         * run would have been dmi-api's 504 instead. */
        expect({ status: response.status, message: response.body?.message }).toEqual({
          status: 502,
          message: 'The provider idexx failed to list devices with status 502: A request to idexx failed without a response (ECONNRESET: socket hang up): GET /api/v1/ivls/devices.',
        })
      } finally {
        /* By its id, like every other cleanup here: a late one must not disarm a later test's fault. */
        await mock.delete(`/__control__/scenarios/ivlsDevices?id=${armed.fault.id}`)
      }
    }, engineTimeoutMs + 10_000)

    /* The same promise for POST /__control__/reset, which a run's setup sends: it ends what any fault
     * still holds, there and then, and disarms everything. The device list is held as above, and the
     * mock reset once it holds it. The reset also clears the mock's orders, results and ledger, which
     * no later test reads across it: each places its own order and reads the mock by that order's
     * requisition id, and the results test below waits on its own batch. */
    it('resetting the mock ends a held call at once, and leaves nothing armed', async () => {
      const armed = expectOk<{ fault: Fault }>(
        await mock.post('/__control__/scenarios', { key: 'ivlsDevices', fault: 'hold', delayMs: 120_000 }),
        'hold the device list at the mock',
      )
      try {
        const pending = org.api.get(`/providers/idexx/devices?integrationId=${org.integrationId}`)
        await pollUntil(armedAtMock, (now) => now.faults.ivlsDevices?.open === 1, engineTimeoutMs, 200)

        expectOk(await mock.post('/__control__/reset'), 'reset the mock')
        const afterReset = await armedAtMock()
        const response = await pending
        console.log(`[idexx-scenario] held device list, mock reset -> HTTP ${response.status}: ${response.text.slice(0, 300)}`)

        expect(afterReset).toEqual({ scenarios: {}, faults: {} })
        /* Closed by the reset, with a FIN, long before dmi-api's own timeout: a hold the reset left
         * running would have been dmi-api's 504 instead. */
        expect({ status: response.status, message: response.body?.message }).toEqual({
          status: 502,
          message: 'The provider idexx failed to list devices with status 502: A request to idexx failed without a response (ECONNRESET: socket hang up): GET /api/v1/ivls/devices.',
        })
      } finally {
        /* A no-op once the reset has run; it disarms the hold if the test failed before it. */
        await mock.delete(`/__control__/scenarios/ivlsDevices?id=${armed.fault.id}`)
      }
    }, engineTimeoutMs + 10_000)

    /* The positive twin of the manifest test below: an order placed without autoSubmitOrder is
     * created, waiting for input, and dmi-api stores the PDF its create answer points at — the
     * bytes the mock served, fetched once, before any confirm. */
    it('an order placed without autoSubmitOrder is created with the manifest IDEXX serves for it', async () => {
      const { payload, requisitionId } = placement()

      const created = expectOk<{ id: string, status: string, externalId: string }>(
        await org.api.post('/orders', payload),
        'place an idexx order without autoSubmitOrder',
      )
      const stored = await storedOrder(created.id)
      const provider = await atIdexx(requisitionId)

      expect({ status: created.status, externalId: created.externalId }).toEqual({ status: 'WAITING_FOR_INPUT', externalId: provider.idexxOrderId })
      expect(provider.manifestFetches).toEqual(['CREATED'])
      expect(manifestOf(stored)).toEqual({ uri: provider.pdfURL, contentType: 'application/pdf', sha256: provider.pdfSha256, isPdf: true })
    }, 30_000)

    /* Regression guard (dmi-engine-idexx-integration#81): once IDEXX has created an order, a manifest
     * fetch that fails no longer fails the create. Before #81 it did: the caller got an error for an
     * order that existed at IDEXX, and lost its id. Now the order is reported as created, with IDEXX's
     * id and without a manifest. Without autoSubmitOrder, so the fetch after the create is the only
     * one. */
    it('an order whose manifest fetch fails is still created, with IDEXX\'s id and no manifest', async () => {
      const { payload, requisitionId } = placement()

      const { result: response, fault } = await withFault(
        { key: 'manifest', fault: 'reset' },
        async () => await org.api.post('/orders', payload),
      )
      console.log(`[idexx-scenario] create with a failed manifest -> HTTP ${response.status}: ${response.text.slice(0, 300)}`)
      const provider = await atIdexx(requisitionId)

      expect({ status: response.status, orderStatus: response.body?.status, externalId: response.body?.externalId })
        .toEqual({ status: 201, orderStatus: 'WAITING_FOR_INPUT', externalId: provider.idexxOrderId })
      expect(fired(fault)).toEqual({ hits: 1, outcomes: ['reset'] })
      const stored = await storedOrder(response.body.id)
      expect({ externalId: stored.externalId, manifest: manifestOf(stored) }).toEqual({ externalId: provider.idexxOrderId, manifest: null })
    }, 30_000)

    /* A failed step of the confirm handshake does not fail the create: the order exists at IDEXX
     * by then, and failing would lose its id. dmi-engine-idexx-integration#93 decided the caller's
     * side (2026-11-27): no contract change, so the create keeps answering 201 with IDEXX's id and
     * the status IDEXX gave the order, `WAITING_FOR_INPUT`, since it was never submitted. The fix
     * the issue defers makes the failure visible to an operator and records it in the audit trail;
     * that record can be asserted here once it exists. Each of the three steps in turn, each failing
     * with a reset. */
    it.each([
      ['uiPage', 'the UI page'],
      ['uiOrderGet', 'the order setup'],
      ['uiOrderPut', 'the submission'],
    ])('an auto-submitted order whose confirm step %s (%s) fails is still created, with IDEXX\'s id and WAITING_FOR_INPUT', async (key) => {
      const { payload, requisitionId } = placement()

      const { result: response, fault } = await withFault(
        { key, fault: 'reset' },
        async () => await org.api.post('/orders', payload, { autoSubmitOrder: true }),
      )
      console.log(`[idexx-scenario] create with a failed ${key} -> HTTP ${response.status}: status ${response.body?.status}, externalId ${response.body?.externalId}`)
      const provider = await atIdexx(requisitionId)

      expect({ status: response.status, orderStatus: response.body?.status, externalId: response.body?.externalId })
        .toEqual({ status: 201, orderStatus: 'WAITING_FOR_INPUT', externalId: provider.idexxOrderId })
      expect(fired(fault)).toEqual({ hits: 1, outcomes: ['reset'] })
      const stored = await storedOrder(response.body.id)
      expect({ externalId: stored.externalId, status: stored.status }).toEqual({ externalId: provider.idexxOrderId, status: 'WAITING_FOR_INPUT' })
    }, 30_000)

    /* Regression guard (dmi-api#409, fixed in dmi-api#410), through IDEXX's results confirm: a
     * confirm that fails leaves the batch at IDEXX, the next poll fetches it again and delivers it
     * again, and confirms it. The second delivery is identical to the first, and since dmi-api#410
     * dmi-api leaves a report alone when a result arrives again unchanged, so the PIMS sees one
     * `report:updated`. Before it, every delivery was another `report:updated` for a report that had
     * not changed. The mock's ledger shows the redelivery from the provider's side: the batch served
     * at least twice, and confirmed once, by the route, after the fault took the first confirm. This
     * test seeds a result, and waits for its batch's confirm, so the overlapping-polls test below
     * starts on an empty feed. */
    it('a results confirm that fails is delivered again and confirmed by a later poll, and the PIMS sees one report:updated', async () => {
      const { payload, requisitionId } = placement()
      const created = expectOk<{ id: string }>(
        await org.api.post('/orders', payload, { autoSubmitOrder: true }),
        'place the idexx order whose results confirm will fail',
      )
      type LedgerBatch = { batchId: string, requisitionIds: string[], served: number, confirms: number[] }
      const batchesFor = async (): Promise<LedgerBatch[]> =>
        expectOk<{ batches: LedgerBatch[] }>(await mock.get('/__control__/batches'), 'read the mock results-batch ledger')
          .batches.filter((batch) => batch.requisitionIds.includes(requisitionId))

      const { result: batches, fault } = await withFault(
        { key: 'resultsConfirm', fault: 'reset' },
        async () => {
          expectOk(await mock.post(`/__control__/orders/${requisitionId}/results`, {}), 'seed the result whose confirm will fail')
          return await pollUntil(batchesFor, (now) => now.some((batch) => batch.confirms.includes(200)), 60_000, 500)
        },
      )
      console.log(`[idexx-scenario] results-batch ledger after a failed confirm -> ${JSON.stringify(batches)}; fault ${JSON.stringify(fault)}`)

      expect(fired(fault)).toEqual({ hits: 1, outcomes: ['reset'] })
      expect(batches.map((batch) => ({ fetchedAgain: batch.served >= 2, confirms: batch.confirms })))
        .toEqual([{ fetchedAgain: true, confirms: [200] }])

      const completed = await pollUntil(async () => await storedOrder(created.id), (order) => order.status === 'COMPLETED', 30_000, 1_000)
      expect(completed.status).toBe('COMPLETED')
      const report = expectOk<{ id: string }>(await org.api.get(`/orders/${created.id}/report`), 'read the order report')
      /* Polled until the first `report:updated` is in; the second delivery came before the confirm
       * the ledger shows, so a second one would be in by then too. */
      const types = await pollUntil(
        async () => expectOk<{ data: Array<{ type: string, data?: { orderId?: string, reportId?: string } }> }>(
          await org.api.get('/events', { start_seq: 0, limit: 1000 }),
          'list events',
        ).data
          .filter((event) => event.data?.orderId === created.id || event.data?.reportId === report.id)
          .map((event) => event.type),
        (now) => now.includes('report:updated'),
        30_000,
        1_000,
      )
      expect({ reportUpdatedEvents: types.filter((type) => type === 'report:updated').length }).toEqual({ reportUpdatedEvents: 1 })
    }, 30_000 + 60_000 + 30_000 + 30_000 + 10_000)

    /* dmi-engine-idexx-integration#93's second case: the confirm succeeds, and the manifest fetch
     * after it fails. The positive twin first: with both succeeding, an auto-submitted order is
     * SUBMITTED, and dmi-api stores the PDF fetched after the confirm — the mock answered two
     * fetches, one before the submission and one after. */
    it('an auto-submitted order is SUBMITTED, with the manifest fetched after its confirm', async () => {
      const { payload, requisitionId } = placement()

      const created = expectOk<{ id: string, status: string, externalId: string }>(
        await org.api.post('/orders', payload, { autoSubmitOrder: true }),
        'place an auto-submitted idexx order',
      )
      const stored = await storedOrder(created.id)
      const provider = await atIdexx(requisitionId)

      expect({ status: created.status, stored: stored.status, atIdexx: provider.status }).toEqual({ status: 'SUBMITTED', stored: 'SUBMITTED', atIdexx: 'SUBMITTED' })
      expect(provider.manifestFetches).toEqual(['CREATED', 'SUBMITTED'])
      expect(manifestOf(stored)).toEqual({ uri: provider.pdfURL, contentType: 'application/pdf', sha256: provider.pdfSha256, isPdf: true })
    }, 30_000)

    describe('a confirm that succeeds and a manifest fetch after it that fails (dmi-engine-idexx-integration#93)', () => {
      /* The order the plain test places; the tripwire reads how dmi-api recorded it. */
      let submittedOrderId: string

      /* The setup half of the tripwire below, a test of its own so that a red names which half broke:
       * both manifest fetches fail (the one after the create, which the integration tolerates, and
       * the one after the confirm), the confirm itself succeeds, and the order is submitted at IDEXX.
       * A red here means the state the tripwire reads was never reached. */
      it('with both manifest fetches failing, an auto-submitted order is still created and submitted at IDEXX', async () => {
        const { payload, requisitionId } = placement()

        const { result: response, fault } = await withFault(
          { key: 'manifest', fault: 'reset', times: 2 },
          async () => await org.api.post('/orders', payload, { autoSubmitOrder: true }),
        )
        console.log(`[idexx-scenario] confirmed order with failed manifests -> HTTP ${response.status}: ${response.text.slice(0, 200)}`)
        const provider = await atIdexx(requisitionId)

        expect({ status: response.status, externalId: response.body?.externalId }).toEqual({ status: 201, externalId: provider.idexxOrderId })
        expect(fired(fault)).toEqual({ hits: 2, outcomes: ['reset', 'reset'] })
        expect(provider.status).toBe('SUBMITTED')
        submittedOrderId = response.body.id
      }, 30_000)

      /* TRIPWIRE (dmi-engine-idexx-integration#93). Expected: an order the confirm submitted is
       * reported SUBMITTED, whatever becomes of the manifest fetch after it. Today the loop sees it
       * reported WAITING_FOR_INPUT, the status it had before the confirm, while the mock has it
       * submitted: a failed fetch after the confirm leaves the order as if the confirm had not run.
       * The order sits at IDEXX submitted while dmi-api, and the PIMS, wait for input that is not
       * needed. The positive twin is the test above this describe; the plain test just above reaches
       * the state this reads. */
      tripwire('dmi-engine-idexx-integration#93', 'the order is reported SUBMITTED', async () => {
        expect((await storedOrder(submittedOrderId)).status).toBe('SUBMITTED')
      })
    })
  })

  /* ---- dmi-engine-idexx-integration#88 guard ----
   *
   * The integration polls IDEXX's results with one Bull repeat job per integration. Each run GETs
   * the latest batch — which stays at IDEXX until it is confirmed — emits its results to dmi-api, then
   * confirms the batch. Bull schedules a repeat job's next run when the current one STARTS, so when
   * the integration runs as more than one replica, two results polls of one integration can be in
   * flight at once: a run still waiting for its answer, and the next tick on another replica. Both
   * get the same unconfirmed batch and both emit it: dmi-api applies it twice and the PIMS gets a
   * second `report:updated` for a report that did not change. The first confirm is answered 200; the
   * second is IDEXX's 404 INVALID_BATCH_ID, and that job fails. The fix lets one results poll per
   * integration run at a time: a tick that finds one in flight skips, and the next tick fetches.
   *
   * The loop reproduces the overlap across replicas: compose runs the integration as two replicas
   * with one results worker each, and the mock's `resultsLatestDelay` scenario holds one poll's
   * answer in flight while the next ticks fall due. The held poll occupies its replica's only
   * worker, so the next tick can only be taken by the other replica: a guard that held within one
   * process only would let it through. Compose also gives the integration's results poll lock a
   * lifetime shorter than the hold, so the lock as first taken runs out under the held poll: a lock
   * that is not extended while its poll runs would let the other replica through as well. After
   * every test that seeds a result, and with an order of its own, so that nothing above sees the
   * held answer. */
  describe('two results polls in flight deliver one batch once (dmi-engine-idexx-integration#88)', () => {
    /* The integration's results poll interval, its replica count, the lifetime of its results poll
     * lock and its HTTP timeout. src/env.ts carries none of them, so each is read the way
     * docker-compose.yml reads it: from the environment, with compose's default when it is unset or
     * empty (HARNESS_IDEXX_POLL_MS, 3000; HARNESS_IDEXX_REPLICAS, 2; HARNESS_IDEXX_RESULTS_LOCK_TTL_MS,
     * 5000; HARNESS_IDEXX_HTTP_TIMEOUT_MS, 30000). Compose also reads a slot tree's .env, which the
     * harness does not load into this process (src/slots.js only checks the project name there), so a
     * value set in that file alone is not seen here. */
    const pollMs = Number(process.env.HARNESS_IDEXX_POLL_MS || 3_000)
    const replicas = Number(process.env.HARNESS_IDEXX_REPLICAS || 2)
    const lockTtlMs = Number(process.env.HARNESS_IDEXX_RESULTS_LOCK_TTL_MS || 5_000)
    /* Three intervals, so at least two later ticks fall due while the first poll's answer is held. */
    const delayMs = 3 * pollMs
    /* The integration's HTTP timeout, as compose sets it. The integration must still be waiting for
     * the held answer when it comes, so the hold has to stay under this. */
    const integrationHttpTimeoutMs = Number(process.env.HARNESS_IDEXX_HTTP_TIMEOUT_MS || 30_000)

    /* One batch as the mock's ledger records it (GET /__control__/batches). */
    type LedgerBatch = {
      batchId: string
      requisitionIds: string[]
      served: number
      confirms: number[]
      holds: Array<{ delayMs: number, requestsWhileHeld: number, sent: boolean }>
    }

    it('a batch held in flight past the next ticks is fetched once, confirmed once and reported once', async () => {
      /* Refused at once, saying why, when the stack cannot show the defect: with one replica the next
       * tick waits for the held poll and this test would pass on a build that lets polls overlap; a
       * hold that outlasts the integration's HTTP timeout fails the held poll instead; and a lock that
       * lasts until the last tick inside the hold would pass without ever being extended, as would a
       * lifetime the integration does not keep. */
      if (!(replicas >= 2)) {
        throw new Error(
          `HARNESS_IDEXX_REPLICAS is ${process.env.HARNESS_IDEXX_REPLICAS}: this test needs at least two integration ` +
            'replicas, because with one the next tick waits for the held poll and two polls can never be in flight at once',
        )
      }
      if (!(delayMs < integrationHttpTimeoutMs)) {
        throw new Error(
          `the held answer would last ${delayMs} ms (3 × HARNESS_IDEXX_POLL_MS=${pollMs}), but the integration gives up on ` +
            `an answer after ${integrationHttpTimeoutMs} ms (HARNESS_IDEXX_HTTP_TIMEOUT_MS): this test needs a poll interval ` +
            `under ${integrationHttpTimeoutMs / 3} ms`,
        )
      }
      /* The ticks one and two intervals after the held poll started fall due inside the hold; the one
       * after three races its end. So the lock as first taken has to be gone by the second. It also
       * has to be a lifetime the integration keeps: one that is not a positive number of milliseconds
       * (0, a negative one) is replaced there by the integration's own default, which outlasts the
       * hold. */
      if (!(Number.isFinite(lockTtlMs) && lockTtlMs > 0 && lockTtlMs <= 2 ** 31 - 1 && lockTtlMs < delayMs - pollMs)) {
        throw new Error(
          `HARNESS_IDEXX_RESULTS_LOCK_TTL_MS is ${lockTtlMs}: this test needs a lock lifetime that is a positive number of ` +
            `milliseconds under ${delayMs - pollMs}. A longer one lasts past the last tick sure to fall due while the answer ` +
            `is held (${delayMs - pollMs} ms after the held poll started, 2 × HARNESS_IDEXX_POLL_MS=${pollMs}), and one that ` +
            `is not a positive number is replaced by the integration's own, longer default: either way this test would ` +
            `pass on a lock that is never extended`,
        )
      }

      /* Its own order, never part of the loop above: the same in-house code, device and ref-mapped
       * patient as the loop's own order. */
      const payload = refMappedOrderPayload({
        testCodes: [{ code: serviceCode }],
        devices: [deviceSerial],
      })
      const overlapRequisitionId = payload.requisitionId as string
      const created = expectOk<{ id: string }>(
        await org.api.post('/orders', payload, { autoSubmitOrder: true }),
        'place the idexx order whose results batch will be held',
      )
      const overlapOrderId = created.id

      /* Armed first, then the result seeded: the hold takes the first answer that carries a batch,
       * and the polls in between find nothing and pass through untouched. */
      expectOk(
        await mock.post('/__control__/scenarios', { key: 'resultsLatestDelay', delayMs, once: true }),
        'hold the next results answer that carries a batch at the mock',
      )
      expectOk(
        await mock.post(`/__control__/orders/${overlapRequisitionId}/results`, {}),
        'seed the result whose batch will be held',
      )

      const completed = await pollUntil(
        async () => await org.api.get(`/orders/${overlapOrderId}`),
        (r) => r.body?.status === 'COMPLETED',
        90_000,
        2_000,
      )
      expect(completed.body.status).toBe('COMPLETED')

      /* The held answer has been sent and the batch confirmed at least once. Then two more poll
       * intervals, so that a second poll's confirm, racing the first, would have landed too. */
      const batchesFor = async (): Promise<LedgerBatch[]> => {
        const ledger = expectOk<{ batches: LedgerBatch[] }>(
          await mock.get('/__control__/batches'),
          'read the mock results-batch ledger',
        )
        return ledger.batches.filter((batch) => batch.requisitionIds.includes(overlapRequisitionId))
      }
      await pollUntil(
        batchesFor,
        (batches) => batches.some((batch) => batch.holds.some((hold) => hold.sent) && batch.confirms.length > 0),
        delayMs + 30_000,
        500,
      )
      await new Promise((resolve) => setTimeout(resolve, 2 * pollMs))
      const batches = await batchesFor()
      console.log(`[idexx-scenario] results-batch ledger for the held order -> ${JSON.stringify(batches)}`)

      /* THE POINT OF THIS TEST, read from the provider's side. With two polls in flight, both fetch
       * the batch (served 2) and both confirm it, and the second confirm is IDEXX's 404
       * INVALID_BATCH_ID (confirms [200, 404]); the poll that reached the provider while the first
       * was held is counted too. One poll at a time: served once, confirmed once with a 200, and no
       * results poll reached the provider while the held one was in flight, because each tick
       * meanwhile skipped.
       *
       * That last count is of every results poll that reaches the mock during the hold, whichever
       * integration sent it: every integration here uses the same harness credentials, so the mock
       * cannot tell them apart. It is 0 because this file has one idexx integration polling. A second
       * one would break all three values with the fix in place: the mock serves its one active batch
       * to any integration, and its lock has a different key. (The start/stop block below starts a
       * second integration, and is last in the file for that reason.) */
      expect(batches.map((batch) => ({
        pollsThatFetchedTheBatch: batch.served,
        confirmsOfTheBatch: batch.confirms,
        pollsThatReachedTheProviderWhileItWasHeld: batch.holds.map((hold) => hold.requestsWhileHeld),
      }))).toEqual([{
        pollsThatFetchedTheBatch: 1,
        confirmsOfTheBatch: [200],
        pollsThatReachedTheProviderWhileItWasHeld: [0],
      }])

      /* And from the PIMS's side: the report was updated once. A second delivery of the batch is a
       * second `report:updated` for an unchanged report, which is what the PIMS saw in production. */
      const report = expectOk<{ id: string }>(
        await org.api.get(`/orders/${overlapOrderId}/report`),
        'read the held order report',
      )
      /* Polled until the first `report:updated` is in, so that the count below does not race
       * dmi-api's own write; a second delivery would have been emitted two intervals ago. */
      const eventTypesFor = async (): Promise<string[]> => {
        const events = expectOk<{ data: Array<{ type: string, data?: { orderId?: string, reportId?: string } }> }>(
          await org.api.get('/events', { start_seq: 0, limit: 1000 }),
          'list events',
        )
        return events.data
          .filter((event) => event.data?.orderId === overlapOrderId || event.data?.reportId === report.id)
          .map((event) => event.type)
      }
      const forTheOrder = await pollUntil(
        eventTypesFor,
        (types) => types.includes('report:updated'),
        30_000,
        1_000,
      )
      console.log(`[idexx-scenario] events for the held order -> ${JSON.stringify(forTheOrder)}`)
      expect({
        reportUpdatedEvents: forTheOrder.filter((type) => type === 'report:updated').length,
      }).toEqual({ reportUpdatedEvents: 1 })
    }, 30_000 + 90_000 + (delayMs + 30_000) + 2 * pollMs + 30_000 + 10_000)
  })

  /* dmi-api#424: an organization starts and stops its own integration with the API key it uses for
   * the rest of the API (POST /integrations/:id/start and /stop), where it used to need the Admin API.
   * The integration is created through POST /integrations, which leaves it NEW and polling nothing;
   * start must reach the real engine, which schedules the polls, and stop must reach it again, which
   * removes them. Each step is read from the provider's side: the integration is given an IDEXX
   * username of its own, and the mock counts the polls that carry it (GET /__control__/polls).
   *
   * AT THE END OF THE FILE ON PURPOSE, with the two log blocks and the dmi-api#342 block after it. The mock serves one
   * results feed to every account, so while this integration runs it would fetch and confirm a result another
   * test seeded, and the overlap test above counts every results poll that reaches the mock. Nothing
   * here seeds a result, and the integration is stopped before the file ends. */
  describe('an organization starts and stops its own integration with its API key (dmi-api#424)', () => {
    const pollMs = Number(process.env.HARNESS_IDEXX_POLL_MS || 3_000)
    /* Unique per run, so a warm rerun (HARNESS_KEEP_UP) never counts a previous run's integration. */
    const username = `start-stop-${randomUUID().slice(0, 8)}`
    let owner: SeededOrg

    interface PollCounts { results: number, orders: number }
    const pollsFor = async (): Promise<PollCounts> => {
      const { polls } = expectOk<{ polls: Record<string, PollCounts> }>(
        await mock.get('/__control__/polls'),
        'read the mock poll counts',
      )
      return polls[username] ?? { results: 0, orders: 0 }
    }
    const statusOf = async (): Promise<string> =>
      expectOk<{ status: string }>(
        await owner.api.get(`/integrations/${owner.integrationId}`),
        'read the integration',
      ).status
    const sleep = async (ms: number): Promise<void> => await new Promise((resolve) => setTimeout(resolve, ms))

    beforeAll(async () => {
      /* An organization of its own: `org`, the loop's, is then "another organization". */
      owner = await seedOrganization(ApiClient.create(), 'idexx-start-stop', {
        providerId: 'idexx',
        configuration: {
          orderingBaseUrl: env.idexx.orderingBaseUrl,
          resultBaseUrl: env.idexx.resultBaseUrl,
          'X-Pims-Id': env.idexx.pimsId,
          'X-Pims-Version': env.idexx.pimsVersion,
        },
        integrationOptions: { username, password: env.idexx.password, locale: env.idexx.locale },
      })
    }, 60_000)

    afterAll(async () => {
      /* Best-effort, as the loop's own stop is: its jobs would outlive a warm run otherwise. With the
       * Admin API, as the loop's is, so that teardown does not depend on the route under test. */
      if (admin != null && owner?.integrationId != null) {
        await admin.post(`/admin/integrations/${owner.integrationId}/stop`).catch(() => undefined)
      }
    })

    it('an integration created through the organization API is NEW, and nothing polls for it', async () => {
      expect(await statusOf()).toBe('NEW')
      await sleep(2 * pollMs)
      expect(await pollsFor()).toEqual({ results: 0, orders: 0 })
    })

    /* The refusal is the one dmi-api gives for an integration the caller cannot see, as restart's is:
     * the message is dmi-api's own, which a route that does not exist would not answer. */
    it("another organization's key can neither start nor stop it, and nothing changes", async () => {
      for (const action of ['start', 'stop']) {
        const response = await org.api.post(`/integrations/${owner.integrationId}/${action}`)
        expect({ action, status: response.status, message: response.body?.message }).toEqual({
          action,
          status: 404,
          message: 'The integration was not found',
        })
      }
      expect(await statusOf()).toBe('NEW')
      await sleep(2 * pollMs)
      expect(await pollsFor()).toEqual({ results: 0, orders: 0 })
    })

    /* There is nothing to stop yet, so dmi-api asks nothing of the engine and leaves the status alone: a NEW
     * integration that a stop made STOPPED would read as one that has run. */
    it('its own key stopping it before any start answers that it has not been started, and it stays NEW', async () => {
      const response = await owner.api.post(`/integrations/${owner.integrationId}/stop`)
      expect({ status: response.status, body: response.body }).toEqual({
        status: 201,
        body: { ok: 'Integration has not been started' },
      })
      expect(await statusOf()).toBe('NEW')
    })

    it('its own key starts it: 201 { ok }, RUNNING, and the provider sees it poll both channels', async () => {
      const response = await owner.api.post(`/integrations/${owner.integrationId}/start`)
      expect({ status: response.status, body: response.body }).toEqual({
        status: 201,
        body: { ok: 'Integration started' },
      })
      expect(await statusOf()).toBe('RUNNING')

      const polls = await pollUntil(pollsFor, (counts) => counts.results > 0 && counts.orders > 0, 4 * pollMs + 15_000, 500)
      console.log(`[idexx-scenario] polls by ${username} after the start -> ${JSON.stringify(polls)}`)
      expect({ resultsPolled: polls.results > 0, ordersPolled: polls.orders > 0 }).toEqual({
        resultsPolled: true,
        ordersPolled: true,
      })
    }, 4 * pollMs + 30_000)

    /* Also the measure for the stop below: a window of three intervals sees this integration poll
     * on both channels while it runs, so the same window seeing none after the stop is evidence the
     * polls ended. */
    it('starting it again answers that it is running, and it keeps polling', async () => {
      const response = await owner.api.post(`/integrations/${owner.integrationId}/start`)
      expect({ status: response.status, body: response.body }).toEqual({
        status: 201,
        body: { ok: 'Integration is already running' },
      })
      expect(await statusOf()).toBe('RUNNING')

      const before = await pollsFor()
      await sleep(3 * pollMs)
      const after = await pollsFor()
      console.log(`[idexx-scenario] polls by ${username} in three intervals while running -> results ${after.results - before.results}, orders ${after.orders - before.orders}`)
      expect({ resultsPolled: after.results > before.results, ordersPolled: after.orders > before.orders }).toEqual({
        resultsPolled: true,
        ordersPolled: true,
      })
    }, 3 * pollMs + 15_000)

    it('its own key stops it: 201 { ok }, STOPPED, and the polls end', async () => {
      const response = await owner.api.post(`/integrations/${owner.integrationId}/stop`)
      expect({ status: response.status, body: response.body }).toEqual({
        status: 201,
        body: { ok: 'Integration stopped' },
      })
      expect(await statusOf()).toBe('STOPPED')

      /* A poll already under way when the jobs were removed may still land: give it an interval. */
      await sleep(pollMs + 2_000)
      const settled = await pollsFor()
      await sleep(3 * pollMs)
      const later = await pollsFor()
      console.log(`[idexx-scenario] polls by ${username} after the stop -> ${JSON.stringify(settled)}, three intervals later ${JSON.stringify(later)}`)
      expect(later).toEqual(settled)
    }, 4 * pollMs + 20_000)

    it('stopping it again answers that it is stopped', async () => {
      const response = await owner.api.post(`/integrations/${owner.integrationId}/stop`)
      expect({ status: response.status, body: response.body }).toEqual({
        status: 201,
        body: { ok: 'Integration is already stopped' },
      })
      expect(await statusOf()).toBe('STOPPED')
    })

    it('a STOPPED integration starts again: RUNNING, and the polls resume', async () => {
      const before = await pollsFor()
      const response = await owner.api.post(`/integrations/${owner.integrationId}/start`)
      expect({ status: response.status, body: response.body }).toEqual({
        status: 201,
        body: { ok: 'Integration started' },
      })
      expect(await statusOf()).toBe('RUNNING')

      const polls = await pollUntil(
        pollsFor,
        (counts) => counts.results > before.results && counts.orders > before.orders,
        4 * pollMs + 15_000,
        500,
      )
      expect({ resultsPolled: polls.results > before.results, ordersPolled: polls.orders > before.orders }).toEqual({
        resultsPolled: true,
        ordersPolled: true,
      })
    }, 4 * pollMs + 30_000)
  })

  /* dmi-api#306: every start, stop, restart and delete of an integration is logged with who asked for it, and the
   * Admin API reads the log back newest first (GET /admin/integrations/:id/log). Since nominal-systems/dmi-api#436 its
   * create is logged too, by the organization that created it, so a new integration's log holds one entry and every
   * count below includes it. The integration is started with the organization's key, then stopped and started again
   * from the Admin API: newest first, the log must name the admin (`Admin`, the jwt strategy's subject) twice, then
   * the organization's start, then its create. The sequence does not read the same both ways, so a log served oldest
   * first fails on its entries, not only on their times. A start that finds the integration running asks nothing of
   * the engine and must add nothing, from either API. A restart is one entry, and a delete with the organization's
   * provider configuration is recorded too. (The integration's own delete, from either API, is the dmi-api#342 block,
   * last in this describe. Its updates, which nominal-systems/dmi-api#436 also logs, are the next describe's.)
   *
   * Late in the file, for the reason the block above is: its integration polls the mock while it runs. */
  describe('an integration\'s log names who started and stopped it, newest first (dmi-api#306)', () => {
    let owner: SeededOrg
    let organizationName: string

    interface LogEntry { id: number, action: string, actorType: string, actor: string, error: string | null, createdAt: string }
    interface LogPage { total: number, page: number, limit: number, data: LogEntry[] }
    const readLog = async (query: Record<string, number> = { limit: 50 }): Promise<LogPage> =>
      expectOk<LogPage>(
        await admin.get(`/admin/integrations/${owner.integrationId}/log`, query),
        'read the integration log',
      )
    const summary = ({ action, actorType, actor, error }: LogEntry): Omit<LogEntry, 'id' | 'createdAt'> =>
      ({ action, actorType, actor, error })

    beforeAll(async () => {
      owner = await seedOrganization(ApiClient.create(), 'idexx-log', {
        providerId: 'idexx',
        configuration: {
          orderingBaseUrl: env.idexx.orderingBaseUrl,
          resultBaseUrl: env.idexx.resultBaseUrl,
          'X-Pims-Id': env.idexx.pimsId,
          'X-Pims-Version': env.idexx.pimsVersion,
        },
        integrationOptions: {
          username: `log-${randomUUID().slice(0, 8)}`,
          password: env.idexx.password,
          locale: env.idexx.locale,
        },
      })
      organizationName = expectOk<{ name: string }>(
        await owner.jwt.get(`/organizations/${owner.organizationId}`),
        'read the organization',
      ).name
    }, 60_000)

    afterAll(async () => {
      /* With the Admin API, as the block above does, so that teardown does not depend on a route under test. */
      if (admin != null && owner?.integrationId != null) {
        await admin.post(`/admin/integrations/${owner.integrationId}/stop`).catch(() => undefined)
      }
    })

    it("a new integration's log holds one entry: its create, by the organization", async () => {
      const log = await readLog()
      expect({ total: log.total, entries: log.data.map(summary) }).toEqual({
        total: 1,
        entries: [{ action: 'create', actorType: 'organization', actor: organizationName, error: null }],
      })
    })

    it('start (organization key), stop and start (Admin API): three entries after the create, newest first, each with its actor', async () => {
      const steps: Array<[string, ApiClient, string, { ok: string }]> = [
        ['organization start', owner.api, `/integrations/${owner.integrationId}/start`, { ok: 'Integration started' }],
        ['admin stop', admin, `/admin/integrations/${owner.integrationId}/stop`, { ok: 'Integration stopped' }],
        ['admin start', admin, `/admin/integrations/${owner.integrationId}/start`, { ok: 'Integration started' }],
      ]
      for (const [step, client, path, body] of steps) {
        const response = await client.post(path)
        expect({ step, status: response.status, body: response.body }).toEqual({ step, status: 201, body })
      }

      const log = await readLog()
      console.log(`[idexx-scenario] integration log -> ${JSON.stringify(log)}`)
      expect({
        total: log.total,
        entries: log.data.map(summary),
      }).toEqual({
        total: 4,
        entries: [
          { action: 'start', actorType: 'admin', actor: 'Admin', error: null },
          { action: 'stop', actorType: 'admin', actor: 'Admin', error: null },
          { action: 'start', actorType: 'organization', actor: organizationName, error: null },
          { action: 'create', actorType: 'organization', actor: organizationName, error: null },
        ],
      })
      const times = log.data.map((entry) => Date.parse(entry.createdAt))
      expect(times.every((time) => Number.isFinite(time))).toBe(true)
      expect([...times].sort((a, b) => b - a)).toEqual(times)
    }, 60_000)

    it('a start that finds the integration running adds nothing to the log, from either API', async () => {
      for (const [step, client, path] of [
        ['organization start', owner.api, `/integrations/${owner.integrationId}/start`],
        ['admin start', admin, `/admin/integrations/${owner.integrationId}/start`],
      ] as Array<[string, ApiClient, string]>) {
        const response = await client.post(path)
        expect({ step, status: response.status, body: response.body }).toEqual({
          step,
          status: 201,
          body: { ok: 'Integration is already running' },
        })
      }
      expect((await readLog()).total).toBe(4)
    })

    /* A restart stops the integration and starts it again, but it is one action by one person: one entry. */
    it('a restart is one entry, not a stop and a start', async () => {
      const response = await admin.post(`/admin/integrations/${owner.integrationId}/restart`)
      expect({ status: response.status, body: response.body }).toEqual({
        status: 201,
        body: { ok: 'Integration restarted' },
      })

      const log = await readLog()
      expect({ total: log.total, newest: summary(log.data[0]) }).toEqual({
        total: 5,
        newest: { action: 'restart', actorType: 'admin', actor: 'Admin', error: null },
      })
    }, 60_000)

    /* Deleting a provider configuration soft-deletes its integrations without going through the integration's own
     * delete, so it records them on its own. The integration is stopped first: that delete does not stop it. */
    it("deleting the organization's provider configuration records the integration's delete, and the log outlives it", async () => {
      const stopped = await owner.api.post(`/integrations/${owner.integrationId}/stop`)
      expect({ status: stopped.status, body: stopped.body }).toEqual({ status: 201, body: { ok: 'Integration stopped' } })
      const deleted = await owner.api.delete(`/providers/idexx/configurations/${owner.providerConfigurationId}`)
      expect(deleted.status).toBe(204)
      expect((await owner.api.get(`/integrations/${owner.integrationId}`)).status).toBe(404)

      const log = await readLog()
      expect({
        total: log.total,
        newest: log.data.slice(0, 2).map(summary),
      }).toEqual({
        total: 7,
        newest: [
          { action: 'delete', actorType: 'organization', actor: organizationName, error: null },
          { action: 'stop', actorType: 'organization', actor: organizationName, error: null },
        ],
      })
    })

    /* The read's paging, through the query string and MySQL: a later page holds the entries after the first, and
     * an id with no integration is refused. */
    it('reads the log a page at a time, and answers 404 for an integration that does not exist', async () => {
      const all = await readLog()
      const second = await readLog({ page: 2, limit: 2 })
      expect({ total: second.total, page: second.page, limit: second.limit, ids: second.data.map((entry) => entry.id) })
        .toEqual({ total: 7, page: 2, limit: 2, ids: all.data.slice(2, 4).map((entry) => entry.id) })

      const missing = await admin.get(`/admin/integrations/${randomUUID()}/log`)
      expect({ status: missing.status, message: missing.body?.message }).toEqual({
        status: 404,
        message: 'The integration was not found',
      })
    })
  })

  /* nominal-systems/dmi-api#436 (nominal-systems/dmi-api#435): an integration's create and its updates join its log,
   * and the Admin API reads every integration's log at once, newest first, each entry with the integration's
   * practice, organization and provider (GET /admin/activity-log), deleted integrations included; and its practice
   * list can include practices with no running integration (GET /admin/practices?includeInactive=true).
   *
   * Two organizations of its own. A has an idexx integration: created, updated with the organization's key and from
   * the Admin API while it is NEW, started with the key, updated both ways again while it RUNS, and stopped from the
   * Admin API. B has an integration of dmi-api's `demo` provider, which no engine here serves: the Admin API's start
   * gets no answer within ENGINE_RESPONSE_TIMEOUT, which the log records as an error, and B's provider configuration
   * and practice are then deleted. So the two differ in provider, actions, actor types, result and whether they are
   * deleted, and each filter has the other organization's entries to drop. The log is global and every test in the
   * run adds to it, so the filters are read within these two organizations (organizations=A,B), but for the ones
   * that select an integration, a practice or an actor by themselves.
   *
   * The organizations' names are the actors their entries record. A's carries the two LIKE wildcards and the escape
   * character of the actor filter (`LIKE … ESCAPE '!'`); B's is what A's would match if they were not escaped: `_`
   * one character, `%` any run of them, `!d` an escaped `d`.
   *
   * After the dmi-api#306 block, for the reason it is late in the file: A's integration polls the mock while it runs
   * (an IDEXX username of its own, and nothing here seeds a result). */
  describe('an integration\'s updates are logged, and the activity log reads every integration\'s log with its context (nominal-systems/dmi-api#436)', () => {
    /* This run's, in both names and A's IDEXX username, so a warm rerun (HARNESS_KEEP_UP) matches nothing of a
     * previous run's. */
    const run = randomUUID().slice(0, 8)
    const actorFragment = `${run}-a_b%c!d`
    const nameA = `activity-${actorFragment}`
    const nameB = `activity-${run}-aXbYYcd`
    const integrationOptionsA = { username: `activity-${run}`, password: env.idexx.password, locale: env.idexx.locale }
    /* The integration's poll interval, as docker-compose.yml reads it (see the #88 describe above). */
    const pollMs = Number(process.env.HARNESS_IDEXX_POLL_MS || 3_000)
    let a: SeededOrg
    let b: SeededOrg
    let practiceNameA: string
    let practiceNameB: string

    interface Named { id: string, name: string }
    interface Context { organization: Named | null, practice: Named | null, providerId: string | null, deleted: boolean }
    /* An entry as the integration's own log returns it, and as the activity log does, with what it is about. */
    interface LogEntry { id: number, createdAt: string, action: string, actorType: string, actor: string, error: string | null }
    interface ActivityEntry extends LogEntry { resourceType: string, resourceId: string, context: Context }
    interface ActivityPage { total: number, page: number, limit: number, data: ActivityEntry[] }
    interface Step { action: string, actorType: string, actor: string, error: string | null }

    const readActivity = async (query: Query): Promise<ActivityPage> =>
      expectOk<ActivityPage>(await admin.get('/admin/activity-log', query), `read the activity log with ${JSON.stringify(query)}`)
    /* Within the two organizations, and on one page. */
    const ofBoth = (query: Query = {}): Query => ({ organizations: `${a.organizationId},${b.organizationId}`, limit: 50, ...query })
    const step = ({ action, actorType, actor, error }: LogEntry): Step => ({ action, actorType, actor, error })
    const contextOf = (org: 'a' | 'b'): Context => org === 'a'
      ? { organization: { id: a.organizationId, name: nameA }, practice: { id: a.practiceId, name: practiceNameA }, providerId: 'idexx', deleted: false }
      : { organization: { id: b.organizationId, name: nameB }, practice: { id: b.practiceId, name: practiceNameB }, providerId: 'demo', deleted: true }
    /* What each organization did, oldest first, as its entries must read. B's start's error is what dmi-api writes for
     * an engine that does not answer: the start's message, and the reason its MQTT client gave. */
    const stepsOf = (org: 'a' | 'b'): Step[] => {
      const byA = { actorType: 'organization', actor: nameA, error: null }
      const byB = { actorType: 'organization', actor: nameB, error: null }
      const byAdmin = { actorType: 'admin', actor: 'Admin', error: null }
      return org === 'a'
        ? [
            { action: 'create', ...byA },
            { action: 'update', ...byA },
            { action: 'update', ...byAdmin },
            { action: 'start', ...byA },
            { action: 'update', ...byA },
            { action: 'update', ...byAdmin },
            { action: 'stop', ...byAdmin },
          ]
        : [
            { action: 'create', ...byB },
            { action: 'start', ...byAdmin, error: `Error starting integration ${b.integrationId}: The engine did not respond in time` },
            { action: 'delete', ...byB },
          ]
    }
    /* Both organizations' entries, newest first: A's create, B's create (both in beforeAll), A's six steps, B's two. */
    const bothNewestFirst = (): Array<Step & { org: 'a' | 'b' }> => {
      const [createA, ...restA] = stepsOf('a').map((entry) => ({ ...entry, org: 'a' as const }))
      const [createB, ...restB] = stepsOf('b').map((entry) => ({ ...entry, org: 'b' as const }))
      return [createA, createB, ...restA, ...restB].reverse()
    }

    beforeAll(async () => {
      const root = ApiClient.create()
      a = await seedOrganization(root, 'idexx-activity-a', {
        organizationName: nameA,
        providerId: 'idexx',
        configuration: {
          orderingBaseUrl: env.idexx.orderingBaseUrl,
          resultBaseUrl: env.idexx.resultBaseUrl,
          'X-Pims-Id': env.idexx.pimsId,
          'X-Pims-Version': env.idexx.pimsVersion,
        },
        integrationOptions: integrationOptionsA,
      })
      /* dmi-api's `demo` provider, as the fast suite seeds it: no engine here subscribes to its topics. */
      b = await seedOrganization(root, 'idexx-activity-b', { organizationName: nameB })
      practiceNameA = expectOk<{ name: string }>(await a.api.get(`/practices/${a.practiceId}`), 'read practice A').name
      practiceNameB = expectOk<{ name: string }>(await b.api.get(`/practices/${b.practiceId}`), 'read practice B').name
    }, 60_000)

    afterAll(async () => {
      /* With the Admin API, as the blocks above do: A is stopped by a test, which may have failed before. */
      if (admin != null && a?.integrationId != null) {
        await admin.post(`/admin/integrations/${a.integrationId}/stop`).catch(() => undefined)
      }
    })

    it('creating an integration logs its create, by the organization that created it', async () => {
      for (const [org, seeded] of [['a', a], ['b', b]] as Array<['a' | 'b', SeededOrg]>) {
        const log = await readActivity({ integrationId: seeded.integrationId })
        expect({ org, total: log.total, entries: log.data.map(step) }).toEqual({ org, total: 1, entries: stepsOf(org).slice(0, 1) })
      }
    })

    /* dmi-api tells the engine of an update only while the integration runs (IntegrationsService.updateJobs); either
     * way the update is one entry, by whoever sent it: the organization by its name, the admin by the jwt strategy's
     * subject. An update the engine did not fail carries no error.
     *
     * dmi-api does not wait for the engine to handle an update, and the engine's two replicas take its messages in
     * turn. So a stop sent right after one could remove the polling jobs before the update adds them again, and A
     * would poll on while dmi-api has it STOPPED, taking the results the service-control describe below seeds (the
     * mock serves one results feed to every account). Each step the engine acts on therefore has a username of its
     * own, and the next step waits until the mock has been polled with it on both channels: the engine adds the orders
     * poll last, so it is done with that step. That also shows that an update reaches a running integration's polls. */
    it("the organization's PATCH /integrations/:id and the admin's PATCH /admin/integrations/:id are each logged as an update, by who sent it, while the integration is NEW and while it runs", async () => {
      const optionsAs = (username: string): object => ({ integrationOptions: { ...integrationOptionsA, username } })
      const started = integrationOptionsA.username
      const byOrganization = `${started}-organization`
      const byAdmin = `${started}-admin`
      const polledAs = async (username: string): Promise<boolean> => {
        const polls = async (): Promise<{ results: number, orders: number }> =>
          expectOk<{ polls: Record<string, { results: number, orders: number }> }>(await mock.get('/__control__/polls'), 'read the mock poll counts')
            .polls[username] ?? { results: 0, orders: 0 }
        const both = ({ results, orders }: { results: number, orders: number }): boolean => results > 0 && orders > 0
        return both(await pollUntil(polls, both, 4 * pollMs + 10_000, 250))
      }
      const statusOf = async (): Promise<string> =>
        expectOk<{ status: string }>(await a.api.get(`/integrations/${a.integrationId}`), 'read integration A').status
      /* The last of each: the username the engine polls with once it is done with the step. */
      const steps: Array<[string, () => Promise<ApiResponse>, number, string?]> = [
        ['organization update, NEW', async () => await a.api.patch(`/integrations/${a.integrationId}`, optionsAs(started)), 200],
        ['admin update, NEW', async () => await admin.patch(`/admin/integrations/${a.integrationId}`, optionsAs(started)), 200],
        ['organization start', async () => await a.api.post(`/integrations/${a.integrationId}/start`), 201, started],
        ['organization update, RUNNING', async () => await a.api.patch(`/integrations/${a.integrationId}`, optionsAs(byOrganization)), 200, byOrganization],
        ['admin update, RUNNING', async () => await admin.patch(`/admin/integrations/${a.integrationId}`, optionsAs(byAdmin)), 200, byAdmin],
        ['admin stop', async () => await admin.post(`/admin/integrations/${a.integrationId}/stop`), 201],
      ]
      const seen: Array<{ step: string, integration: string, pollingJobs: number }> = []
      for (const [name, send, status, username] of steps) {
        const response = await send()
        expect({ step: name, status: response.status }).toEqual({ step: name, status })
        if (username != null) expect({ step: name, polledAs: username, polled: await polledAs(username) }).toEqual({ step: name, polledAs: username, polled: true })
        seen.push({ step: name, integration: await statusOf(), pollingJobs: (await repeatableJobsNaming(a.integrationId)).length })
      }
      /* The updates went to an integration in the status their names say, and the stop left nothing polling. */
      expect(seen).toEqual([
        { step: 'organization update, NEW', integration: 'NEW', pollingJobs: 0 },
        { step: 'admin update, NEW', integration: 'NEW', pollingJobs: 0 },
        { step: 'organization start', integration: 'RUNNING', pollingJobs: 2 },
        { step: 'organization update, RUNNING', integration: 'RUNNING', pollingJobs: 2 },
        { step: 'admin update, RUNNING', integration: 'RUNNING', pollingJobs: 2 },
        { step: 'admin stop', integration: 'STOPPED', pollingJobs: 0 },
      ])

      const log = expectOk<{ total: number, data: LogEntry[] }>(
        await admin.get(`/admin/integrations/${a.integrationId}/log`, { limit: 50 }),
        'read the log of integration A',
      )
      console.log(`[idexx-scenario] integration A's log -> ${JSON.stringify(log)}`)
      expect({ total: log.total, entries: log.data.map(step) }).toEqual({ total: 7, entries: [...stepsOf('a')].reverse() })
    }, 3 * (4 * pollMs + 10_000) + 60_000)

    /* The engine timeout is the loop's (ENGINE_RESPONSE_TIMEOUT, 10 s): the start fails then, and its entry carries the
     * error dmi-api answers with. Deleting a provider configuration soft-deletes its integrations and logs their
     * delete (dmi-api#306). The practice is soft-deleted as well, so that all three rows the activity log joins for
     * B's entries are deleted ones. That is done in MySQL, as the practice delete does it (`deletedAt`), because the
     * organization's route for it, DELETE /practices/:id, answers 404 "The practice doesn't exist" to the
     * organization that owns the practice (nominal-systems/dmi-api#437, pinned by the tripwires at the end of this
     * describe). */
    it("an admin start no engine answers is logged with its error; deleting B's provider configuration logs the delete", async () => {
      const started = await admin.post(`/admin/integrations/${b.integrationId}/start`)
      expect({ status: started.status, body: started.body }).toEqual({
        status: 400,
        body: { error: `Error starting integration ${b.integrationId}` },
      })
      const deletedConfiguration = await b.api.delete(`/providers/demo/configurations/${b.providerConfigurationId}`)
      const deletedPractice = await query<any>('UPDATE `practice` SET `deletedAt` = CURRENT_TIMESTAMP(6) WHERE `id` = ? AND `deletedAt` IS NULL', [b.practiceId])
      expect({
        configuration: deletedConfiguration.status,
        practicesDeleted: (deletedPractice as unknown as { affectedRows: number }).affectedRows,
      }).toEqual({ configuration: 204, practicesDeleted: 1 })

      const log = expectOk<{ total: number, data: LogEntry[] }>(
        await admin.get(`/admin/integrations/${b.integrationId}/log`, { limit: 50 }),
        'read the log of integration B',
      )
      console.log(`[idexx-scenario] integration B's log -> ${JSON.stringify(log)}`)
      expect({ total: log.total, entries: log.data.map(step) }).toEqual({ total: 3, entries: [...stepsOf('b')].reverse() })
    }, 60_000)

    it("the activity log lists both organizations' entries newest first, each whole: the integration, its practice, organization and provider", async () => {
      const page = await readActivity(ofBoth())
      console.log(`[idexx-scenario] activity log of A and B -> ${JSON.stringify(page)}`)
      const expected = bothNewestFirst().map(({ org, ...entry }) => ({
        id: expect.any(Number),
        createdAt: expect.any(String),
        resourceType: 'integration',
        resourceId: org === 'a' ? a.integrationId : b.integrationId,
        ...entry,
        context: contextOf(org),
      }))
      expect({ total: page.total, page: page.page, limit: page.limit, data: page.data }).toEqual({ total: 10, page: 1, limit: 50, data: expected })
      /* Newest first by its time, and every time within a few minutes of now, not ahead of it either. */
      const times = page.data.map((entry) => Date.parse(entry.createdAt))
      expect({
        everyTimeRecent: times.every((time) => Number.isFinite(time) && Math.abs(Date.now() - time) < 10 * 60_000),
        newestFirst: times.every((time, index) => index === 0 || time <= times[index - 1]),
      }).toEqual({ everyTimeRecent: true, newestFirst: true })
    })

    /* The point of nominal-systems/dmi-api#435's first gap: a deleted integration leaves the Integrations table, and its
     * log stays readable here with the practice, organization and provider it had, though all three rows are deleted
     * ones (the joins are made with withDeleted()). */
    it("a deleted integration's entries keep their practice, organization and provider, and say deleted: true", async () => {
      for (const [org, seeded] of [['b', b], ['a', a]] as Array<['a' | 'b', SeededOrg]>) {
        const page = await readActivity({ integrationId: seeded.integrationId })
        expect({ org, contexts: page.data.map((entry) => entry.context) }).toEqual({
          org,
          contexts: stepsOf(org).map(() => contextOf(org)),
        })
      }
    })

    it("each filter keeps exactly the entries it matches, and drops the other organization's", async () => {
      const all = bothNewestFirst()
      const where = (keep: (entry: Step & { org: 'a' | 'b' }) => boolean): Array<Step & { org: 'a' | 'b' }> => all.filter(keep)
      const cases: Array<[string, Query, Array<Step & { org: 'a' | 'b' }>]> = [
        ['organizations=A', { organizations: a.organizationId, limit: 50 }, where(({ org }) => org === 'a')],
        ['organizations=B', { organizations: b.organizationId, limit: 50 }, where(({ org }) => org === 'b')],
        ['practices=A', { practices: a.practiceId, limit: 50 }, where(({ org }) => org === 'a')],
        ['practices=B (deleted)', { practices: b.practiceId, limit: 50 }, where(({ org }) => org === 'b')],
        ['integrationId=A', { integrationId: a.integrationId, limit: 50 }, where(({ org }) => org === 'a')],
        ['providers=idexx', ofBoth({ providers: 'idexx' }), where(({ org }) => org === 'a')],
        ['providers=demo', ofBoth({ providers: 'demo' }), where(({ org }) => org === 'b')],
        ['actions=update', ofBoth({ actions: 'update' }), where(({ action }) => action === 'update')],
        ['actions=start,delete', ofBoth({ actions: 'start,delete' }), where(({ action }) => action === 'start' || action === 'delete')],
        ['actorTypes=admin', ofBoth({ actorTypes: 'admin' }), where(({ actorType }) => actorType === 'admin')],
        ['actorTypes=organization', ofBoth({ actorTypes: 'organization' }), where(({ actorType }) => actorType === 'organization')],
        ['result=error', ofBoth({ result: 'error' }), where(({ error }) => error !== null)],
        ['result=ok', ofBoth({ result: 'ok' }), where(({ error }) => error === null)],
        ['organizations=A, actions=update, actorTypes=admin', { organizations: a.organizationId, actions: 'update', actorTypes: 'admin', limit: 50 },
          where(({ org, action, actorType }) => org === 'a' && action === 'update' && actorType === 'admin')],
      ]
      /* Every case read first and asserted at once, keyed by the filter, so that a failure names each case that
       * differs, and one filter's regression cannot hide another's. */
      const received: Record<string, { total: number, entries: Array<Step & { org: string }> }> = {}
      for (const [filter, query] of cases) {
        const page = await readActivity(query)
        received[filter] = {
          total: page.total,
          entries: page.data.map((entry) => ({ org: entry.resourceId === a.integrationId ? 'a' : entry.resourceId === b.integrationId ? 'b' : entry.resourceId, ...step(entry) })),
        }
      }
      expect(received).toEqual(Object.fromEntries(cases.map(([filter, , expected]) => [filter, { total: expected.length, entries: expected }])))
    })

    /* The filter is a substring match (LIKE '%…%'), with the term's own `_`, `%` and `!` escaped by `!`. A's name holds
     * all three. The first three terms hold one each, so that a filter which escapes two of them is caught by the
     * third; the last is all of them, across the whole log. B's name matches each term only as an unescaped pattern,
     * which MySQL is asked first: a filter that did not escape that character would list B's entries. */
    it('the actor filter matches LIKE wildcards and its escape character as themselves, each of them', async () => {
      const terms: Array<[string, Query]> = [
        ['a_b', ofBoth({ actor: 'a_b' })],
        ['b%c', ofBoth({ actor: 'b%c' })],
        ['c!d', ofBoth({ actor: 'c!d' })],
        [actorFragment, { actor: actorFragment, limit: 50 }],
      ]
      const unescapedMatchesB: Record<string, boolean> = {}
      const received: Record<string, unknown> = {}
      for (const [term, params] of terms) {
        const [row] = await query<{ b: number }>("SELECT ? LIKE ? ESCAPE '!' AS b", [nameB, `%${term}%`])
        unescapedMatchesB[term] = Number(row.b) === 1
        const page = await readActivity(params)
        received[term] = { total: page.total, entries: page.data.map((entry) => ({ integration: entry.resourceId, ...step(entry) })) }
      }
      const every = <T>(value: T): Record<string, T> => Object.fromEntries(terms.map(([term]) => [term, value]))
      expect(unescapedMatchesB).toEqual(every(true))
      expect(received).toEqual(every({
        total: 4,
        entries: [...stepsOf('a')].reverse().filter(({ actor }) => actor === nameA).map((entry) => ({ integration: a.integrationId, ...entry })),
      }))
    })

    it('page 2 is the matching slice of the whole list, a page past the end is empty, and a limit of 100 is taken', async () => {
      const all = await readActivity(ofBoth())
      const second = await readActivity(ofBoth({ limit: 3, page: 2 }))
      const pastTheEnd = await readActivity(ofBoth({ limit: 3, page: 5 }))
      const hundred = await readActivity(ofBoth({ limit: 100 }))
      expect({
        second: { total: second.total, page: second.page, limit: second.limit, ids: second.data.map((entry) => entry.id) },
        pastTheEnd: { total: pastTheEnd.total, page: pastTheEnd.page, limit: pastTheEnd.limit, data: pastTheEnd.data },
        hundred: { total: hundred.total, limit: hundred.limit, ids: hundred.data.map((entry) => entry.id) },
      }).toEqual({
        second: { total: 10, page: 2, limit: 3, ids: all.data.slice(3, 6).map((entry) => entry.id) },
        pastTheEnd: { total: 10, page: 5, limit: 3, data: [] },
        hundred: { total: 10, limit: 100, ids: all.data.map((entry) => entry.id) },
      })
    })

    /* The range is bounded as GET /admin/events's is (31 days, and an hour for a change of daylight saving time), and
     * a page at 100 entries. Half an hour either side of that bound. */
    it('a range over 31 days and an hour, a start after its end and a limit over 100 are refused with 400, saying why; 31 days and a half-hour are taken', async () => {
      const now = Date.now()
      const day = 24 * 60 * 60_000
      const minute = 60_000
      const iso = (ms: number): string => new Date(ms).toISOString()
      const cases: Array<[string, Query]> = [
        ['31 days and 90 minutes', ofBoth({ startDate: iso(now - 31 * day - 90 * minute), endDate: iso(now) })],
        ['31 days and 30 minutes', ofBoth({ startDate: iso(now - 31 * day - 30 * minute), endDate: iso(now) })],
        ['start after end', ofBoth({ startDate: iso(now), endDate: iso(now - day) })],
        ['limit 101', ofBoth({ limit: 101 })],
      ]
      /* dmi-api's error envelope: `errors` lists the reasons, `message` repeats a single one, and a validation failure's
       * `message` is the exception's generic one. */
      const answers: Array<{ request: string, status: number, message?: unknown, errors?: unknown }> = []
      for (const [request, params] of cases) {
        const response = await admin.get('/admin/activity-log', params)
        answers.push(response.status === 200
          ? { request, status: response.status }
          : { request, status: response.status, message: response.body?.message, errors: response.body?.errors })
      }
      expect(answers).toEqual([
        { request: '31 days and 90 minutes', status: 400, message: 'Date range cannot exceed 31 days', errors: ['Date range cannot exceed 31 days'] },
        { request: '31 days and 30 minutes', status: 200 },
        { request: 'start after end', status: 400, message: 'startDate must be before or equal to endDate', errors: ['startDate must be before or equal to endDate'] },
        { request: 'limit 101', status: 400, message: 'Bad Request Exception', errors: ['limit must not be greater than 100'] },
      ])
    })

    it("the activity log refuses a request without an admin token, and an organization's API key is none", async () => {
      const anonymous = await ApiClient.create().get('/admin/activity-log')
      const withApiKey = await a.api.get('/admin/activity-log')
      const refusal = (response: ApiResponse): { status: number, message: unknown, errors: unknown, data: unknown } =>
        ({ status: response.status, message: response.body?.message, errors: response.body?.errors, data: response.body?.data })
      expect({ anonymous: refusal(anonymous), withApiKey: refusal(withApiKey) }).toEqual({
        anonymous: { status: 401, message: 'Unauthorized', errors: ['Unauthorized'], data: undefined },
        withApiKey: { status: 401, message: 'Unauthorized', errors: ['Unauthorized'], data: undefined },
      })
    })

    /* The practice picker of the activity log's filters: by default the Admin API lists only practices with a running
     * integration, and with includeInactive=true every practice, a deleted one too, without its integrations (whose
     * options would be decrypted to be served). Only then does it say when a practice was deleted (`deletedAt`). The loop's own practice, whose integration runs, is the one the
     * default does list. */
    it('GET /admin/practices?includeInactive=true lists a practice whose integration is stopped and a deleted one, with its deletedAt and without integrations; the default lists neither', async () => {
      const loopStatus = expectOk<{ status: string }>(await org.api.get(`/integrations/${org.integrationId}`), "read the loop's integration").status
      expect({ loopIntegration: loopStatus }).toEqual({ loopIntegration: 'RUNNING' })

      const ids = [a.practiceId, b.practiceId, org.practiceId].join(',')
      const listed = async (params: Query): Promise<{ ids: string[], deletedAt: Record<string, unknown>, text: string, integrations: boolean }> => {
        const response = await admin.get('/admin/practices', { ids, limit: 50, ...params })
        const body = expectOk<{ data: Array<{ id: string, deletedAt?: unknown, integrations?: unknown }> }>(response, `list practices with ${JSON.stringify(params)}`)
        const deletedAt = Object.fromEntries(body.data.map((practice) => [practice.id, 'deletedAt' in practice ? practice.deletedAt : 'absent']))
        return { ids: body.data.map((practice) => practice.id).sort(), deletedAt, text: response.text, integrations: body.data.some((practice) => practice.integrations !== undefined) }
      }
      const byDefault = await listed({})
      const inactiveToo = await listed({ includeInactive: true })
      expect({
        byDefault: byDefault.ids,
        byDefaultDeletedAt: byDefault.deletedAt,
        inactiveToo: inactiveToo.ids,
        inactiveTooDeletedAt: inactiveToo.deletedAt,
        inactiveTooHasIntegrations: inactiveToo.integrations,
        inactiveTooHasIntegrationOptions: inactiveToo.text.includes('integrationOptions'),
      }).toEqual({
        byDefault: [org.practiceId],
        byDefaultDeletedAt: { [org.practiceId]: 'absent' },
        inactiveToo: [a.practiceId, b.practiceId, org.practiceId].sort(),
        inactiveTooDeletedAt: { [a.practiceId]: null, [b.practiceId]: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), [org.practiceId]: null },
        inactiveTooHasIntegrations: false,
        inactiveTooHasIntegrationOptions: false,
      })
    })

    /* Without a range the log reads the last 7 days. Two of B's entries are moved back in MySQL, its create by 7 days
     * and an hour and its start by 7 days less an hour: the default leaves out the first and keeps the second, and a
     * range back 9 days lists both. After the tests that read B's entries where they were made. */
    it('by default the log reads the last 7 days: an entry an hour older than that is left out and one an hour younger is not, and a range back 9 days lists both', async () => {
      const moved: number[] = []
      for (const [action, hours] of [['create', 7 * 24 + 1], ['start', 7 * 24 - 1]] as Array<[string, number]>) {
        const result = await query<any>(
          'UPDATE `integration_log_entry` SET `createdAt` = DATE_SUB(`createdAt`, INTERVAL ? HOUR) WHERE `integrationId` = ? AND `action` = ?',
          [hours, b.integrationId, action],
        )
        moved.push((result as unknown as { affectedRows: number }).affectedRows)
      }
      expect(moved).toEqual([1, 1])

      const day = 24 * 60 * 60_000
      const now = Date.now()
      const actions = async (params: Query): Promise<string[]> =>
        (await readActivity({ organizations: b.organizationId, limit: 50, ...params })).data.map((entry) => entry.action)
      expect({
        byDefault: await actions({}),
        backNineDays: await actions({ startDate: new Date(now - 9 * day).toISOString(), endDate: new Date(now).toISOString() }),
        fromNineToSevenDaysBack: await actions({ startDate: new Date(now - 9 * day).toISOString(), endDate: new Date(now - 7 * day).toISOString() }),
      }).toEqual({
        byDefault: ['delete', 'start'],
        backNineDays: ['delete', 'start', 'create'],
        fromNineToSevenDaysBack: ['create'],
      })
    })

    /* One integration's entries are few, so a read of one (`integrationId`) has neither the 7-day default nor the
     * 31-day limit: the integration's whole log can be opened from its log in the Admin UI. The dates it is given still
     * count. It reads B's entries as the test above moved them: `create` 7 days and an hour back, `start` an hour short of 7
     * days. */
    it('for one integration the log reads everything: no 7-day default, no 31-day limit, and the dates given still bound it', async () => {
      const day = 24 * 60 * 60_000
      const back = (days: number): string => new Date(Date.now() - days * day).toISOString()
      const actions = async (params: Query): Promise<string[]> =>
        (await readActivity({ integrationId: b.integrationId, limit: 50, ...params })).data.map((entry) => entry.action)
      const reversed = await admin.get('/admin/activity-log', { integrationId: b.integrationId, startDate: back(0), endDate: back(1) })
      expect({
        noDates: await actions({}),
        fortyDays: await actions({ startDate: back(40), endDate: back(0) }),
        onlyStart: await actions({ startDate: back(7) }),
        onlyEnd: await actions({ endDate: back(7) }),
        startAfterEnd: { status: reversed.status, message: reversed.body?.message },
      }).toEqual({
        noDates: ['delete', 'start', 'create'],
        fortyDays: ['delete', 'start', 'create'],
        onlyStart: ['delete', 'start'],
        onlyEnd: ['create'],
        startAfterEnd: { status: 400, message: 'startDate must be before or equal to endDate' },
      })
    })

    /* nominal-systems/dmi-api#437: the organization's own practice routes that look the practice up by its
     * organization. PracticesService passes the organization the API-key guard loaded as the condition
     * (`where: { …, organization }`), and TypeORM 0.3 compares each of its properties, its createdAt and updatedAt
     * among them: JavaScript dates, in whole milliseconds, against `datetime(6)` columns that keep microseconds. So
     * the lookup finds nothing: DELETE /practices/:id answers 404 "The practice doesn't exist" to the organization
     * that owns the practice, and POST /practices takes a name the organization already uses. That is why B's
     * practice is soft-deleted in MySQL above.
     *
     * The tripwires below wait for the fix; this test is their live path: the organization creates a practice of its
     * own and reads it back, the steps the tripwires start from. The duplicate name comes first, because a practice
     * that has been deleted no longer holds its name.
     *
     * The lookup does find the practice when the organization's timestamps happen to be whole milliseconds (one insert
     * sets both, so about one run in a thousand), and the tripwires would then report a fix that is not there. So this
     * test first moves such a createdAt by a microsecond. */
    const practiceNameC = `practice-activity-${run}-c`
    let practiceIdC: string
    it("an organization creates a practice of its own and reads it back (the tripwires' path, nominal-systems/dmi-api#437)", async () => {
      await query(
        'UPDATE `organization` SET `createdAt` = `createdAt` + INTERVAL 1 MICROSECOND WHERE `id` = ? AND MICROSECOND(`createdAt`) % 1000 = 0',
        [a.organizationId],
      )
      practiceIdC = expectOk<{ id: string }>(await a.api.post('/practices', { name: practiceNameC }), 'create practice C').id
      const read = await a.api.get(`/practices/${practiceIdC}`)
      expect({ status: read.status, name: read.body?.name }).toEqual({ status: 200, name: practiceNameC })
    })

    tripwire('dmi-api#437', "POST /practices refuses a name the organization already uses, with 409", async () => {
      const again = await a.api.post('/practices', { name: practiceNameC })
      expect({ status: again.status, message: again.body?.message }).toEqual({
        status: 409,
        message: `A practice with the name "${practiceNameC}" already exists within the organization`,
      })
    })

    tripwire('dmi-api#437', "DELETE /practices/:id deletes the organization's own practice: 204, then 404", async () => {
      const deleted = await a.api.delete(`/practices/${practiceIdC}`)
      const read = await a.api.get(`/practices/${practiceIdC}`)
      expect({ deleted: deleted.status, readAfter: read.status }).toEqual({ deleted: 204, readAfter: 404 })
    })
  })

  /* dmi-api#342: the Admin UI removes an integration (its Remove action, dmi-api-admin-ui#156) with dmi-api's
   * DELETE /admin/integrations/:id, which asks the engine to stop the integration, soft-deletes it and writes the delete
   * to its log. The UI offers it only for a STOPPED or NEW integration, and its confirmation dialog promises what this
   * block pins from the caller's side: the integration can never be started again, from the Admin API or with the
   * organization's key (the list's batch start calls the per-integration start route); it is gone from the Admin API's
   * integrations list and from the organization's GET /integrations; the PIMS is not told, and an order it still sends
   * through the integration is refused; and the log records the delete with the admin's name. Its orders stay in DMI,
   * but today the PIMS can neither read nor cancel them: the tripwire at the end (dmi-api#434). Another organization's
   * key cannot delete an integration that is not its own.
   *
   * Three integrations of one organization, each with an IDEXX username of its own, so that the mock's poll counts
   * (GET /__control__/polls) tell them apart. `removed` polls, takes an order, and is stopped and then removed from the
   * Admin API, as the UI does it. `running` is removed while it still polls: the route stops it in the engine itself, and
   * only an integration that is still polling can show that it did. `deleted` is stopped and then deleted with the
   * organization's own key (DELETE /integrations/:id), the route the PIMS would call to remove one itself. That the admin
   * route answers 200 when the engine's stop fails, which is why the UI asks for a stop first, is pinned in the fast
   * suite (engine-failures.e2e.ts), where no engine answers.
   *
   * Last in the loop's describe, for the reason the blocks above are: its integrations poll the mock while they run.
   * Nothing here seeds a result, and each integration is stopped before the block ends. */
  describe('an integration removed from either API cannot be read, started, listed or ordered through again, and the engine stops polling for it (dmi-api#342)', () => {
    const pollMs = Number(process.env.HARNESS_IDEXX_POLL_MS || 3_000)
    /* Unique per run, as in the dmi-api#424 block, so that a warm rerun never counts a previous run's polls. */
    const run = randomUUID().slice(0, 8)
    const usernames = { removed: `remove-${run}`, running: `remove-running-${run}`, deleted: `remove-own-${run}` }
    const notFound = { status: 404, message: 'The integration was not found' }
    let owner: SeededOrg
    let organizationName: string
    let removedId: string
    let runningId: string
    let deletedId: string
    /* The order placed through `removed` before it was removed, and what its results read answered then. */
    let removedOrderId: string
    let liveResults: { status: number, message: unknown }

    interface PollCounts { results: number, orders: number }
    const pollsOf = async (username: string): Promise<PollCounts> => {
      const { polls } = expectOk<{ polls: Record<string, PollCounts> }>(
        await mock.get('/__control__/polls'),
        'read the mock poll counts',
      )
      return polls[username] ?? { results: 0, orders: 0 }
    }
    const pollsOfBoth = async (): Promise<{ removed: PollCounts, running: PollCounts }> =>
      ({ removed: await pollsOf(usernames.removed), running: await pollsOf(usernames.running) })

    interface LogEntry { action: string, actorType: string, actor: string, error: string | null }
    const readLog = async (integrationId: string): Promise<{ total: number, entries: LogEntry[] }> => {
      const log = expectOk<{ total: number, data: LogEntry[] }>(
        await admin.get(`/admin/integrations/${integrationId}/log`, { limit: 50 }),
        'read the integration log',
      )
      return { total: log.total, entries: log.data.map(({ action, actorType, actor, error }) => ({ action, actorType, actor, error })) }
    }

    /* The organization's integrations as each API lists them, by id. */
    const listed = async (): Promise<{ admin: string[], organization: string[] }> => {
      const adminList = expectOk<{ data: Array<{ id: string }> }>(
        await admin.get('/admin/integrations', { organizations: owner.organizationId, limit: 50 }),
        "list the organization's integrations from the Admin API",
      )
      const ownList = expectOk<Array<{ id: string }>>(
        await owner.api.get('/integrations'),
        "list the organization's integrations with its key",
      )
      return {
        admin: adminList.data.map((integration) => integration.id).sort(),
        organization: ownList.map((integration) => integration.id).sort(),
      }
    }

    /* An answer as one value, so that a red names the route, its status and its message together. */
    const answer = (route: string, response: ApiResponse): { route: string, status: number, message: unknown } =>
      ({ route, status: response.status, message: response.body?.message })

    beforeAll(async () => {
      const idexxOptions = (username: string): Record<string, unknown> =>
        ({ username, password: env.idexx.password, locale: env.idexx.locale })
      owner = await seedOrganization(ApiClient.create(), 'idexx-remove', {
        providerId: 'idexx',
        configuration: {
          orderingBaseUrl: env.idexx.orderingBaseUrl,
          resultBaseUrl: env.idexx.resultBaseUrl,
          'X-Pims-Id': env.idexx.pimsId,
          'X-Pims-Version': env.idexx.pimsVersion,
        },
        integrationOptions: idexxOptions(usernames.removed),
      })
      removedId = owner.integrationId
      const another = async (username: string): Promise<string> => expectOk<{ id: string }>(
        await owner.api.post('/integrations', {
          practiceId: owner.practiceId,
          providerConfigurationId: owner.providerConfigurationId,
          integrationOptions: idexxOptions(username),
        }),
        'create another integration',
      ).id
      runningId = await another(usernames.running)
      deletedId = await another(usernames.deleted)
      organizationName = expectOk<{ name: string }>(
        await owner.jwt.get(`/organizations/${owner.organizationId}`),
        'read the organization',
      ).name
    }, 60_000)

    afterAll(async () => {
      /* With the Admin API's forced stop, which finds a deleted integration too, so that an integration still polling
       * stops with this block and the next describe does not share the mock's results feed with it. It asks the engine
       * only for an integration not recorded as STOPPED: one whose delete skipped its stop, or whose stop failed, which
       * leaves the integration RUNNING. For one already STOPPED it answers 201 and asks nothing, so an engine that
       * answered the stop and kept polling is not ended here; the poll check below is what shows that. */
      for (const id of [removedId, runningId, deletedId]) {
        if (admin != null && id != null) {
          await admin.post(`/admin/integrations/${id}/stop`, undefined, { force: true }).catch(() => undefined)
        }
      }
    })

    it('the organization\'s integrations are listed, two of them poll the provider, and one takes an order', async () => {
      for (const id of [removedId, runningId]) {
        const response = await admin.post(`/admin/integrations/${id}/start`)
        expect({ status: response.status, body: response.body }).toEqual({ status: 201, body: { ok: 'Integration started' } })
      }
      const polls = await pollUntil(
        pollsOfBoth,
        (counts) => Object.values(counts).every(({ results, orders }) => results > 0 && orders > 0),
        4 * pollMs + 15_000,
        500,
      )
      console.log(`[idexx-scenario] polls before the removals -> ${JSON.stringify(polls)}`)
      expect({
        removed: { resultsPolled: polls.removed.results > 0, ordersPolled: polls.removed.orders > 0 },
        running: { resultsPolled: polls.running.results > 0, ordersPolled: polls.running.orders > 0 },
      }).toEqual({
        removed: { resultsPolled: true, ordersPolled: true },
        running: { resultsPolled: true, ordersPolled: true },
      })

      const payload = refMappedOrderPayload({ testCodes: [{ code: serviceCode }], devices: [deviceSerial], integrationId: removedId })
      const created = expectOk<{ id: string, externalId: string }>(
        await owner.api.post('/orders', payload),
        'place an order through the integration to be removed',
      )
      removedOrderId = created.id
      /* IDEXX received it: the positive control for the refused order's lookup below. */
      const received = expectOk<{ idexxOrderId: string }>(
        await mock.get(`/__control__/orders/${payload.requisitionId as string}`),
        'read the order from the mock control plane',
      )
      expect(received.idexxOrderId).toBe(created.externalId)
      /* What the PIMS reads for the order while its integration is live, for the dmi-api#434 tripwire below. */
      const read = await owner.api.get(`/orders/${removedOrderId}`)
      const results = await owner.api.get(`/orders/${removedOrderId}/result.json`)
      liveResults = { status: results.status, message: results.body?.message }
      console.log(`[idexx-scenario] the order before the removal -> read ${read.status}, results ${JSON.stringify(liveResults)}`)
      expect(read.status).toBe(200)

      const all = [removedId, runningId, deletedId].sort()
      expect(await listed()).toEqual({ admin: all, organization: all })
    }, 4 * pollMs + 60_000)

    /* As the Admin UI does it: a stop, then the delete, which answers 200 with no body. */
    it('stopped and then removed as the admin: 200, with an empty body', async () => {
      const stopped = await admin.post(`/admin/integrations/${removedId}/stop`)
      expect({ status: stopped.status, body: stopped.body }).toEqual({ status: 201, body: { ok: 'Integration stopped' } })

      const removed = await admin.delete(`/admin/integrations/${removedId}`)
      expect({ status: removed.status, text: removed.text }).toEqual({ status: 200, text: '' })
    }, 30_000)

    /* "It can never be started again": not from its page (the Admin API's start), not by the list's batch start (the
     * same route, once per integration), not by a restart, and not with the organization's key. Neither API reads it
     * either. That the refused starts did not reach the engine is in the poll check below. */
    it('neither API can read, start or restart it again: 404', async () => {
      const answers = [
        answer('admin read', await admin.get(`/admin/integrations/${removedId}`)),
        answer('admin start', await admin.post(`/admin/integrations/${removedId}/start`)),
        answer('organization read', await owner.api.get(`/integrations/${removedId}`)),
        answer('organization start', await owner.api.post(`/integrations/${removedId}/start`)),
        answer('admin restart', await admin.post(`/admin/integrations/${removedId}/restart`)),
        answer('organization restart', await owner.api.post(`/integrations/${removedId}/restart`)),
      ]
      expect(answers).toEqual(
        ['admin read', 'admin start', 'organization read', 'organization start', 'admin restart', 'organization restart']
          .map((route) => ({ route, ...notFound })),
      )
    })

    /* The organization's two other integrations are still listed, so an empty or broken list cannot pass for this. */
    it("it is in neither the Admin API's integrations list nor the organization's", async () => {
      const left = [runningId, deletedId].sort()
      expect(await listed()).toEqual({ admin: left, organization: left })
    })

    /* The PIMS is not told of the removal. An order it still sends through the integration is refused before the
     * engine is asked, so IDEXX never sees it. */
    it('an order the PIMS still sends through it is refused with 404, and does not reach IDEXX', async () => {
      const payload = refMappedOrderPayload({ testCodes: [{ code: serviceCode }], devices: [deviceSerial], integrationId: removedId })
      const response = await owner.api.post('/orders', payload)
      expect(answer('order', response)).toEqual({ route: 'order', ...notFound })
      expect((await mock.get(`/__control__/orders/${payload.requisitionId as string}`)).status).toBe(404)
    })

    /* "Its orders stay in DMI": the removal deletes none of them, and the order is still the integration's. Without this
     * check, a removal that took the orders with it would show only as the dmi-api#434 tripwire firing, as if that
     * defect were fixed. */
    it('its order stays in DMI, still under the removed integration', async () => {
      const rows = await query<{ id: string, integrationId: string }>(
        'SELECT `id`, `integrationId` FROM `order` WHERE `id` = ?',
        [removedOrderId],
      )
      expect(rows.map(({ id, integrationId }) => ({ id, integrationId }))).toEqual([{ id: removedOrderId, integrationId: removedId }])
    })

    /* The log (dmi-api#306), newest first: the delete, by the admin (`Admin`, the jwt strategy's subject), with no
     * error, since the engine answered the stop; then the stop and the start before it; and first of all its create, by
     * the organization that made it (dmi-api#436). */
    it("its log's newest entry is the delete, by the admin, with no error", async () => {
      expect(await readLog(removedId)).toEqual({
        total: 4,
        entries: [
          { action: 'delete', actorType: 'admin', actor: 'Admin', error: null },
          { action: 'stop', actorType: 'admin', actor: 'Admin', error: null },
          { action: 'start', actorType: 'admin', actor: 'Admin', error: null },
          { action: 'create', actorType: 'organization', actor: organizationName, error: null },
        ],
      })
    })

    it('a second delete answers 404, and adds nothing to the log', async () => {
      expect(answer('admin delete', await admin.delete(`/admin/integrations/${removedId}`)))
        .toEqual({ route: 'admin delete', ...notFound })
      expect((await readLog(removedId)).total).toBe(4)
    })

    /* The route stops the integration in the engine (the engine's Remove), not only in dmi-api's database. `running` is
     * removed while it polls, and from then on neither it nor `removed`, whose refused starts above must not have
     * reached the engine, may poll again.
     *
     * The race: a poll the engine had already taken up when the Remove arrived can still reach the mock after the
     * delete has answered. The engine answers the Remove only once it has removed the repeatable jobs, so nothing is
     * scheduled after that answer; a poll already under way reaches the mock within milliseconds, and a run that was
     * already queued runs at most one interval later and schedules no other. So the counts are taken one interval and
     * two seconds after the delete answered, and must not move in the three intervals after that. An integration whose
     * jobs were left in place polls about three times on each channel in that window. */
    it('removed while it still polls: 200, and from then on the engine polls for neither integration', async () => {
      const before = await pollsOf(usernames.running)
      const polling = await pollUntil(
        async () => await pollsOf(usernames.running),
        ({ results, orders }) => results > before.results && orders > before.orders,
        2 * pollMs + 10_000,
        500,
      )
      expect({ resultsPolled: polling.results > before.results, ordersPolled: polling.orders > before.orders })
        .toEqual({ resultsPolled: true, ordersPolled: true })

      const removed = await admin.delete(`/admin/integrations/${runningId}`)
      expect({ status: removed.status, text: removed.text }).toEqual({ status: 200, text: '' })

      await sleep(pollMs + 2_000)
      const settled = await pollsOfBoth()
      await sleep(3 * pollMs)
      const later = await pollsOfBoth()
      console.log(`[idexx-scenario] polls after the removals -> ${JSON.stringify(settled)}, three intervals later ${JSON.stringify(later)}`)
      expect(later).toEqual(settled)

      expect((await readLog(runningId)).entries).toEqual([
        { action: 'delete', actorType: 'admin', actor: 'Admin', error: null },
        { action: 'start', actorType: 'admin', actor: 'Admin', error: null },
        { action: 'create', actorType: 'organization', actor: organizationName, error: null },
      ])
    }, 6 * pollMs + 40_000)

    /* The organization's own delete, DELETE /integrations/:id with its API key: the route the PIMS would call to remove
     * an integration itself. Stopped first with the same key, as the Admin UI requires. It answers 204; the same reads,
     * starts and restarts as after the admin's delete answer 404 afterwards, as does a second delete; it leaves both
     * lists; and the log names the organization. */
    it("the organization's own delete: 204, then 404, out of both lists, and logged under the organization's name; another organization's key cannot delete it", async () => {
      for (const [action, ok] of [['start', 'Integration started'], ['stop', 'Integration stopped']]) {
        const response = await owner.api.post(`/integrations/${deletedId}/${action}`)
        expect({ action, status: response.status, body: response.body }).toEqual({ action, status: 201, body: { ok } })
      }
      /* Another organization (the loop's own) cannot delete it: for its key the integration does not exist. It stays
       * listed for its owner. */
      expect(answer("another organization's delete", await org.api.delete(`/integrations/${deletedId}`)))
        .toEqual({ route: "another organization's delete", ...notFound })
      expect(await listed()).toEqual({ admin: [deletedId], organization: [deletedId] })

      const deleted = await owner.api.delete(`/integrations/${deletedId}`)
      expect({ status: deleted.status, text: deleted.text }).toEqual({ status: 204, text: '' })

      const answers = [
        answer('admin read', await admin.get(`/admin/integrations/${deletedId}`)),
        answer('admin start', await admin.post(`/admin/integrations/${deletedId}/start`)),
        answer('organization read', await owner.api.get(`/integrations/${deletedId}`)),
        answer('organization start', await owner.api.post(`/integrations/${deletedId}/start`)),
        answer('admin restart', await admin.post(`/admin/integrations/${deletedId}/restart`)),
        answer('organization restart', await owner.api.post(`/integrations/${deletedId}/restart`)),
        answer('organization delete', await owner.api.delete(`/integrations/${deletedId}`)),
      ]
      expect(answers).toEqual(
        ['admin read', 'admin start', 'organization read', 'organization start', 'admin restart', 'organization restart',
          'organization delete'].map((route) => ({ route, ...notFound })),
      )
      expect(await listed()).toEqual({ admin: [], organization: [] })

      expect(await readLog(deletedId)).toEqual({
        total: 4,
        entries: [
          { action: 'delete', actorType: 'organization', actor: organizationName, error: null },
          { action: 'stop', actorType: 'organization', actor: organizationName, error: null },
          { action: 'start', actorType: 'organization', actor: organizationName, error: null },
          { action: 'create', actorType: 'organization', actor: organizationName, error: null },
        ],
      })
    }, 60_000)

    /* Tripwire (dmi-api#434). The removed integration's order stays in DMI, and the PIMS still holds its id. Reading it
     * (GET /orders/:id), asking for its results (GET /orders/:id/result.json) and cancelling it (DELETE /orders/:id)
     * must not fail because the integration was removed. Today each answers 500: once the integration is soft-deleted,
     * the order's `integration` relation loads as null, and getOrder, getOrderResults and cancelOrder in dmi-api's
     * orders.service.ts destructure it. What they should answer is dmi-api#434's to decide, so the read and the cancel
     * are held only to "not a 5xx".
     *
     * The results read is held to what it answered while the integration was live. result.json asks the engine for the
     * order's results, and for this order, which has none, that answer is already a 500 before the removal (an engine
     * defect, tracked privately). So the results read passes as "not a 5xx" or as that same answer, and stays red only
     * for a failure the removal caused.
     *
     * One tripwire for the three routes: it fires once none of them fails because of the removal, so a fix of only some
     * of them leaves it silent. The Admin UI's remove dialog states that the PIMS can no longer cancel or read these
     * orders: whoever fixes dmi-api#434 updates that text too. */
    tripwire('dmi-api#434', "the removed integration's order is read, asked for its results and cancelled without a failure the removal caused", async () => {
      const answers = {
        read: await owner.api.get(`/orders/${removedOrderId}`),
        results: await owner.api.get(`/orders/${removedOrderId}/result.json`),
        cancel: await owner.api.delete(`/orders/${removedOrderId}`),
      }
      const seen = Object.fromEntries(Object.entries(answers).map(([route, response]) =>
        [route, { status: response.status, message: response.body?.message }]))
      console.log(`[idexx-scenario] the removed integration's order -> ${JSON.stringify(seen)}; results before the removal ${JSON.stringify(liveResults)}`)
      expect({
        read: answers.read.status < 500,
        results: answers.results.status < 500 ||
          (seen.results.status === liveResults.status && seen.results.message === liveResults.message),
        cancel: answers.cancel.status < 500,
      }).toEqual({ read: true, results: true, cancel: true })
    }, 30_000)
  })
})

/* ---- service control: the broker, Redis and the engine taken away under the loop ----
 *
 * Merged changes that make the stack survive losing one of its services, each pinned end to end:
 * Redis frozen and resumed (dmi-engine-idexx-integration#74), Redis emptied and the operator's
 * repair pass (dmi-api#346), the broker restarted (dmi-api#367), updates answered while the broker
 * is down (nominal-systems/dmi-api#436), a result that arrives while the broker is down
 * (nominal-systems/dmi-engine-idexx-integration#90), and dmi-api stopped with a request in flight
 * (dmi-api#399). The faults come from src/services.ts,
 * scoped to this slot's compose project, each restored in the test's `finally` and again by
 * `afterEach`, so that a test that fails or times out midway still hands the next one a whole stack.
 *
 * Self-contained, and after the loop's own describe: an organization and an integration of its own,
 * started here and stopped in afterAll. It must be the only idexx integration polling while it runs:
 * the mock serves its one active results batch to whichever integration polls first (every one uses
 * the harness's credentials), so another one polling would take this describe's results. The faults
 * run least disruptive first: the Redis pause, then the flush, whose pass re-registers the polling
 * jobs whatever the pause left behind, then the broker restart, which needs no polling at all. After
 * it come the two broker stops, which do need polling: the updates, whose test checks that polling
 * resumes, and the result seeded while the broker is down. The SIGTERM to dmi-api comes last (its
 * test says why). */
describe('the loop outlives its broker, Redis and engine going away (service control)', () => {
  /* The integration's compose service: two replicas (HARNESS_IDEXX_REPLICAS). */
  const ENGINE = 'dmi-engine-idexx-integration'
  /* The integration's poll interval, as docker-compose.yml reads it (see the #88 describe above). */
  const pollMs = Number(process.env.HARNESS_IDEXX_POLL_MS || 3_000)

  const mock = ApiClient.create(env.idexx.mockBaseUrl)
  let org: SeededOrg
  let admin: ApiClient
  let serviceCode: string
  let deviceSerial: string

  /* An order with this describe's integration, its in-house code and the clinic's analyzer. */
  async function placeOrder (): Promise<{ orderId: string, requisitionId: string }> {
    const payload = orderPayload(org.integrationId, { testCodes: [{ code: serviceCode }], devices: [deviceSerial] })
    const created = expectOk<{ id: string, status: string }>(
      await org.api.post('/orders', payload, { autoSubmitOrder: true }),
      'place an idexx order for the service-control tests',
    )
    expect(created.status).toBe('SUBMITTED')
    return { orderId: created.id, requisitionId: payload.requisitionId as string }
  }

  async function orderStatus (orderId: string): Promise<string | undefined> {
    return (await org.api.get(`/orders/${orderId}`)).body?.status
  }

  /* A promise the test awaits only later, marked as handled now: one that rejected before the await
   * would be reported as an unhandled rejection, which jest charges to whichever test is running.
   * The await still throws the rejection. */
  function awaitedLater<T> (promise: Promise<T>): Promise<T> {
    promise.catch(() => undefined)
    return promise
  }

  beforeAll(async () => {
    /* A run starts with nothing stopped or paused, by this harness or anything else. */
    await assertStackWhole()
    /* As in the loop's own beforeAll: only load-bearing for warm reruns (HARNESS_KEEP_UP). */
    await mock.post('/__control__/reset').catch(() => undefined)

    const catalogue = expectOk<{ list: Array<{ code: string, inHouse: boolean }> }>(
      await mock.get('/api/v1/ref/tests'),
      'read the mock orderable-test catalogue',
    )
    const inHouse = catalogue.list.find((service) => service.inHouse)
    if (inHouse == null) throw new Error('the mock catalogue advertises no in-house test code')
    serviceCode = inHouse.code
    deviceSerial = expectOk<{ ivlsDeviceList: Array<{ deviceSerialNumber: string }> }>(
      await mock.get('/api/v1/ivls/devices'),
      'read the mock IVLS device list',
    ).ivlsDeviceList[0].deviceSerialNumber

    const root = ApiClient.create()
    org = await seedOrganization(root, 'idexx-services', {
      providerId: 'idexx',
      configuration: {
        orderingBaseUrl: env.idexx.orderingBaseUrl,
        resultBaseUrl: env.idexx.resultBaseUrl,
        'X-Pims-Id': env.idexx.pimsId,
        'X-Pims-Version': env.idexx.pimsVersion,
      },
      integrationOptions: { username: env.idexx.username, password: env.idexx.password, locale: env.idexx.locale },
    })
    admin = await adminLogin(root)
    expectOk(await admin.post(`/admin/integrations/${org.integrationId}/start`), 'start the service-control integration')
  }, 120_000)

  /* The backstop: whatever a test left stopped or paused, even one jest abandoned on its timeout, is
   * restored before the next test starts, and the stack is checked whole. */
  afterEach(async () => {
    await restoreServices()
  }, 180_000)

  /* ---- dmi-engine-idexx-integration#74 guard ----
   *
   * Since dmi-engine-idexx-integration#74, an integration restart sent while Redis does not answer is
   * answered, with its failure, within a bound of the integration's own (10 s unless configured
   * otherwise; the harness leaves it there). Before #74 such a restart got no answer from the
   * integration at all, and the caller learned nothing until its own engine timeout: in production
   * 90 s, after which the restart that should have repaired polling had failed without a word from
   * the engine. Redis is paused, which freezes it with every connection left open, as a Redis that
   * stops answering does. The restart is asked for by the operator's pass
   * (`ensure-integration-status`, one attempt, this integration only), run with an engine timeout of
   * its own well above the integration's bound: the loop's dmi-api waits 10 s, which would race it.
   * Then Redis resumes, and the next restart must bring polling back.
   *
   * Pausing Redis alone, and resuming it, proves nothing here: polling resumes once Redis answers
   * again, with #74 or without it (that staging passed against the integration with #74's change
   * taken out). How soon the restart is answered is what #74 changes. */
  it('with Redis frozen, a restart fails within 20 s instead of hanging, and polling resumes once Redis answers (dmi-engine-idexx-integration#74)', async () => {
    const faults = serviceFaults()
    const { orderId, requisitionId } = await placeOrder()

    const passEngineTimeoutMs = 30_000
    let paused: Disruption
    let answeredWhilePaused: boolean
    let frozenPass: DmiApiScriptRun
    let askedAt: number | undefined
    let failedAt: number | undefined
    try {
      paused = await faults.pause(REDIS)
      answeredWhilePaused = await redisAnswers(2_000)
      frozenPass = await runDmiApiScript('ensure-integration-status', [`--integration-id=${org.integrationId}`, '--attempts=1'], {
        timeoutMs: passEngineTimeoutMs + 60_000,
        environment: { ENGINE_RESPONSE_TIMEOUT: String(passEngineTimeoutMs) },
        onLine: (line) => {
          /* The pass logs what it found just before it sends the first engine request. */
          if (askedAt == null && /Found .*integration/.test(line)) askedAt = Date.now()
          if (failedAt == null && line.includes(org.integrationId) && /fail|error/i.test(line)) failedAt = Date.now()
        },
      })
    } finally {
      await faults.restore(REDIS)
    }
    console.log(`[idexx-scenario] restart while Redis was frozen -> exit ${frozenPass.code}, failed ${failedAt == null || askedAt == null ? '(never)' : `${failedAt - askedAt} ms`} after the request:\n${frozenPass.output.filter((line) => /IntegrationsService|ensuring/.test(line)).join('\n')}`)
    /* The fault fired: the project's one Redis was paused, and it did not answer while it was. */
    expect({ containers: paused.containers, answeredWhilePaused }).toEqual({
      containers: [`${env.composeProject}-redis-1`],
      answeredWhilePaused: false,
    })
    /* THE POINT OF THIS TEST: the engine answered the restart, with its failure, inside its 10 s
     * bound plus slack, and not at the pass's own timeout at 30 s. */
    expect({
      exitCode: frozenPass.code,
      restartFailed: failedAt != null,
      answeredWithin20s: failedAt != null && askedAt != null && failedAt - askedAt < 20_000,
    }).toEqual({ exitCode: 1, restartFailed: true, answeredWithin20s: true })

    /* Redis answers again: the next restart succeeds, and polling resumes — a result seeded now is
     * delivered. */
    expect(await redisAnswers(2_000)).toBe(true)
    const pass = await runDmiApiScript('ensure-integration-status', [`--integration-id=${org.integrationId}`], { timeoutMs: 120_000 })
    expect({ exitCode: pass.code, pollingJobs: (await repeatableJobsNaming(org.integrationId)).length }).toEqual({ exitCode: 0, pollingJobs: 2 })
    expectOk(await mock.post(`/__control__/orders/${requisitionId}/results`, {}), 'seed a result after Redis resumed')
    const completed = await pollUntil(async () => await orderStatus(orderId), (status) => status === 'COMPLETED', 60_000, 1_000)
    expect(completed).toBe('COMPLETED')
  }, 30_000 + 90_000 + 120_000 + 60_000 + 30_000)

  /* ---- dmi-api#346 guard ----
   *
   * An integration's polling jobs live only in Redis: after a cutover to an empty Redis (or a flush,
   * or an eviction) the integration stays RUNNING in dmi-api with nothing polling, and nothing
   * re-creates the jobs. `npm run ensure-integration-status` is the operator's repair: it restarts
   * each integration, so the engine registers its jobs again. dmi-api#346 made it usable for that:
   * an integration whose restart fails is retried with a backoff, and the pass carries on and reports
   * it, where before the first failure was the last word. Here the engine misses the pass's first
   * attempt: both replicas are paused until the pass reports that attempt failed, as an engine that
   * stops answering for a while (a pod restarted for the cutover) would. The pass must still bring
   * polling back. Against the pass before dmi-api#346 the attempt that failed is the last one, the
   * pass exits 0, and nothing polls. */
  it('after Redis is flushed, ensure-integration-status brings polling back, though the engine misses its first attempt (dmi-api#346)', async () => {
    const faults = serviceFaults()

    /* The integration's two polling jobs (results and orders), as Bull registers them. */
    const registered = await repeatableJobsNaming(org.integrationId)
    const flushed = await faults.flushRedis()
    const registeredAfter = await repeatableJobsNaming(org.integrationId)
    expect({ registered: registered.length, keysAfter: flushed.keysAfter, registeredAfter }).toEqual({
      registered: 2,
      keysAfter: 0,
      registeredAfter: [],
    })

    /* Polling is dead: a result seeded now is not delivered over four poll intervals. */
    const { orderId, requisitionId } = await placeOrder()
    expectOk(await mock.post(`/__control__/orders/${requisitionId}/results`, {}), 'seed a result after the flush')
    await sleep(4 * pollMs)
    expect(await orderStatus(orderId)).toBe('SUBMITTED')

    /* The pass, for this integration only, with the engine unable to answer until the pass reports
     * a failed attempt for it. */
    let unpausing: Promise<void> | undefined
    let pass: DmiApiScriptRun
    try {
      await faults.pause(ENGINE)
      pass = await runDmiApiScript('ensure-integration-status', [`--integration-id=${org.integrationId}`], {
        timeoutMs: 120_000,
        onLine: (line) => {
          if (unpausing == null && line.includes(org.integrationId) && /fail|error/i.test(line)) unpausing = awaitedLater(faults.restore(ENGINE))
        },
      })
    } finally {
      await unpausing
      await faults.restore(ENGINE)
    }
    const sawFailedAttempt = unpausing != null
    console.log(`[idexx-scenario] ensure-integration-status -> exit ${pass.code}:\n${pass.output.join('\n')}`)
    expect({ exitCode: pass.code, sawFailedAttempt }).toEqual({ exitCode: 0, sawFailedAttempt: true })
    expect({ pollingJobsAfterThePass: (await repeatableJobsNaming(org.integrationId)).length }).toEqual({ pollingJobsAfterThePass: 2 })

    const completed = await pollUntil(async () => await orderStatus(orderId), (status) => status === 'COMPLETED', 60_000, 1_000)
    expect(completed).toBe('COMPLETED')
  }, 30_000 + 4 * pollMs + 120_000 + 60_000 + 30_000)

  /* ---- dmi-api#367 guard ----
   *
   * dmi-api's MQTT client subscribes to a pattern's reply channel (`<pattern>/reply`) on demand and
   * counts the requests in flight on it. Before dmi-api#367 it unsubscribed the channel whenever that
   * count fell to zero, and subscribed again only when a request found it at zero. A broker outage
   * breaks the count: a request made while the broker is down never gets its subscription (mqtt.js
   * fails it with the connection), yet its timeout still counts it out, so from then on the count
   * runs one below the requests in flight. When the first of two overlapping requests completes,
   * the channel is unsubscribed under the other, whose reply is lost: dmi-api answers it 504 after
   * its 10 s. Since dmi-api#367 the client never unsubscribes a reply channel, and subscribes it
   * again after a timeout.
   *
   * So the test sends two device lookups at once, one of them held for 3 s, before the restart: both
   * are answered, which shows the probe itself works. A lookup made while the broker is stopped is
   * the one timeout the outage costs. Afterwards a lookup may time out once more, if it is published
   * before the engine's replicas are back on the broker, and then the overlapping pair is sent again
   * and both must be answered. Last, an order is placed (placeOrder asserts SUBMITTED, which is the
   * engine's reply). Against dmi-api before #367 the pair after the restart loses the held lookup.
   *
   * An answered lookup after the restart shows one replica back on the broker, not both, and a pair
   * sent before the other is back goes to one replica alone: both answered, and not split by the
   * hold. Such a pair is sent once more, two seconds later, by when the other replica is back:
   * mqtt.js reconnects every second, and if the late replica was the paused one, it reconnects only
   * once it runs again. A lost reply, what #367 fixed, is a 504, and a pair with one is never sent
   * again. */
  it('a broker restart leaves the device and order round trips answering, at worst after one timeout (dmi-api#367)', async () => {
    const faults = serviceFaults()
    const lookup = async (): Promise<{ status: number, ms: number }> => {
      const started = Date.now()
      const response = await org.api.get(`/providers/idexx/devices?integrationId=${org.integrationId}`)
      return { status: response.status, ms: Date.now() - started }
    }
    /* Two lookups in flight at once, one held: replica 1 of the integration is paused for holdMs, and
     * the broker hands a shared subscription's messages to its subscribers in turn, so one lookup
     * waits on the paused replica while the other is answered. */
    const holdMs = 3_000
    const overlapping = async (): Promise<Array<{ status: number, ms: number }>> => {
      let answers: Promise<Array<{ status: number, ms: number }>>
      try {
        await faults.pause(ENGINE, { replica: 1 })
        answers = awaitedLater(Promise.all([lookup(), lookup()]))
        await sleep(holdMs)
      } finally {
        await faults.restore(ENGINE, { replica: 1 })
      }
      return (await answers).sort((a, b) => a.ms - b.ms)
    }

    const split = (pair: Array<{ status: number, ms: number }>): boolean => pair[1].ms >= holdMs && pair[0].ms < holdMs
    const before = await overlapping()
    console.log(`[idexx-scenario] overlapping lookups before the broker restart -> ${JSON.stringify(before)}`)

    let duringOutage: { status: number, ms: number }
    try {
      await faults.stop(BROKER)
      duringOutage = await lookup()
    } finally {
      await faults.restore(BROKER)
    }
    /* Afterwards, at worst one more timeout: a request published before the engine's replicas are
     * back on the broker reaches nobody (they reconnect shortly after dmi-api does). */
    const after = [await lookup()]
    if (after[0].status !== 200) after.push(await lookup())
    const pairsAfter = [await overlapping()]
    if (!split(pairsAfter[0]) && pairsAfter[0].every(({ status }) => status === 200)) {
      await sleep(2_000)
      pairsAfter.push(await overlapping())
    }
    const overlappingAfter = pairsAfter[pairsAfter.length - 1]
    console.log(`[idexx-scenario] broker restart -> during ${JSON.stringify(duringOutage)}, after ${JSON.stringify(after)}, overlapping after ${JSON.stringify(pairsAfter)}`)
    await placeOrder()

    expect({ before: before.map(({ status }) => status), held: split(before) }).toEqual({ before: [200, 200], held: true })
    expect(duringOutage.status).toBe(504)
    expect(after.map(({ status }) => status)).toEqual(after.length === 1 ? [200] : [504, 200])
    expect({ overlappingAfter: overlappingAfter.map(({ status }) => status), held: split(overlappingAfter) })
      .toEqual({ overlappingAfter: [200, 200], held: true })
  }, 120_000)

  /* ---- nominal-systems/dmi-api#436: an update answers while the broker is down ----
   *
   * When an integration's options change (PATCH /integrations/:id) or its provider configuration does
   * (PUT /providers/:providerId/configurations/:id), dmi-api tells the engine of each running integration with an MQTT
   * event (IntegrationsService.updateJobs). An event expects no reply, and dmi-api has always sent it and answered
   * the request without waiting for the publish: with the broker down, mqtt.js queues the event until it reconnects,
   * and the request is answered in milliseconds all the same. nominal-systems/dmi-api#436 as proposed waits for the
   * publish, so with the broker down both requests go unanswered until the broker is back. This test pins the
   * answer: both requests, sent to this describe's running integration with the broker stopped, are answered 200
   * within a few seconds. The bodies carry the options and the configuration the integration already has.
   *
   * What the engine does with an update sent during the outage is not asserted here: this test is about the
   * answer. After the broker is back, the test waits until a device lookup is answered, which needs an engine
   * on the broker again, and until the integration polls again, so the test after it starts from a working loop. */
  it('an options update and a configuration update on a running integration are answered while the broker is down (nominal-systems/dmi-api#436)', async () => {
    const faults = serviceFaults()
    const answerWithinMs = 5_000
    const quick = org.api.withTimeout(answerWithinMs)
    const send = async (route: string, request: () => Promise<ApiResponse>): Promise<{ route: string, answer: string, ms: number }> => {
      const started = Date.now()
      try {
        const response = await request()
        return { route, answer: `HTTP ${response.status}`, ms: Date.now() - started }
      } catch (error) {
        return { route, answer: `no answer within ${answerWithinMs} ms (${(error as Error).name})`, ms: Date.now() - started }
      }
    }
    /* dmi-api tells the engine of an update only for a running integration. */
    const before = expectOk<{ status: string }>(await org.api.get(`/integrations/${org.integrationId}`), 'read the integration').status
    expect({ integration: before }).toEqual({ integration: 'RUNNING' })

    let stopped: Disruption
    let answers: Array<{ route: string, answer: string, ms: number }>
    try {
      stopped = await faults.stop(BROKER)
      /* dmi-api's MQTT client sees the connection close at once; a second for it to be offline for sure. */
      await sleep(1_000)
      answers = [
        await send('PATCH /integrations/:id', async () => await quick.patch(`/integrations/${org.integrationId}`, {
          integrationOptions: { username: env.idexx.username, password: env.idexx.password, locale: env.idexx.locale },
        })),
        await send('PUT /providers/idexx/configurations/:id', async () => await quick.put(`/providers/idexx/configurations/${org.providerConfigurationId}`, {
          configuration: {
            orderingBaseUrl: env.idexx.orderingBaseUrl,
            resultBaseUrl: env.idexx.resultBaseUrl,
            'X-Pims-Id': env.idexx.pimsId,
            'X-Pims-Version': env.idexx.pimsVersion,
          },
        })),
      ]
    } finally {
      await faults.restore(BROKER)
    }
    console.log(`[idexx-scenario] updates with the broker stopped -> ${JSON.stringify(answers)}`)

    /* The loop is whole again before anything is asserted: an engine answers on the broker, and the integration polls. */
    const lookups = await pollUntil(
      async () => (await org.api.get(`/providers/idexx/devices?integrationId=${org.integrationId}`)).status,
      (status) => status === 200,
      60_000,
      1_000,
    )
    const pollsOf = async (): Promise<number> =>
      expectOk<{ polls: Record<string, { results: number }> }>(await mock.get('/__control__/polls'), 'read the mock poll counts').polls[env.idexx.username]?.results ?? 0
    const polledBefore = await pollsOf()
    const polledAfter = await pollUntil(pollsOf, (count) => count > polledBefore, 4 * pollMs + 10_000, 500)
    expect({ deviceLookupAfterTheBroker: lookups, pollingAfterTheBroker: polledAfter > polledBefore }).toEqual({
      deviceLookupAfterTheBroker: 200,
      pollingAfterTheBroker: true,
    })

    expect(stopped.containers).toEqual([`${env.composeProject}-${BROKER}-1`])
    /* THE POINT OF THIS TEST: each route answered, and within the bound. */
    expect(answers.map(({ route, answer }) => ({ route, answer }))).toEqual([
      { route: 'PATCH /integrations/:id', answer: 'HTTP 200' },
      { route: 'PUT /providers/idexx/configurations/:id', answer: 'HTTP 200' },
    ])
  }, 2 * 5_000 + 60_000 + 4 * pollMs + 10_000 + 60_000)

  /* ---- nominal-systems/dmi-engine-idexx-integration#90 guard ----
   *
   * The engine hands dmi-api each results batch as two MQTT messages, then confirms the batch at IDEXX, and IDEXX
   * never serves a confirmed batch again. Before nominal-systems/dmi-engine-idexx-integration#97 the engine sent the
   * two messages without waiting for them to be published, and confirmed the batch at once. With the broker down,
   * mqtt.js kept the messages in the engine's memory until it reconnected, while IDEXX already had the batch
   * confirmed: an engine restart in between lost the results for good (nominal-systems/dmi-engine-idexx-integration#72,
   * nominal-systems/dmi-engine-idexx-integration#90). Since nominal-systems/dmi-engine-idexx-integration#97 the engine
   * confirms a batch only once both messages are published, so a batch fetched while the broker is down stays at
   * IDEXX, and a poll after the broker is back delivers it and confirms it.
   *
   * Read from the provider's side, in the mock's batch ledger. With the broker stopped, a result is seeded, and the
   * test waits until a second poll has fetched its batch: the second fetch shows that a whole poll had fetched it and
   * ended without a confirm. The batch must not be confirmed by then. Against the engine before the fix the first poll
   * confirms it (served once, confirms [200]), and that ends the wait.
   *
   * Then the broker is restored, with the batch held at the mock until dmi-api receives again. After a restart dmi-api
   * subscribes to the engines' topics anew when it reconnects, and a message published before then reaches nobody, so
   * which side reconnects first must not decide what this test reads. Every results poll is answered 503 from before
   * the restore until dmi-api has stored the audit record (`raw_data`) of one of those 503 polls. A poll answered 503 was made while the broker was
   * down or later, so dmi-api received its record after the broker was back; and dmi-api subscribes to all of its
   * topics again in one request, the results' two with `raw_data`. Then the batch is let go: it must be confirmed
   * exactly once, the order COMPLETED, its report FINAL, and the PIMS sees one `report:updated`.
   *
   * It needs polling: the dmi-api#346 test leaves it running, and the dmi-api#436 test before this one waits for a
   * poll after its own outage. The order is placed with the broker up, so that placeOrder's SUBMITTED, the engine's
   * reply over the broker, shows both on it before the broker is stopped. Whatever happens, the test ends with the
   * feed let go (by the hold's arming id) and, as the dmi-api#436 test does, waits for a device lookup to answer and
   * asserts that it did, so the test after it starts from a working loop, and a loop that did not recover is reported
   * here. */
  it('a result that arrives while the broker is down is confirmed at IDEXX only once the broker is back, and reported once (nominal-systems/dmi-engine-idexx-integration#90)', async () => {
    const faults = serviceFaults()
    type LedgerBatch = { batchId: string, requisitionIds: string[], served: number, confirms: number[] }
    const batchesFor = async (requisitionId: string): Promise<LedgerBatch[]> =>
      expectOk<{ batches: LedgerBatch[] }>(await mock.get('/__control__/batches'), 'read the mock results-batch ledger')
        .batches.filter((batch) => batch.requisitionIds.includes(requisitionId))
        .map(({ batchId, requisitionIds, served, confirms }) => ({ batchId, requisitionIds, served, confirms }))
    /* This integration's audit records of a results poll answered 503, stored since `since`. */
    const heldPollsRecordedSince = async (since: number): Promise<Array<{ url: string, status: number }>> =>
      expectOk<{ data: Array<{ url: string, status: number }> }>(
        await admin.get('/admin/external-requests', {
          providers: 'idexx',
          integrationId: org.integrationId,
          startDate: new Date(since).toISOString(),
          page: 1,
          limit: 200,
        }),
        'read the idexx audit trail',
      ).data.filter((record) => record.status === 503 && /results\/latest/.test(record.url))
    const { orderId, requisitionId } = await placeOrder()

    let stopped: Disruption
    let duringOutage: LedgerBatch[]
    let heldAt = 0
    let heldPollsRecorded: Array<{ url: string, status: number }> = []
    let holdId: number | undefined
    let lookupAfterTheBroker: number | string = 'not looked up'
    try {
      try {
        stopped = await faults.stop(BROKER)
        expectOk(await mock.post(`/__control__/orders/${requisitionId}/results`, {}), 'seed a result with the broker stopped')
        /* Until a second poll has fetched the batch, or a poll has confirmed it. */
        duringOutage = await pollUntil(
          async () => await batchesFor(requisitionId),
          (batches) => batches.some((batch) => batch.served >= 2 || batch.confirms.length > 0),
          10 * pollMs + 10_000,
          250,
        )
        heldAt = Date.now()
        holdId = expectOk<{ scenario: { id: number } }>(
          await mock.post('/__control__/scenarios', { key: 'resultsLatest', status: 503, body: { message: 'held while the broker comes back' } }),
          'hold the results feed while the broker comes back',
        ).scenario.id
      } finally {
        await faults.restore(BROKER)
      }
      heldPollsRecorded = await pollUntil(async () => await heldPollsRecordedSince(heldAt), (records) => records.length > 0, 60_000, 500)
    } finally {
      /* By the arming's id, so a cleanup that runs late cannot disarm a later test's scenario on the key. */
      if (holdId !== undefined) await mock.delete(`/__control__/scenarios/resultsLatest?id=${holdId}`).catch(() => undefined)
      /* The loop whole again before the next test, whatever happened above; asserted below, so a loop
       * that did not recover is reported here rather than by the test after this one. */
      lookupAfterTheBroker = await pollUntil(
        async () => (await org.api.get(`/providers/idexx/devices?integrationId=${org.integrationId}`)).status,
        (status) => status === 200,
        60_000,
        1_000,
      ).catch((error) => `no answer: ${String(error)}`)
    }
    console.log(`[idexx-scenario] a result seeded with the broker stopped -> ledger during the outage ${JSON.stringify(duringOutage)}; held polls dmi-api recorded after the restore: ${heldPollsRecorded.length}; device lookup after the restore: ${lookupAfterTheBroker}`)
    expect(stopped.containers).toEqual([`${env.composeProject}-${BROKER}-1`])
    /* THE POINT OF THIS TEST: while the broker was down, polls fetched the batch, and none confirmed it. */
    expect(duringOutage.map((batch) => ({ fetchedTwiceWhileTheBrokerWasDown: batch.served >= 2, confirmsWhileTheBrokerWasDown: batch.confirms })))
      .toEqual([{ fetchedTwiceWhileTheBrokerWasDown: true, confirmsWhileTheBrokerWasDown: [] }])
    /* dmi-api received again before the batch was let go, and the device round trip answers. */
    expect({ dmiApiReceivedAHeldPollsRecord: heldPollsRecorded.length > 0, deviceLookupAfterTheBroker: lookupAfterTheBroker })
      .toEqual({ dmiApiReceivedAHeldPollsRecord: true, deviceLookupAfterTheBroker: 200 })

    /* The batch let go: a poll delivers it and confirms it. */
    const confirmed = await pollUntil(
      async () => await batchesFor(requisitionId),
      (batches) => batches.some((batch) => batch.confirms.length > 0),
      60_000,
      500,
    )
    expect({ confirmsAfterTheBrokerWasBack: confirmed.map((batch) => batch.confirms) }).toEqual({ confirmsAfterTheBrokerWasBack: [[200]] })
    await waitForOrderStatus(org.api, orderId, 'COMPLETED', { label: 'after the broker came back' })
    const report = await waitForReportStatus(org.api, orderId, 'FINAL', { label: 'after the broker came back' })
    await waitForEvents(org.api, { orderId, reportId: report.id }, ['report:updated'], { label: 'after the broker came back' })
    /* Two more poll intervals, so that a second confirm would show. (A second delivery of an unchanged report sends
     * the PIMS nothing since dmi-api#410, so the event count is what the PIMS sees, not how often it was delivered.) */
    await sleep(2 * pollMs)
    const settled = await batchesFor(requisitionId)
    const events = await waitForEvents(org.api, { orderId, reportId: report.id }, ['report:updated'])
    console.log(`[idexx-scenario] after the broker came back -> ledger ${JSON.stringify(settled)}, events ${JSON.stringify(events.map((event) => event.type))}`)
    expect({
      confirms: settled.map((batch) => batch.confirms),
      reportUpdatedEvents: events.filter((event) => event.type === 'report:updated').length,
    }).toEqual({ confirms: [[200]], reportUpdatedEvents: 1 })
  }, 30_000 + (10 * pollMs + 10_000) + 60_000 + 60_000 + 60_000 + 60_000 + 60_000 + 3 * 20_000 + 2 * pollMs + 30_000)

  /* ---- dmi-api#399 guard ----
   *
   * Before dmi-api#399 a SIGTERM (what every pod stop sends) ended dmi-api at once, and a request in
   * flight lost its connection. Since, dmi-api handles SIGTERM: it goes on accepting requests for
   * SHUTDOWN_DELAY_MS (4 s by default) while Kubernetes takes the pod out of the Service, then stops
   * listening and waits for the requests in flight to be answered, and closes its MQTT clients and
   * databases only after them, so a request waiting on the engine still gets the engine's reply. A
   * shutdown still running SHUTDOWN_TIMEOUT_MS (10 s) after the signal exits with code 1. The harness
   * sets both to those defaults (`appEnv()`), so a `.env` in the dmi-api checkout cannot change them;
   * a value in the harness's own environment wins, and is what this test reads.
   *
   * What this asserts is that the answer arrives during the drain, and that dmi-api exits within the
   * bound dmi-api#399 promises, SHUTDOWN_TIMEOUT_MS after the signal; not whether it exits by the
   * signal or by the deadline. Every run so far has had the deadline: exit code 1, about 10 s after
   * the signal, with the lookup answered at about 6.9 s. The lookup's keep-alive connection is busy
   * when the shutdown begins, so it is not among the idle connections the server closes then, and
   * the server's close waits on it until the deadline. The same lookup sent with `Connection: close`
   * lets dmi-api exit by the signal about 20 ms after its answer; with nothing in flight it exits
   * at about 4 s.
   *
   * The request held in flight is a device lookup: one provider call, which the integration gives
   * IDEXX_HTTP_TIMEOUT_MS (30 s) and dmi-api ENGINE_RESPONSE_TIMEOUT (10 s here). A placement would
   * not do: its create is capped at IDEXX_CREATE_ORDER_TIMEOUT_MS (5 s, docker-compose.yml), and its
   * other calls share dmi-api's 10 s with the hold. The mock holds the device list for 7 s, so the
   * answer comes after dmi-api has stopped listening (about 4 s after the signal, which is sent once
   * the held call is at the mock) and inside both timeouts.
   *
   * Last in the describe: it stops dmi-api, which the restore (in the test's `finally`, and again in
   * afterEach) starts again before anything else runs. */
  it('a SIGTERM lets a device lookup in flight finish with its answer, and dmi-api exits within SHUTDOWN_TIMEOUT_MS (dmi-api#399)', async () => {
    const faults = serviceFaults()
    const app = appEnv()
    const engineTimeoutMs = Number(app.ENGINE_RESPONSE_TIMEOUT)
    const shutdownDelayMs = Number(app.SHUTDOWN_DELAY_MS ?? 4_000)
    const shutdownTimeoutMs = Number(app.SHUTDOWN_TIMEOUT_MS ?? 10_000)
    const httpTimeoutMs = Number(process.env.HARNESS_IDEXX_HTTP_TIMEOUT_MS || 30_000)
    const holdMs = 7_000
    /* Refused at once, saying why, when the numbers cannot show the drain: the answer must come at
     * least a second after dmi-api stops listening, and a second before any timeout. */
    if (!(holdMs >= shutdownDelayMs + 2_000 && holdMs + 1_000 <= Math.min(engineTimeoutMs, shutdownTimeoutMs, httpTimeoutMs))) {
      throw new Error(
        `a ${holdMs} ms hold cannot show the drain with SHUTDOWN_DELAY_MS=${shutdownDelayMs}, SHUTDOWN_TIMEOUT_MS=${shutdownTimeoutMs}, ` +
          `ENGINE_RESPONSE_TIMEOUT=${engineTimeoutMs} and IDEXX_HTTP_TIMEOUT_MS=${httpTimeoutMs}`,
      )
    }
    type Hold = { hits: number, open: number, requests: Array<{ outcome: string, ms: number | null }> }
    const dmiApiBefore = runningDmiApi()

    const armed = expectOk<{ fault: { id: number } }>(
      await mock.post('/__control__/scenarios', { key: 'ivlsDevices', fault: 'hold', delayMs: holdMs }),
      'hold the next device list at the mock',
    )
    let hold: Hold | null = null
    let answer: { status?: number, body?: unknown, error?: string, at: number } | undefined
    let probe: { listening: boolean, answeredYet: boolean } | undefined
    let exit: Awaited<ReturnType<typeof faults.stopDmiApi>> | undefined
    let signalledAt = 0
    try {
      const inFlight = org.api.get(`/providers/idexx/devices?integrationId=${org.integrationId}`).then(
        (response) => ({ status: response.status, body: response.body, at: Date.now() }),
        (error) => ({ error: `${String(error)}${error?.cause != null ? ` (${String(error.cause)})` : ''}`, at: Date.now() }),
      )
      /* In flight: the integration's call has reached the mock, which holds it. */
      const open = await pollUntil(
        async () => expectOk<{ faults: Record<string, Hold> }>(await mock.get('/__control__/scenarios'), 'list what is armed at the mock').faults.ivlsDevices?.open,
        (count) => count === 1,
        engineTimeoutMs,
        100,
      )
      if (open !== 1) throw new Error('the hold at the mock never took the device lookup')

      signalledAt = Date.now()
      const exiting = awaitedLater(faults.stopDmiApi('SIGTERM'))
      let settled = false
      void inFlight.then(() => { settled = true })
      /* A second after the delay, whether dmi-api still takes new connections, and whether the held
       * lookup has been answered yet. */
      probe = await sleep(shutdownDelayMs + 1_000).then(async () => ({ listening: await appPortInUse(), answeredYet: settled }))
      answer = await inFlight
      exit = await exiting
    } finally {
      hold = expectOk<{ fault: Hold | null }>(
        await mock.delete(`/__control__/scenarios/ivlsDevices?id=${armed.fault.id}`),
        'disarm the device-list hold',
      ).fault
      await faults.restore(DMI_API)
    }
    console.log(`[idexx-scenario] SIGTERM with a lookup in flight -> answer ${JSON.stringify({ ...answer, at: (answer?.at ?? 0) - signalledAt })}, probe ${JSON.stringify(probe)}, exit ${JSON.stringify(exit)}, hold ${JSON.stringify(hold)}`)

    /* THE POINT OF THIS TEST: the lookup in flight got its normal answer, the clinic's analyzer. */
    expect({ status: answer?.status, error: answer?.error, devices: answer?.body }).toEqual({
      status: 200,
      error: undefined,
      devices: [{ serialNumber: deviceSerial, status: 'ACTIVE', name: 'VetLab Station (mock)' }],
    })
    /* The hold fired: it took the one lookup, and its answer went out (a hold still open when the
     * test disarms it is destroyed instead). */
    expect({ hits: hold?.hits, outcomes: hold?.requests.map((request) => request.outcome) }).toEqual({ hits: 1, outcomes: ['answered'] })
    /* And it was still in flight when dmi-api had stopped taking connections: the answer came during
     * the drain, not during the delay. */
    expect(probe).toEqual({ listening: false, answeredYet: false })
    /* dmi-api exited after the answer, and within SHUTDOWN_TIMEOUT_MS of the signal: the second
     * allowed past it is for an exit at the deadline to reach this process (which way it exits is
     * not asserted; see above). */
    expect({
      exited: exit != null,
      withinShutdownTimeout: exit != null && exit.exitedAfterMs <= shutdownTimeoutMs + 1_000,
      afterTheAnswer: exit != null && answer != null && signalledAt + exit.exitedAfterMs >= answer.at - 50,
    }).toEqual({ exited: true, withinShutdownTimeout: true, afterTheAnswer: true })

    /* Started again, and healthy, before anything else runs. */
    const dmiApiAfter = runningDmiApi()
    const health = await ApiClient.create().get('/health').then((response) => response.status, (error) => String(error))
    expect({ restarted: dmiApiAfter != null && dmiApiAfter.pid !== dmiApiBefore?.pid, health }).toEqual({ restarted: true, health: 200 })
  }, 60_000 + 30_000)

  afterAll(async () => {
    try {
      await restoreServices()
    } finally {
      if (admin != null && org?.integrationId != null) {
        await admin.post(`/admin/integrations/${org.integrationId}/stop`).catch(() => undefined)
      }
      await closePool()
    }
  }, 180_000)
})
