import { ApiClient, expectOk } from '../src/api-client'
import { env } from '../src/env'
import { FOLLOWING_STATE_WAIT_MS, pollUntil, waitForEvents, waitForOrderStatus } from '../src/poll'
import { lookupRefCode } from '../src/refs'
import { adminLogin, orderPayload, seedOrganization, SeededOrg } from '../src/seed'
import { closePool } from '../src/sql'
import { tripwire } from '../src/tripwire'

/* Full-system gate for Zoetis (HARNESS_FULL_STACK=1, HARNESS_STACK=zoetis): dmi-api under a
 * NORMAL NODE_ENV, wired over real MQTT/Bull/HTTP to the REAL `dmi-engine-zoetis-integration`
 * container (provider id `zoetis`) and a Zoetis mock provider (src/zoetis-mock). It drives the whole
 * loop as an integrator would — configure the zoetis provider pointed at the mock, create an
 * integration, start it, place an order over HTTP, let the mock produce a result, and watch the
 * order->result->report loop close — with every hop real except the provider, which is the mock so the
 * run is deterministic and never touches a live Zoetis host.
 *
 * The order flows: POST /orders -> dmi-api RPCs `zoetis/orders/create` to the integration -> the
 * integration builds a <LabReport> request document and POSTs it, once, to
 * `{baseUrl}/vetsync/v1/orders` under HTTP Basic -> the mock answers with the order-status document,
 * whose `client_order_id` the integration assigns as BOTH the requisitionId and the externalId. Then
 * two Bull jobs tick every poll interval (ZOETIS_*_POLLING_INTERVAL_MS: 30 s by default, 3 s in the
 * harness): the results poll reads /orders/batch/results and, once a test seeds a
 * result there, emits `external_results` (-> report) and `external_order_results` (-> order
 * COMPLETED) before acking the batch; the orders poll reads /orders, fetches each order's status and
 * results, emits `external_orders`, and acks each order individually.
 *
 * Note that BOTH channels can move the order to COMPLETED, and that matters when reading the
 * assertions below. Seeding a result flips the mock's own order status, which the orders poll then
 * reports through `external_orders` independently of the results poll — so a COMPLETED order is not
 * by itself evidence that a result reconciled. Only the report reaching FINAL is. See the completion
 * test for the full argument.
 *
 * How this differs from the other two loops, all verified against the integration's source:
 *   - Everything is XML, in both directions, and the integration parses it with xmlbuilder2's object
 *     format — so element MULTIPLICITY is load-bearing in several places. See the header of
 *     src/zoetis-mock/server.js for the full list; the mock is built to satisfy all of them.
 *   - Placement is a SINGLE POST. There is no login step (antech) and no confirmOrder browser
 *     handshake (idexx). The provider answers with a WAITING-FOR-SAMPLE status document — which the
 *     create-response mapping reports as a dmi SUBMITTED order; see the two-readings pin below.
 *   - Auth is HTTP Basic with a domain-style username, `<partnerId>\<clientId>` — joining a provider
 *     CONFIGURATION field to an INTEGRATION option. The mock accepts any credential VALUES (they are
 *     dummy by design) but requires them PRESENT and requires that join to have happened.
 *   - There are TWO acknowledge channels, and both are asserted below: results ack as a batch, orders
 *     ack one at a time by POSTing to the `href` the order-status document advertises.
 *   - The polls run every ZOETIS_*_POLLING_INTERVAL_MS, which the compose profile dials down from
 *     the integration's 30 s to 3 s (HARNESS_ZOETIS_POLL_MS), as it does idexx's and antech's. The
 *     waits below are still sized for 30 s.
 *
 * RECONCILIATION IS externalId-ONLY, unlike the idexx and antech-v3 loops. Their results carry an
 * extracted order, which dmi-api's `ProviderResultUtils.isMatchingOrder` compares with the order it
 * holds (patient name, client last name, and `pims:patient:id` where both sides carry one). Zoetis
 * never reaches that guard at all: `ZoetisMapper.mapLabReport` attaches no `.order` to a result, so
 * results always take dmi-api's externalId path and `isMatchingOrder` is never consulted.
 * Reconciliation is therefore purely `PracticeRef == client_order_id == externalId ==
 * requisitionId`, and this scenario omits the patient identifier, as the antech-v3 loop's own order
 * does, to keep the order minimal.
 *
 * A note on the mock, because it is what makes these assertions worth anything: it VALIDATES the
 * order it receives rather than defaulting the missing bits, and it enforces its own catalogues for
 * the test code, the species and the gender. A mock that substituted its own values would make the
 * forwarding assertions below pass against its own invention. */

/* Three of the integration's default 30 s intervals plus slack before calling the loop broken: a
 * result seeded just after a tick waits a full interval, and the job is only scheduled once the
 * integration has handled the start event. Sized for the default rather than the 3 s the harness
 * sets, so that the loop still closes against an integration older than its
 * ZOETIS_*_POLLING_INTERVAL_MS. A wait ends when its state arrives, so a green run never spends it. */
const COMPLETION_WAIT_MS = 120_000

/* The orders channel acks on its own cadence, independently of the results channel, and only
 * re-reports an order once its status has actually changed — so the COMPLETED acknowledgement can be
 * up to a full interval behind completion itself. Sized for 30 s, like the wait above. */
const ORDER_ACK_WAIT_MS = 90_000

/* The analytes the mock reports on. Genuine Zoetis analyte codes (CA is a CDP-panel mnemonic); the
 * values, units and ranges attached to them are invented. The last two exist only to be FILTERED
 * OUT — the mapper drops any code ending `_IMG64` or `_HIST_DATA` — so the report must contain the
 * first five and neither of the last two. */
const GLUCOSE = 'GLU'
const CREATININE = 'CRE'
const CALCIUM = 'CA'
const ALT = 'ALT'
const ALBUMIN = 'ALB'
const HISTOGRAM_IMAGE = 'GLU_HIST_IMG64'
const HISTOGRAM_DATA = 'GLU_HIST_DATA'

/* The two order fields that go through a real dmi-api ref-mapping transformation on their way to the
 * provider, expressed as (canonical dmi ref name -> the zoetis code it must arrive as).
 *
 * This pairing is the whole point of the mapping assertions below. dmi-api's canonical ref codes are
 * opaque UUIDs, so the scenario looks each one up BY NAME over `GET /refs/*` (rather than hard-coding
 * a UUID that would rot silently) and sends that as the order's species/sex. What must come out the
 * other end is the zoetis vocabulary — `DOG`, `MALE_NEUTERED` — and those are pinned as literals
 * here, because they are also what the mock's /species and /genders endpoints advertise.
 *
 * Input and expected output are deliberately DIFFERENT strings. If dmi-api's zoetis provider_ref
 * rows stopped resolving, `mapPatientRefs` falls back to passing the raw value through, the provider
 * would receive a UUID, and the mock — which enforces its own vocabulary — rejects the order at
 * placement. That is a loud red at the first test, which is exactly what a silent mapping regression
 * should produce. Picking a species/sex whose dmi and zoetis codes happen to be spelled the same
 * (e.g. sending `DOG` directly, which also resolves) would make these assertions unfalsifiable. */
const SPECIES_REF_NAME = 'Canis familiaris'
const EXPECTED_ZOETIS_SPECIES = 'DOG'
const SEX_REF_NAME = 'Male Sterilized'
const EXPECTED_ZOETIS_GENDER = 'MALE_NEUTERED'

/* Breed is NOT ref-mapped for zoetis and this value is chosen to make that explicit rather than to
 * hide it: dmi-api seeds 1307 zoetis breed provider_ref rows but every one of them has a NULL code
 * (the integration's getBreeds is a no-op — Zoetis publishes no breed catalogue), so nothing here can
 * resolve to a provider code. A plain descriptive string therefore passes through verbatim, and
 * asserting it at the mock tests FORWARDING, which is the only thing there is to test for this field.
 * Deliberately not a dmi breed ref code: that would resolve to NULL and strip the breed entirely. */
const BREED = 'Labrador Retriever'

/* Like breed, birthdate is plain forwarding — no ref mapping, no transformation: getAnimalDetails
 * copies patient.birthdate into <DateOfBirth> verbatim. It had simply never been sent by any test,
 * so the element (and its pass-through) was uncovered. */
const BIRTHDATE = '2020-01-15'

describe('zoetis full-stack (Zoetis mock)', () => {
  let org: SeededOrg
  let admin: ApiClient
  let orderId: string
  let externalId: string
  let requisitionId: string
  let reportId: string
  /* The test code the order is placed with, read from the mock's own service catalogue rather than
   * hard-coded here. Zoetis codes are short mnemonics (CDP, HEM, T4); the mock rejects anything
   * outside its catalogue, so sourcing it from there keeps the two from drifting apart. */
  let serviceCode: string
  /* The canonical dmi ref codes the order is placed with — resolved at setup, see the note above. */
  let speciesRefCode: string
  let sexRefCode: string
  /* Highest event seq observed before the result is seeded, so the /events assertion can prove which
   * events the RESULT loop produced rather than counting ones order creation already emitted. */
  let seqBeforeSeed = 0
  /* Client for the mock's host-facing control plane (/__control__/*, /status). */
  const mock = ApiClient.create(env.zoetis.mockBaseUrl)

  /* Place an order the same way the headline test does, for the "second time" scenarios below that
   * each need their own. Every one of them gets a FRESH order rather than reusing the first: they
   * assert on report content and acknowledge state, and sharing an order would make one test's
   * amendment another's flake. `requisitionId` is unique per call (seed.orderPayload), which is what
   * keeps them independent all the way down to the mock's own keying. */
  async function placeOrder (): Promise<{ orderId: string, requisitionId: string }> {
    const payload = orderPayload(org.integrationId, {
      patient: { name: 'Rex', sex: sexRefCode, species: speciesRefCode, breed: BREED },
      testCodes: [{ code: serviceCode }],
    })
    const created = expectOk<{ id: string }>(
      await org.api.post('/orders', payload),
      'place zoetis order',
    )
    return { orderId: created.id, requisitionId: payload.requisitionId as string }
  }

  /* Read the observations of an order's report, flattened across its panels. Returns [] when the
   * report has no test results yet, so a caller can poll on it. */
  async function observationsFor (id: string): Promise<Array<{
    code: string
    valueQuantity?: { value: number, units?: string | null } | null
  }>> {
    const response = await org.api.get(`/orders/${id}/report`)
    const panels = (response.body?.testResultsSet ?? []) as Array<{ observations?: any[] }>
    return panels.flatMap((panel) => panel.observations ?? [])
  }

  beforeAll(async () => {
    /* A fresh container starts clean; reset is only load-bearing for warm reruns (HARNESS_KEEP_UP),
     * where it clears the previous run's orders/results. Harmless on a cold start. */
    await mock.post('/__control__/reset').catch(() => undefined)

    const catalogue = expectOk<{ defaultCode: string, services: Array<{ code: string }> }>(
      await mock.get('/__control__/services'),
      'read the mock service catalogue',
    )
    serviceCode = catalogue.defaultCode

    const root = ApiClient.create()
    /* Quickstart bootstrap: org -> zoetis provider config whose baseUrl points at the mock's
     * compose-network URL -> integration carrying the (dummy) FUSE client id. dmi-api validates
     * these at runtime against the provider_option rows its migrations seed: baseUrl, partnerId and
     * partnerPassword are required CONFIGURATION options and clientId a required INTEGRATION option.
     * All four are declared `string` — unlike antech, zoetis has no integer-typed option to trip
     * over. The split is not cosmetic: the integration joins partnerId and clientId into the HTTP
     * Basic username, so a config that lost either half would fail to authenticate. */
    org = await seedOrganization(root, 'zoetis', {
      providerId: 'zoetis',
      configuration: {
        baseUrl: env.zoetis.baseUrl,
        partnerId: env.zoetis.partnerId,
        partnerPassword: env.zoetis.partnerPassword,
      },
      integrationOptions: {
        clientId: env.zoetis.clientId,
      },
    })

    /* Resolve the canonical ref codes the order will carry, over HTTP with the org's own API key —
     * the same route an integrator would use to discover them (src/refs.ts). */
    speciesRefCode = await lookupRefCode(org.api, 'species', SPECIES_REF_NAME)
    sexRefCode = await lookupRefCode(org.api, 'sexes', SEX_REF_NAME)

    /* Start the integration so it schedules its Bull results/orders polling. dmi-api's admin start
     * emits `zoetis/integration/create` to the engine, which the integration handles by adding the
     * repeatable jobs, then flips the integration to RUNNING. We log the outcome but tolerate a
     * non-2xx here rather than asserting it — the real proof that polling started is the result flow
     * closing the loop below. */
    admin = await adminLogin(root)
    const startResponse = await admin.post(`/admin/integrations/${org.integrationId}/start`)
    console.log(
      `[zoetis-scenario] integration start -> HTTP ${startResponse.status}: ${startResponse.text.slice(0, 200)}`,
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

    it('the Zoetis mock is reachable', async () => {
      const response = await mock.get('/status')

      expect(response.status).toBe(200)
      expect(response.body.status).toBe('ok')
      expect(response.body.service).toBe('zoetis-mock')
    })

    it('the quickstart bootstrap completed (org, zoetis provider config, integration)', () => {
      expect(org.organizationId).toBeTruthy()
      expect(org.providerConfigurationId).toBeTruthy()
      expect(org.integrationId).toBeTruthy()
    })

    it('the dmi refs the order will be placed with resolve, and are not already the zoetis codes', () => {
      /* Guards the falsifiability of the mapping assertions below. If either canonical code were
       * spelled the same as the zoetis code it maps to, "the mock received DOG" would be equally true
       * of a working mapping and of no mapping at all. */
      expect(speciesRefCode).toBeTruthy()
      expect(sexRefCode).toBeTruthy()
      expect(speciesRefCode).not.toBe(EXPECTED_ZOETIS_SPECIES)
      expect(sexRefCode).not.toBe(EXPECTED_ZOETIS_GENDER)
    })
  })

  describe('an order round-trips through the real integration and the mock, and the loop closes', () => {
    it('POST /orders creates the order via the real zoetis integration (externalId assigned)', async () => {
      /* Deliberately NO `pims:patient:id` identifier — see the reconciliation note in the file
       * header. Zoetis results never reach dmi-api's patient-matching guard, so the identifier plays
       * no part in reconciliation here; omitting it keeps the order minimal.
       *
       * species/sex are canonical dmi ref codes, NOT provider codes: dmi-api maps them to the zoetis
       * vocabulary on the way to the engine, and the next test asserts the mapped values arrived.
       *
       * autoSubmitOrder is not passed: it drives idexx's confirmOrder handshake, and zoetis placement
       * is a single POST with no equivalent. */
      const payload = orderPayload(org.integrationId, {
        patient: { name: 'Rex', sex: sexRefCode, species: speciesRefCode, breed: BREED, birthdate: BIRTHDATE },
        /* testCodes is required (orderPayload does not default it — a shared default is wrong for
         * every provider but the one it was written for). Pass a real Zoetis code read from the
         * mock's catalogue; the mock enforces that catalogue and rejects anything outside it. */
        testCodes: [{ code: serviceCode }],
      })
      requisitionId = payload.requisitionId as string

      /* dmi-api sends this as an RPC and awaits the integration's reply, so a created order (not a
       * 5xx) confirms the create RPC round-tripped end to end: one authenticated POST to the mock and
       * a parsed order-status document back. */
      const created = expectOk<{ id: string, externalId: string, status: string }>(
        await org.api.post('/orders', payload),
        'place zoetis order',
      )
      orderId = created.id
      externalId = created.externalId

      expect(orderId).toBeTruthy()
      /* getOrderFromZoetisOrderResponse assigns the order-status document's `client_order_id` as both
       * the requisitionId and the externalId, and the mock echoes back the PracticeRef it was sent.
       * All three agreeing is the entire basis of zoetis reconciliation — it is what lets a polled
       * result find this order. */
      expect(externalId).toBe(requisitionId)

      /* First half of the two-readings pin (the second half is the still-SUBMITTED test below). The
       * provider answers placement with a WAITING-FOR-SAMPLE status document, and the CREATE-RESPONSE
       * mapping (zoetis-responses.helper.ts mapOrderStatus) has no case for that value — it falls to
       * its default and reports the new order as dmi SUBMITTED. The ORDERS-POLL mapping
       * (ZoetisMapper.getOrderStatus) reads the same provider state as WAITING_FOR_INPUT. Today the two
       * paths disagree about the same document; this pin records the create-response half, so a
       * deliberate change to either mapping flips a named assertion instead of drifting silently. */
      expect(created.status).toBe('SUBMITTED')
    }, 60_000)

    it('the mock received the order with the REF-MAPPED species and sex, not the raw dmi codes', async () => {
      const received = expectOk<{
        practiceRef: string
        status: string
        species: string
        gender: string
        breed: string
        dateOfBirth: string
        animalName: string
        ownerName: string
        vetName: string
        clientId: string
        reportType: string
        practiceId: string
        laboratoryRef: string
        testCodes: string[]
      }>(
        await mock.get(`/__control__/orders/${requisitionId}`),
        'read order from mock control plane',
      )

      expect(received.practiceRef).toBe(requisitionId)
      /* The provider-side status of a freshly placed order. WAITING-FOR-SAMPLE, never SUBMITTED —
       * SUBMITTED is dmi vocabulary the provider does not speak. */
      expect(received.status).toBe('WAITING-FOR-SAMPLE')

      /* THE POINT OF THIS TEST. species and sex are the only order fields dmi-api transforms on the
       * way to the provider, and they must arrive in the ZOETIS vocabulary. Asserting the exact mapped
       * strings — rather than that the fields are merely present — is what makes a silently broken
       * ref mapping fail here instead of producing a well-formed order the provider cannot read.
       * (Belt and braces: the mock also enforces both vocabularies at placement, so a raw UUID would
       * already have been rejected with a 400 in the test above. Both checks are deliberate — one
       * proves the provider refuses it, this one proves what was actually sent.) */
      expect(received.species).toBe(EXPECTED_ZOETIS_SPECIES)
      expect(received.gender).toBe(EXPECTED_ZOETIS_GENDER)
      /* Breed is not ref-mapped for zoetis (see the BREED note above): it must arrive verbatim.
       * Same for birthdate — plain forwarding into <DateOfBirth>, never sent by any test before. */
      expect(received.breed).toBe(BREED)
      expect(received.dateOfBirth).toBe(BIRTHDATE)

      /* Hardcoded by the integration's getOrder helper (zoetis-order.helper.ts) rather than taken
       * from the payload: ReportType 'Request', PracticeID 'Practice1', LaboratoryRef '1'. Pinned as
       * exact values because a presence check is equally true of any regression that still emits
       * SOMETHING — and the mock now requires LaboratoryRef and stores it verbatim (its old silent
       * `|| '1'` default could only ever have papered over the element going missing). */
      expect(received.reportType).toBe('Request')
      expect(received.practiceId).toBe('Practice1')
      expect(received.laboratoryRef).toBe('1')

      /* The rest of what the integration forwarded. The mock REJECTS an order missing any of these
       * rather than substituting a default, so a regression that dropped one fails at placement — it
       * cannot reach here and quietly match a mock-invented fallback. */
      expect(received.animalName).toBe('Rex')
      /* getOrder builds these as "<last>, <first>" from the order's client/veterinarian. */
      expect(received.ownerName).toBe('Doe, Jane')
      expect(received.vetName).toBe('Vet, Ann')
      expect(received.testCodes).toEqual([serviceCode])
      /* The integration option, carried into the request document's ClientId (and into the HTTP Basic
       * username). Asserting it proves integrationOptions reached the HTTP call to the provider, not just the provider configuration. */
      expect(received.clientId).toBe(env.zoetis.clientId)
    })

    it('one poll tick in, before any result: the order is acked at WAITING-FOR-SAMPLE and dmi keeps it SUBMITTED', async () => {
      /* Second half of the two-readings pin, and deliberately BEFORE any result is seeded — this
       * test must hold with the results channel never having fired at all.
       *
       * Waiting on the mock's acknowledgedStatus is what makes the dmi-side assertion below mean
       * something: an order is only acked after a full orders-poll cycle
       * (poll -> fetch status+results -> emit external_orders -> ack), so once the ack reads
       * WAITING-FOR-SAMPLE, the integration has provably run ZoetisMapper.getOrderStatus over this
       * order and emitted its reading — WAITING_FOR_INPUT — to dmi-api. Without the ack gate,
       * "still SUBMITTED" would be equally true of a poll that had not run yet. */
      const received = await pollUntil(
        async () => await mock.get(`/__control__/orders/${requisitionId}`),
        (r) => r.body?.acknowledgedStatus === 'WAITING-FOR-SAMPLE',
        ORDER_ACK_WAIT_MS,
        2_000,
      )
      expect(received.body.acknowledgedStatus).toBe('WAITING-FOR-SAMPLE')

      /* And yet the dmi order does NOT become WAITING_FOR_INPUT. dmi-api's isValidStatusChange
       * (order-status.helper.ts) switches on the INCOMING external status and has no case for
       * WAITING_FOR_INPUT, so its default refuses the change and the order keeps the SUBMITTED the
       * create response gave it. Three behaviours are pinned across this test and the placement
       * test above: the create-response mapping (default -> SUBMITTED), the poll mapping
       * (WAITING-FOR-SAMPLE -> WAITING_FOR_INPUT, observable here only through dmi-api refusing
       * exactly that value), and the refusal itself. If any of the three changes deliberately,
       * this is the one-line edit that flips. */
      const order = await org.api.get(`/orders/${orderId}`)
      expect(order.body.status).toBe('SUBMITTED')
    }, ORDER_ACK_WAIT_MS + 30_000)

    it('seeding a result at the mock closes the loop: the report reaches FINAL, the order COMPLETED', async () => {
      /* Watermark the event stream before seeding, so the /events test below can distinguish events
       * the RESULT loop produced from the ones order creation already emitted. */
      const before = expectOk<{ data: Array<{ seq: number }> }>(
        await org.api.get('/events', { start_seq: 0, limit: 1000 }),
        'read the event stream before seeding',
      )
      seqBeforeSeed = before.data.reduce((max, event) => Math.max(max, event.seq ?? 0), 0)

      /* Deterministic completion: the mock holds no results until a test seeds one, so the results
       * poll stays empty until this point. Seed a synthetic `Done` result for this order; the
       * integration's next results poll then pulls the <LabReports> document, maps it and pushes it
       * back to dmi-api. This is the slow step — up to a full poll interval before the poll even
       * fires. */
      expectOk(
        await mock.post(`/__control__/orders/${requisitionId}/results`, {}),
        'seed a result at the mock',
      )

      /* Wait on the REPORT reaching FINAL, not on the order reaching COMPLETED — the obvious choice
       * here is the wrong one, and it took an independent review to catch it.
       *
       * Seeding a result flips the MOCK's own order status to COMPLETED (faithfully: a real Zoetis
       * order with final results reports exactly that). The ORDERS poll then carries that status to
       * dmi-api through `external_orders` -> handleExternalOrders -> updateOrder, which is an
       * entirely separate channel from the results poll. So `GET /orders/:id -> COMPLETED` is
       * evidence that the ORDERS poll ran — it stays green with the results channel severed
       * outright, with the results document carrying a mismatched PracticeRef, or with every
       * ResultStatus downgraded. All three were reproduced; all three left a COMPLETED assertion
       * green. It is not the reconciliation proof it reads as.
       *
       * A FINAL report is. dmi-api sets a report to FINAL in exactly one place
       * (ReportsService, via resultStatusMapper on the `external_results` path); order creation
       * leaves it REGISTERED, and no orders-poll path touches it. So FINAL is reachable only through
       * the results channel, i.e. only if `PracticeRef == externalId` reconciliation actually
       * happened — which is the claim this loop rests on.
       *
       * The order status is still asserted, after the wait and through a wait of its own: it is a real
       * part of the loop closing, just not the part that proves reconciliation, and a FINAL report
       * does not mean the order is saved yet (src/poll.ts). */
      const report = await pollUntil(
        async () => await org.api.get(`/orders/${orderId}/report`),
        (r) => r.body?.status === 'FINAL',
        COMPLETION_WAIT_MS,
        2_000,
      )

      expect(report.body.status).toBe('FINAL')

      await waitForOrderStatus(org.api, orderId, 'COMPLETED')
    }, COMPLETION_WAIT_MS + 30_000)

    it('the integration acknowledged the result batch', async () => {
      /* The results processor acks by client_order_id after emitting. Asserting it proves the poll
       * ran to completion rather than dying midway — worth checking explicitly because a failing
       * zoetis poll is silent (the processor catches and logs), so a half-finished poll would
       * otherwise look identical to a healthy one. Polled, not read once: the processor acknowledges
       * after it emits, so a FINAL report does not mean the acknowledgement has reached the mock yet. */
      const received = await pollUntil(
        async () => expectOk<{ resultAcknowledged: boolean }>(
          await mock.get(`/__control__/orders/${requisitionId}`),
          'read order from mock control plane',
        ),
        (order) => order.resultAcknowledged,
        FOLLOWING_STATE_WAIT_MS,
        1_000,
      )

      expect({ resultAcknowledgedAfterWaiting: received.resultAcknowledged }).toEqual({ resultAcknowledgedAfterWaiting: true })
    })

    it('the integration acknowledged the order itself, via the link href the mock advertised', async () => {
      /* The ORDERS channel, which the results channel never touches. It is a genuinely separate code
       * path: acknowledgeOrders re-fetches /orders/:id/status, finds the link whose rel is
       * `acknowledged` and POSTs to that href VERBATIM — so this assertion covers the order-status
       * document's link array, that href resolving back to the mock, and the poll surviving
       * ZoetisMapper.mapOrder (whose getEditable would throw on a single-link document).
       *
       * Waiting for specifically COMPLETED, not merely "acked at all", is what makes it meaningful:
       * the mock only re-lists an order once its status has changed since the last acknowledgement,
       * so a COMPLETED ack proves a full poll->fetch->emit->ack cycle ran AFTER the result landed. */
      const received = await pollUntil(
        async () => await mock.get(`/__control__/orders/${requisitionId}`),
        (r) => r.body?.acknowledgedStatus === 'COMPLETED',
        ORDER_ACK_WAIT_MS,
        2_000,
      )

      expect(received.body.acknowledgedStatus).toBe('COMPLETED')
    }, ORDER_ACK_WAIT_MS + 30_000)

    it('a report with test results is readable over HTTP', async () => {
      const report = expectOk<{
        id: string
        status: string
        testResultsSet: Array<{
          code: string
          notes?: string
          observations: Array<{
            code: string
            name?: string
            valueQuantity?: { value: number, units?: string | null } | null
            valueString?: string
            referenceRange?: Array<{ low?: number, high?: number, text?: string }>
            interpretation?: { code?: string, text?: string } | null
          }>
        }>
      }>(await org.api.get(`/orders/${orderId}/report`), 'read order report')
      reportId = report.id

      /* The seeded result carries ResultStatus `Done` on every LabResult, which is the only value
       * ZoetisMapper.getResultStatus turns into COMPLETED — and dmi-api maps COMPLETED to FINAL.
       * Accepting PARTIAL too would let a regression that downgraded final results slip through. */
      expect(report.status).toBe('FINAL')
      expect(Array.isArray(report.testResultsSet)).toBe(true)
      expect(report.testResultsSet.length).toBeGreaterThan(0)

      /* The panel's code is the LabResultHeader's TestCode, which the mock sets to the code the order
       * was placed with — so this also proves the ordered code survived the round trip. */
      expect(report.testResultsSet.map((testResult) => testResult.code)).toContain(serviceCode)
      /* ResultNotes on the header become the panel's notes (the mapper only sets them when the
       * element is a string, so this keeps that branch honest). */
      expect(report.testResultsSet.find((testResult) => testResult.code === serviceCode)?.notes).toBe(
        'Synthetic harness result.',
      )

      /* Flatten the panel to its observations and assert the seeded analytes survived the whole
       * mapping chain (mock XML -> ZoetisMapper -> dmi-api Observation).
       *
       * The EXACT set is asserted, and that does double duty. It catches a mapper regression that
       * silently dropped an analyte, and it pins the mapper's image/histogram FILTER: the mock seeds
       * seven items, two of them with the `_IMG64` and `_HIST_DATA` suffixes the mapper discards, so a
       * filter that stopped working shows up here as two extra observations rather than as nothing at
       * all. */
      const observations = report.testResultsSet.flatMap((testResult) => testResult.observations ?? [])
      expect(observations.map((observation) => observation.code).sort()).toEqual(
        [GLUCOSE, CREATININE, CALCIUM, ALT, ALBUMIN].sort(),
      )
      expect(observations.map((observation) => observation.code)).not.toContain(HISTOGRAM_IMAGE)
      expect(observations.map((observation) => observation.code)).not.toContain(HISTOGRAM_DATA)

      /* Glucose was seeded numeric, out-of-range-high, with units and both range bounds: it must map
       * to a quantitative value with units, a bounded reference range, and specifically a HIGH
       * interpretation. The bounds and the interpretation code are asserted exactly — an inverted
       * flag would still be "defined", so a looser check would pass on a HIGH silently becoming LOW. */
      const glucose = observations.find((observation) => observation.code === GLUCOSE)
      expect(glucose).toBeDefined()
      expect(glucose?.name).toBe('Glucose')
      expect(glucose?.valueQuantity?.value).toBe(150)
      expect(glucose?.valueQuantity?.units).toBe('mg/dL')
      expect(glucose?.referenceRange).toEqual([
        expect.objectContaining({ low: 74, high: 143, text: '74-143' }),
      ])
      /* 'H' is the wire value of dmi-engine-common's TestResultItemInterpretationCode.HIGH; LOW is
       * 'L', so this distinguishes the two rather than merely asserting a flag exists. */
      expect(glucose?.interpretation).toMatchObject({ code: 'H' })

      /* Creatinine is in range and carries no flag: a reference range but NO interpretation. dmi-api
       * serialises the absent interpretation as an explicit null (a nullable column), so normalise
       * before asserting rather than expecting undefined. */
      const creatinine = observations.find((observation) => observation.code === CREATININE)
      expect(creatinine?.valueQuantity?.value).toBe(1.2)
      expect(creatinine?.valueQuantity?.units).toBe('mg/dL')
      expect(creatinine?.referenceRange).toEqual([
        expect.objectContaining({ low: 0.5, high: 1.8, text: '0.5-1.8' }),
      ])
      expect(creatinine?.interpretation ?? null).toBeNull()

      /* Calcium was seeded numeric, BELOW a LowRange-only bound, flagged 'L': the two mapper
       * branches nothing else runs. getInterpretation's LOW case must emit specifically 'L' (the
       * wire value of TestResultItemInterpretationCode.LOW — 'H' is HIGH, so this pin distinguishes
       * an inverted flag from a missing one). getReferenceRange's single-bound branch must emit the
       * mapper's own `>8.6` text form with `low` set and NO `high` — normalised to null before
       * asserting, since an absent bound may serialise either as null or as a missing key. */
      const calcium = observations.find((observation) => observation.code === CALCIUM)
      expect(calcium?.name).toBe('Calcium')
      expect(calcium?.valueQuantity?.value).toBe(7.9)
      expect(calcium?.valueQuantity?.units).toBe('mg/dL')
      expect(calcium?.referenceRange).toEqual([
        expect.objectContaining({ low: 8.6, text: '>8.6' }),
      ])
      expect(calcium?.referenceRange?.[0]?.high ?? null).toBeNull()
      expect(calcium?.interpretation).toMatchObject({ code: 'L' })

      /* ALT was seeded as non-numeric TEXT, which takes getValueX's second branch: a valueString with
       * the units APPENDED to it, and no quantity. Asserting the concatenated form is the only thing
       * that covers that append. */
      const alt = observations.find((observation) => observation.code === ALT)
      expect(alt?.valueString).toBe('HEMOLYZED U/L')
      expect(alt?.valueQuantity ?? null).toBeNull()

      /* Albumin was seeded as a FLAGGED NUMERIC in text form ('0.4 *'), which takes getValueX's third
       * branch: the number is parsed back out into a quantity, and — unlike the numeric branch — no
       * units are attached even though a value is produced. */
      const albumin = observations.find((observation) => observation.code === ALBUMIN)
      expect(albumin?.valueQuantity?.value).toBe(0.4)
      expect(albumin?.valueQuantity?.units ?? null).toBeNull()
      expect(albumin?.valueString ?? null).toBeNull()
    })

    it('Mongo events show the order and report lifecycle, including the result loop', async () => {
      /* A FINAL report does not mean the result's events are written yet (src/poll.ts): wait for the
       * two the result loop emits, then read the whole lifecycle from what came back. The
       * order:updated waited for is the one that moves the order to COMPLETED, which only the seeded
       * result brings about. */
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

    it('a rejected order surfaces as an error — through the generic message, because provider errors are XML', async () => {
      /* Exercises the integration's error path, which the happy path never touches. The mock rejects
       * a code outside its catalogue with a 400 in the provider's XML error dialect —
       * `<error><message context="...">...</message></error>` — and dmi-api re-throws the engine
       * error out of createOrder, so POST /orders answers non-2xx. A separate order (unique
       * requisitionId) that never reaches COMPLETED — it lands ERROR in dmi-api — so it does not
       * perturb the loop asserted above.
       *
       * What surfaces is the GENERIC mapper message, and pinning it exactly is deliberate:
       * providerErrorMapper's structured branch reads `error.response.data.error.*`, properties
       * axios only produces from a JSON body. With the provider's real XML dialect `data` stays a
       * string, the structured branch is unreachable, and the mapper falls through to
       * "A request to <path> failed with <status> status code." — so the field-name assertion this
       * test used to make is gone on purpose; the generic surface IS the provider-real behaviour. If
       * the integration ever learns to parse XML error envelopes, this pin goes red and gets
       * deliberately re-pointed at the structured surface. */
      const payload = orderPayload(org.integrationId, {
        patient: { name: 'Rex', sex: sexRefCode, species: speciesRefCode, breed: BREED },
        testCodes: [{ code: 'NOT-A-REAL-ZOETIS-CODE' }],
      })

      const response = await org.api.post('/orders', payload)
      console.log(
        `[zoetis-scenario] rejected-order response -> HTTP ${response.status}: ${response.text.slice(0, 300)}`,
      )

      expect(response.ok).toBe(false)
      /* Exact, not fuzzy: the path proves WHICH request failed and the status proves HOW — a 409
       * (duplicate PracticeRef) or a 500 surfacing here instead would be a different defect and must
       * not satisfy this pin. */
      expect(response.text).toContain('A request to /vetsync/v1/orders failed with 400 status code.')
    }, 30_000)
  })

  /* ---- "second time" coverage ----
   *
   * Everything above happens once per run: one order, one final result, one of each poll. The blocks
   * below cover what happens the SECOND time — a result that arrives incomplete and is later amended,
   * a delivery that is repeated because its acknowledgement failed, and a feed carrying two documents
   * instead of one. Each takes its own fresh order so it cannot perturb the assertions above. */

  describe('a Pending result is amended to Done, and the report updates in place', () => {
    /* The clinical norm for in-clinic analyzers: a panel reports partial results, then completes.
     * dmi-api merges the second delivery into the first report rather than accumulating a second
     * copy, and this is what proves it. */
    let progressiveOrderId: string
    let progressiveRequisitionId: string
    let observationCountAfterPending = 0

    /* Two analytes (the mock's floor — a lone <LabResultItem> deserialises to an object and the
     * mapper's .filter throws), seeded explicitly rather than using the mock's defaults so the
     * amendment can change exactly one value and leave the other provably untouched. */
    const pendingAnalytes = [
      { code: GLUCOSE, name: 'Glucose', result: '150', units: 'mg/dL', lowRange: '74', highRange: '143', notes: 'H' },
      { code: CREATININE, name: 'Creatinine', result: '1.2', units: 'mg/dL', lowRange: '0.5', highRange: '1.8' },
    ]
    const AMENDED_GLUCOSE = '210'

    it('a Pending result gives a REGISTERED report that already carries observations', async () => {
      const placed = await placeOrder()
      progressiveOrderId = placed.orderId
      progressiveRequisitionId = placed.requisitionId

      expectOk(
        await mock.post(`/__control__/orders/${progressiveRequisitionId}/results`, {
          resultStatus: 'Pending',
          analytes: pendingAnalytes,
        }),
        'seed a Pending result at the mock',
      )

      /* Traced rather than assumed: ZoetisMapper.getResultStatus only reports COMPLETED when EVERY
       * LabResult carries ResultStatus `Done`, so a `Pending` panel maps to ResultStatus.PENDING;
       * dmi-api's resultStatusMapper has no PENDING case and falls through to REGISTERED. The
       * observations are mapped regardless of status, which is the point of this assertion — a
       * partial result is readable, not withheld. */
      const observations = await pollUntil(
        async () => await observationsFor(progressiveOrderId),
        (items) => items.length > 0,
        COMPLETION_WAIT_MS,
        2_000,
      )

      const report = expectOk<{ status: string }>(
        await org.api.get(`/orders/${progressiveOrderId}/report`),
        'read the progressive report',
      )
      expect(report.status).toBe('REGISTERED')

      observationCountAfterPending = observations.length
      expect(observations.map((observation) => observation.code).sort()).toEqual(
        [GLUCOSE, CREATININE].sort(),
      )
      expect(observations.find((o) => o.code === GLUCOSE)?.valueQuantity?.value).toBe(150)
      expect(observations.find((o) => o.code === CREATININE)?.valueQuantity?.value).toBe(1.2)
    }, COMPLETION_WAIT_MS + 30_000)

    it('the order reaches PARTIAL — and only the orders channel can have done that', async () => {
      /* Worth stating because it is the completion-channels trap from the file header, in its other
       * direction. A PENDING result cannot move the order at all: dmi-api's
       * ProviderResultUtils.setOrderStatusFromResult only acts on COMPLETED and PARTIAL result
       * statuses, and this result is PENDING. So PARTIAL here is unambiguously the ORDERS poll
       * carrying the mock's `PARTIAL-RESULTS` provider status through ZoetisMapper.getOrderStatus —
       * the one assertion in this file that is specifically about that channel's status mapping. */
      const response = await pollUntil(
        async () => await org.api.get(`/orders/${progressiveOrderId}`),
        (r) => r.body?.status === 'PARTIAL',
        ORDER_ACK_WAIT_MS,
        2_000,
      )

      expect(response.body.status).toBe('PARTIAL')
    }, ORDER_ACK_WAIT_MS + 30_000)

    it('re-seeding Done amends the existing observation in place: FINAL, no duplicate, no loss', async () => {
      expectOk(
        await mock.post(`/__control__/orders/${progressiveRequisitionId}/results`, {
          resultStatus: 'Done',
          analytes: [
            { ...pendingAnalytes[0], result: AMENDED_GLUCOSE },
            pendingAnalytes[1],
          ],
        }),
        'amend the result to Done at the mock',
      )

      /* FINAL is the results-channel signal (see the headline completion test): the orders poll can
       * move the ORDER to COMPLETED on its own, but only `external_results` can move the REPORT. */
      const report = await pollUntil(
        async () => await org.api.get(`/orders/${progressiveOrderId}/report`),
        (r) => r.body?.status === 'FINAL',
        COMPLETION_WAIT_MS,
        2_000,
      )
      expect(report.body.status).toBe('FINAL')

      const observations = await observationsFor(progressiveOrderId)

      /* The substance of this test. dmi-api merges a re-delivered result into the existing report by
       * observation CODE (ReportsService.updateTestResultObservations builds a map keyed on it and
       * updates matches in place), so an amendment must overwrite rather than accumulate. Asserting
       * the count is unchanged AND that exactly one glucose observation exists is what would catch a
       * regression that started appending — which would otherwise look like a perfectly healthy
       * report with a stale duplicate hiding in it. */
      expect(observations.length).toBe(observationCountAfterPending)
      expect(observations.filter((observation) => observation.code === GLUCOSE)).toHaveLength(1)
      expect(observations.find((o) => o.code === GLUCOSE)?.valueQuantity?.value).toBe(
        Number(AMENDED_GLUCOSE),
      )
      /* The analyte the amendment did NOT touch must still carry its first-delivery value — a merge
       * that dropped unmentioned observations, or reset them, fails here rather than silently
       * shrinking the report. */
      expect(observations.find((o) => o.code === CREATININE)?.valueQuantity?.value).toBe(1.2)
    }, COMPLETION_WAIT_MS + 30_000)
  })

  describe('a failed batch acknowledgement is retried, and the redelivery does not duplicate', () => {
    /* The provider's acknowledge model is at-least-once, and this is the case it exists for. The
     * integration emits results to dmi-api and THEN acks them (ZoetisResultsProcessor), so an ack
     * that fails leaves the batch unacked at the provider: it is re-served on the next tick and dmi-api
     * sees the same result a second time. Nothing in the loop above ever exercises that, because the
     * ack has never failed. */
    let retryOrderId: string
    let retryRequisitionId: string

    it('the result survives one lost acknowledgement: FINAL, observations once, ack eventually true', async () => {
      const placed = await placeOrder()
      retryOrderId = placed.orderId
      retryRequisitionId = placed.requisitionId

      /* One-shot: the first batch acknowledge 500s and the injection is consumed, so the retry on the
       * following tick succeeds. That models a transient provider failure rather than an outage, which
       * is what makes "eventually acknowledged" the right assertion. */
      expectOk(
        await mock.post('/__control__/scenarios', {
          key: 'batchAcknowledge',
          status: 500,
          once: true,
        }),
        'arm a one-shot batch-acknowledge failure',
      )

      expectOk(
        await mock.post(`/__control__/orders/${retryRequisitionId}/results`, {}),
        'seed a result whose first acknowledgement will fail',
      )

      /* Two ticks minimum: the first delivers and fails its ack, the second redelivers and acks. */
      const acknowledged = await pollUntil(
        async () => await mock.get(`/__control__/orders/${retryRequisitionId}`),
        (r) => r.body?.resultAcknowledged === true,
        COMPLETION_WAIT_MS,
        2_000,
      )
      expect(acknowledged.body.resultAcknowledged).toBe(true)

      const report = await pollUntil(
        async () => await org.api.get(`/orders/${retryOrderId}/report`),
        (r) => r.body?.status === 'FINAL',
        COMPLETION_WAIT_MS,
        2_000,
      )
      expect(report.body.status).toBe('FINAL')

      /* The substance: the result was delivered TWICE and the report must still hold one copy of
       * each observation. Content, not event cardinality — how many `report:updated` events fired is
       * an implementation detail of the retry and pinning it would make this test fragile for no
       * gain. The mock's default seed is seven analytes, two of which the mapper filters out. */
      const observations = await observationsFor(retryOrderId)
      expect(observations.map((observation) => observation.code).sort()).toEqual(
        [GLUCOSE, CREATININE, CALCIUM, ALT, ALBUMIN].sort(),
      )
      expect(observations).toHaveLength(5)
      expect(observations.find((o) => o.code === GLUCOSE)?.valueQuantity?.value).toBe(150)
    }, COMPLETION_WAIT_MS * 2 + 30_000)
  })

  describe('two orders in flight: the feeds carry two documents, and both close', () => {
    /* Until here every run has held exactly one order, so the orders feed and the results batch have
     * only ever carried ONE document — and the array-shaped parse paths (`objectOrArray` over
     * `LabReports.LabReport` and `orders.order`) have never run against the real integration. A
     * dialect this multiplicity-sensitive should not ship with the plural case untested. */
    let firstOrder: { orderId: string, requisitionId: string }
    let secondOrder: { orderId: string, requisitionId: string }

    it('both reports reach FINAL, and a single batch really did carry both results', async () => {
      firstOrder = await placeOrder()
      secondOrder = await placeOrder()
      expect(firstOrder.requisitionId).not.toBe(secondOrder.requisitionId)

      /* Making simultaneity DETERMINISTIC rather than hoping for it. Two seeds landing either side of
       * a poll tick would be served as two one-document batches and prove nothing new. So: arm a
       * one-shot failure on the results poll BEFORE seeding either result. The next tick consumes the
       * injection and fails; by the tick after, both results are pending and are served together in
       * one batch. */
      expectOk(
        await mock.post('/__control__/scenarios', { key: 'batchResults', status: 500, once: true }),
        'arm a one-shot results-poll failure to force both results into one batch',
      )

      expectOk(
        await mock.post(`/__control__/orders/${firstOrder.requisitionId}/results`, {}),
        'seed a result for the first order',
      )
      expectOk(
        await mock.post(`/__control__/orders/${secondOrder.requisitionId}/results`, {}),
        'seed a result for the second order',
      )

      /* Each wait is scoped to its own order — a shared assertion would let one order's success mask
       * the other's failure, which is the whole risk this test exists to cover. The assertion carries
       * the requisitionId so a failure NAMES which of the two broke; `expect(status).toBe('FINAL')`
       * inside a loop would report "Expected FINAL, received REGISTERED" without saying whose. */
      for (const order of [firstOrder, secondOrder]) {
        /* One COMPLETION_WAIT_MS per order, not two: both waits plus slack have to fit inside this
         * test's own timeout, or a broken second order exhausts the budget during its poll and jest
         * reports a bare "Exceeded timeout" instead of the assertion below — losing exactly the
         * naming this test is built to provide. (Learned from the prove-red run, which did that.) */
        const report = await pollUntil(
          async () => await org.api.get(`/orders/${order.orderId}/report`),
          (r) => r.body?.status === 'FINAL',
          COMPLETION_WAIT_MS,
          2_000,
        )
        expect({ requisitionId: order.requisitionId, reportStatus: report.body?.status }).toEqual({
          requisitionId: order.requisitionId,
          reportStatus: 'FINAL',
        })
      }

      /* Asserted, not assumed: both orders completing is equally true of two separate one-document
       * batches, which would leave the array path just as untested as before. The high-water mark is
       * the only thing that distinguishes the two. */
      /* Polled until the batch's acknowledgement is in: the processor acknowledges after it emits, so
       * both reports FINAL does not mean the mock has seen the acknowledgement yet. */
      const feeds = await pollUntil(
        async () => expectOk<{ maxLabReportsInOneBatch: number, maxDistinctOrdersInOneAck: number }>(
          await mock.get('/__control__/feeds'),
          'read the mock feed high-water marks',
        ),
        (marks) => marks.maxDistinctOrdersInOneAck >= 2,
        FOLLOWING_STATE_WAIT_MS,
        1_000,
      )
      expect(feeds.maxLabReportsInOneBatch).toBeGreaterThanOrEqual(2)

      /* The serving count alone is not enough, and this took a surviving mutation to notice.
       * Cross-wiring both documents in the batch onto ONE order's PracticeRef still serves two
       * documents and still ends with both reports FINAL — because this mock self-heals: the order
       * whose result was misattributed stays pending and is served ALONE, correctly, on the next
       * tick. Both the count above and the per-order FINAL waits stayed green through exactly that.
       *
       * Acknowledging is where the difference survives. The integration acks the ids it parsed OUT
       * of the batch, so correctly-attributed documents produce two DISTINCT ids in one POST, and
       * cross-wired ones produce the same id twice. That is the assertion that the two documents
       * were not merely delivered together but read as two different orders. */
      expect(feeds.maxDistinctOrdersInOneAck).toBeGreaterThanOrEqual(2)
    }, COMPLETION_WAIT_MS * 2 + 90_000)

    it('both results were batch-acknowledged and both orders link-acknowledged at COMPLETED', async () => {
      /* The two acknowledge channels again, now with two orders in flight: the batch ack must cover
       * both client_order_ids in one POST, and each order must still be acked individually through
       * its own status document's `acknowledged` link. */
      for (const order of [firstOrder, secondOrder]) {
        const received = await pollUntil(
          async () => await mock.get(`/__control__/orders/${order.requisitionId}`),
          (r) => r.body?.resultAcknowledged === true && r.body?.acknowledgedStatus === 'COMPLETED',
          ORDER_ACK_WAIT_MS,
          2_000,
        )

        /* Self-identifying for the same reason as above. */
        expect({
          requisitionId: order.requisitionId,
          resultAcknowledged: received.body?.resultAcknowledged,
          acknowledgedStatus: received.body?.acknowledgedStatus,
        }).toEqual({
          requisitionId: order.requisitionId,
          resultAcknowledged: true,
          acknowledgedStatus: 'COMPLETED',
        })
      }

      /* The orders feed is the other array-shaped parse path. It serves every order whose status is
       * not yet acknowledged, and the two orders change status close together twice: placed back to
       * back, and completed by result seeds milliseconds apart. So a feed should have carried both at
       * once — but assert it rather than assume it, for the same reason as the batch above. */
      const feeds = expectOk<{ maxOrdersInOneFeed: number }>(
        await mock.get('/__control__/feeds'),
        'read the mock feed high-water marks',
      )
      expect(feeds.maxOrdersInOneFeed).toBeGreaterThanOrEqual(2)
    }, ORDER_ACK_WAIT_MS * 2 + 30_000)
  })

  describe('cancel paths: one test off an order, the order itself, and an order the provider cancels', () => {
    /* Both DELETE routes dmi-api exposes, end to end — never driven by any test before this block.
     * dmi-api's DELETE /orders/:id/tests/:testCode RPCs `tests.cancel`, and the integration's
     * cancelOrderTest turns it into `DELETE {base}/vetsync/v1/orders/{id}/{code}` — the test code a
     * bare second path segment, with NO /tests/ on the wire (that segment exists only on dmi-api's
     * public route). DELETE /orders/:id RPCs `cancel` and lands as `DELETE .../orders/{id}`. A
     * dedicated order, isolated from every other block's assertions: it is never seeded and never
     * completes.
     *
     * Then the orders channel's half of a cancellation, which takes TWO orders since
     * nominal-systems/dmi-api#409: an order delivered again in the state dmi-api already holds is
     * left alone (no save, no order:updated). So the order dmi-api cancels itself proves only that
     * its CANCELLED delivery is a no-op there, and a second order, cancelled by the provider on its
     * own, is the one that shows the CANCELLED branch of ZoetisMapper.getOrderStatus reaching
     * dmi-api and being accepted. Both cancellations travel in ONE orders feed, so dmi-api decides
     * both in one handler call, and the second order's order:updated is the evidence that the
     * first order's delivery was handled too — see the last test. */
    let cancelOrderId: string
    let cancelRequisitionId: string

    /* Ends the orders-poll failure that holds both cancellations back; true when one was armed. */
    async function disarmOrdersPollFailure (): Promise<boolean> {
      return expectOk<{ disarmed: boolean }>(
        await mock.delete('/__control__/scenarios/batchOrders'),
        'disarm the orders-poll failure',
      ).disarmed
    }

    /* And when the provider-cancel test does not run (a -t filter), so that no later poll stays failed. */
    afterAll(async () => {
      await disarmOrdersPollFailure()
    })

    /* The second order, which dmi-api never cancels: the provider does (the mock's control plane). */
    let providerCancelOrderId: string
    let providerCancelRequisitionId: string
    /* Highest event seq at the moment the dmi-side cancel completed. Both orders were placed before
     * it, so any order:updated above it for either is the orders channel's doing — see the last two
     * tests. */
    let seqAfterCancel = 0

    type OrderEvent = { seq: number, type: string, data?: { orderId?: string, status?: string } }

    /* The order:updated events for one order above a watermark, oldest first, reduced to what a
     * failure should show (seq and the status the event carried). The page must hold every event
     * above the watermark, or a count of them could be short. */
    async function orderUpdatesAfter (id: string, seq: number): Promise<Array<{ seq: number, status?: string }>> {
      const events = expectOk<{ total: number, data: OrderEvent[] }>(
        await org.api.get('/events', { start_seq: seq, limit: 1000 }),
        'read the event stream after the cancel watermark',
      )
      expect({ afterSeq: seq, onThePage: events.data.length }).toEqual({ afterSeq: seq, onThePage: events.total })
      return events.data
        .filter((event) => event.type === 'order:updated' && event.data?.orderId === id && event.seq > seq)
        .sort((a, b) => a.seq - b.seq)
        .map((event) => ({ seq: event.seq, status: event.data?.status }))
    }

    /* Wait until the mock has served an orders feed later than `feed`: the next poll cycle, one
     * interval on. An observable bound on "nothing more is coming", where the alternative is a
     * bare sleep. Returns the feed count reached, for the caller to assert on. */
    async function ordersFeedAfter (feed: number): Promise<number> {
      const feeds = await pollUntil(
        async () => await mock.get('/__control__/feeds'),
        (r) => typeof r.body?.ordersFeedsServed === 'number' && r.body.ordersFeedsServed > feed,
        ORDER_ACK_WAIT_MS,
        2_000,
      )
      return feeds.body?.ordersFeedsServed
    }

    /* CDP + T4: the first two-element <LabRequests> any run has produced. T4 is a genuine catalogue
     * mnemonic the mock enforces; resolved from the mock's own catalogue so the two cannot drift. */
    let secondCode: string

    it('an order placed with TWO catalogue codes forwards both', async () => {
      const catalogue = expectOk<{ services: Array<{ code: string }> }>(
        await mock.get('/__control__/services'),
        'read the mock service catalogue',
      )
      const t4 = catalogue.services.find((service) => service.code === 'T4')
      expect(t4).toBeDefined()
      secondCode = t4?.code as string

      const payload = orderPayload(org.integrationId, {
        patient: { name: 'Rex', sex: sexRefCode, species: speciesRefCode, breed: BREED },
        testCodes: [{ code: serviceCode }, { code: secondCode }],
      })
      const created = expectOk<{ id: string }>(
        await org.api.post('/orders', payload),
        'place a two-test zoetis order',
      )
      cancelOrderId = created.id
      cancelRequisitionId = payload.requisitionId as string

      /* Sorted: the mock stores document order, which follows the payload today, but WHICH tests
       * arrived is the contract here — their ordering is not. */
      const received = expectOk<{ testCodes: string[] }>(
        await mock.get(`/__control__/orders/${cancelRequisitionId}`),
        'read the two-test order from the mock control plane',
      )
      expect([...received.testCodes].sort()).toEqual([serviceCode, secondCode].sort())
    }, 60_000)

    it('cancelling one test removes exactly that code at the provider and keeps the other', async () => {
      const response = await org.api.delete(`/orders/${cancelOrderId}/tests/${secondCode}`)
      expect(response.ok).toBe(true)

      /* The exact remaining set, not a count: a cancel that removed the WRONG test would leave the
       * same count behind. */
      const received = expectOk<{ testCodes: string[] }>(
        await mock.get(`/__control__/orders/${cancelRequisitionId}`),
        'read the order from the mock control plane after test cancel',
      )
      expect(received.testCodes).toEqual([serviceCode])
    }, 30_000)

    /* Tripwire (nominal-systems/dmi-api#420): this asserts the CORRECT expectation while dmi-api
     * behaves otherwise — it passes CI as long as the defect exists and goes red the moment someone
     * fixes it, which makes it a plain test (src/tripwire.ts). Mechanically:
     * dmi-api's cancelOrderTests (orders.service.ts) re-saves the order with
     * `tests: [...order.tests, ...tests]` — the cancelled test is appended to the local list, never
     * removed — so the list still carries the cancelled code even though the provider-side
     * cancellation (previous test) really happened. */
    tripwire('dmi-api#420', 'the dmi order\'s local test list shrinks to the remaining code', async () => {
      const order = await org.api.get(`/orders/${cancelOrderId}`)

      expect(order.status).toBe(200)
      expect((order.body.tests as Array<{ code: string }>).map((test) => test.code)).toEqual([serviceCode])
    })

    it('a second order, for the provider to cancel on its own, is placed and is SUBMITTED in dmi-api', async () => {
      const placed = await placeOrder()
      providerCancelOrderId = placed.orderId
      providerCancelRequisitionId = placed.requisitionId

      /* The status the CANCELLED reading must move it FROM. SUBMITTED is what the create response
       * gives a zoetis order (see the two-readings pin), and an incoming CANCELLED is a valid change
       * from it — so dmi-api accepting the reading is observable as SUBMITTED -> CANCELLED. */
      const order = await org.api.get(`/orders/${providerCancelOrderId}`)
      expect(order.body.status).toBe('SUBMITTED')

      /* Line both cancellations up for ONE orders feed, deterministically rather than by hoping no
       * tick lands between them: the orders poll fails, armed BEFORE either cancellation and held
       * until both are in, at whatever cadence the polls run. The provider-cancel test disarms it,
       * and the next tick serves both orders, CANCELLED and unacknowledged, together. (The
       * two-orders block's results batch takes a one-shot instead: its two seeds are milliseconds
       * apart. A one-shot would hold these two together only while the arming and both
       * cancellations fit inside one interval; held, the feed depends on neither their spacing nor
       * the cadence. The last test asserts the shared feed rather than assume it.) */
      expectOk(
        await mock.post('/__control__/scenarios', { key: 'batchOrders', status: 500 }),
        'fail every orders poll until both cancellations are in',
      )
    }, 60_000)

    it('cancelling the order flips the provider to CANCELLED and strips its cancel link', async () => {
      const response = await org.api.delete(`/orders/${cancelOrderId}`)
      expect(response.status).toBe(204)

      /* Watermark AFTER the DELETE returned: cancelOrder emits its own order:updated synchronously
       * before responding, so every event above this seq is someone else's doing — which is what
       * lets the tests below attribute a later event to the orders channel. (No orders poll can
       * deliver anything in the gap between the DELETE and this read: each fails until both
       * cancellations are in.) */
      const events = expectOk<{ data: Array<{ seq: number }> }>(
        await org.api.get('/events', { start_seq: 0, limit: 1000 }),
        'read events after cancelling',
      )
      seqAfterCancel = events.data.reduce((max, event) => Math.max(max, event.seq ?? 0), 0)
      expect(seqAfterCancel).toBeGreaterThan(0)

      /* dmi-api's cancelOrder sets the local order CANCELLED synchronously after the engine RPC
       * succeeds (orders.service.ts) — no poll tick involved yet. */
      const order = await org.api.get(`/orders/${cancelOrderId}`)
      expect(order.body.status).toBe('CANCELLED')

      /* Provider side: status flipped, and the state-dependent link set (see linkRelsFor in the mock)
       * no longer advertises `cancel` — the editable flag's wire form tracks the state machine. */
      const received = expectOk<{ status: string, linkRels: string[] }>(
        await mock.get(`/__control__/orders/${cancelRequisitionId}`),
        'read the cancelled order from the mock control plane',
      )
      expect(received.status).toBe('CANCELLED')
      expect(received.linkRels).toContain('acknowledged')
      expect(received.linkRels).not.toContain('cancel')
    }, 30_000)

    it('the provider cancels the second order on its own: CANCELLED there, and dmi-api not told', async () => {
      try {
        const cancelled = expectOk<{ status: string, linkRels: string[] }>(
          await mock.post(`/__control__/orders/${providerCancelRequisitionId}/cancel`),
          'cancel the second order at the provider',
        )
        /* The provider state the practice's cancellation above produced, link set included, so the
         * orders feed reports the two orders in the same words. */
        expect(cancelled.status).toBe('CANCELLED')
        expect(cancelled.linkRels).toContain('acknowledged')
        expect(cancelled.linkRels).not.toContain('cancel')

        /* No dmi-api route was called for this order, so dmi-api still holds what the create response
         * gave it: from here the orders channel is the only way the cancellation can reach it. */
        const order = await org.api.get(`/orders/${providerCancelOrderId}`)
        expect(order.body.status).toBe('SUBMITTED')

        /* Both cancellations are in: the next orders poll serves them together. */
        expect(await disarmOrdersPollFailure()).toBe(true)
      } finally {
        /* After a red above as well, so that the tests below fail on their own causes instead of
         * each waiting out an orders poll that still fails. On a green run nothing is armed here. */
        await disarmOrdersPollFailure()
      }
    }, 30_000)

    it('the orders channel carries the provider\'s cancellation: SUBMITTED -> CANCELLED, with exactly one order:updated', async () => {
      /* The CANCELLED branch of ZoetisMapper.getOrderStatus, on the order whose CANCELLED reading is
       * news to dmi-api. The ack gate proves the poll served and processed it (poll -> fetch -> emit
       * -> ack, the same argument as the WAITING-FOR-SAMPLE test above). The first tick after the
       * disarm serves it. */
      const received = await pollUntil(
        async () => await mock.get(`/__control__/orders/${providerCancelRequisitionId}`),
        (r) => r.body?.acknowledgedStatus === 'CANCELLED',
        COMPLETION_WAIT_MS,
        2_000,
      )
      expect(received.body.acknowledgedStatus).toBe('CANCELLED')

      /* ...and dmi-api ACCEPTED what was emitted, which the WAITING_FOR_INPUT case cannot show (its
       * change is refused). isValidStatusChange accepts an incoming CANCELLED from any status, and
       * this order is SUBMITTED, so handleExternalOrders saves it and emits order:updated: an event
       * above the watermark, for this order, that only the orders channel can have produced —
       * nothing was seeded for it, and no dmi-api route touched it after placement. If the CANCELLED
       * mapping broke, the emitted status would fall to SUBMITTED, which the guard refuses from
       * SUBMITTED: no save, no event, and this wait times out red. The integration acks after it
       * emits and dmi-api handles the message on its own time, so the event may trail the ack. */
      await pollUntil(
        async () => await orderUpdatesAfter(providerCancelOrderId, seqAfterCancel),
        (updates) => updates.length > 0,
        ORDER_ACK_WAIT_MS,
        2_000,
      )

      /* Exactly one, counted after a LATER orders feed: the order is acknowledged, so no feed lists
       * it again, and a whole poll cycle on, anything its delivery set off has landed. A second
       * order:updated would be a redelivery taken for an update. */
      const feed = received.body.lastOrdersFeed as number
      expect(await ordersFeedAfter(feed)).toBeGreaterThan(feed)
      expect(await orderUpdatesAfter(providerCancelOrderId, seqAfterCancel)).toEqual([
        { seq: expect.any(Number), status: 'CANCELLED' },
      ])

      const order = await org.api.get(`/orders/${providerCancelOrderId}`)
      expect(order.body.status).toBe('CANCELLED')
    }, COMPLETION_WAIT_MS + ORDER_ACK_WAIT_MS * 2 + 30_000)

    it('the orders channel redelivers dmi-api\'s own cancellation unchanged: acked at CANCELLED, and no order:updated', async () => {
      /* The first order's CANCELLED delivery. dmi-api cancelled this order itself (above) and holds
       * it CANCELLED, so the delivery tells dmi-api what it already has, and since
       * nominal-systems/dmi-api#409 that leaves the order alone: no save, no order:updated. "No
       * event" is only evidence once the delivery was made AND handled, so three things come first.
       * The ack gate: the poll served and processed the CANCELLED order... */
      const received = await pollUntil(
        async () => await mock.get(`/__control__/orders/${cancelRequisitionId}`),
        (r) => r.body?.acknowledgedStatus === 'CANCELLED',
        COMPLETION_WAIT_MS,
        2_000,
      )
      expect(received.body.acknowledgedStatus).toBe('CANCELLED')

      /* ...in the same feed as the provider-cancelled order, so in the same external_orders message,
       * which dmi-api decides in one handleExternalOrders call: every order in it is judged changed
       * or unchanged before any order:updated is written. The provider-cancelled order's
       * order:updated (previous test) is therefore evidence that this order's delivery was handled,
       * not merely sent... */
      expect(received.body.lastOrdersFeed).toEqual(expect.any(Number))
      const witness = expectOk<{ acknowledgedStatus: string, lastOrdersFeed: number | null }>(
        await mock.get(`/__control__/orders/${providerCancelRequisitionId}`),
        'read the provider-cancelled order from the mock control plane',
      )
      expect(witness).toMatchObject({ acknowledgedStatus: 'CANCELLED', lastOrdersFeed: received.body.lastOrdersFeed })
      const witnessUpdates = await pollUntil(
        async () => await orderUpdatesAfter(providerCancelOrderId, seqAfterCancel),
        (updates) => updates.length > 0,
        ORDER_ACK_WAIT_MS,
        2_000,
      )
      expect(witnessUpdates.map((update) => update.status)).toContain('CANCELLED')

      /* ...and a LATER orders feed has been served, a whole poll interval after the delivery. That
       * is the bound on anything still in flight, which the handler's ordering alone does not give:
       * where both orders ARE updates, their two events are written one after the other, in either
       * order. This order is acknowledged, so no feed after that one lists it again. */
      const feed = received.body.lastOrdersFeed as number
      expect(await ordersFeedAfter(feed)).toBeGreaterThan(feed)

      /* The substance: nothing for this order above the post-DELETE watermark (the order:updated the
       * DELETE itself emitted is below it), and the order is still CANCELLED. */
      expect(await orderUpdatesAfter(cancelOrderId, seqAfterCancel)).toEqual([])
      const order = await org.api.get(`/orders/${cancelOrderId}`)
      expect(order.body.status).toBe('CANCELLED')
    }, COMPLETION_WAIT_MS + ORDER_ACK_WAIT_MS * 2 + 30_000)
  })

  describe('placement edges: the VOY- fallback id and the duplicate-PracticeRef refusal', () => {
    /* Two placement paths the headline flow never takes. Both orders here are placement-only — never
     * seeded, never completed — so they stay out of every other block's assertions. */
    let voyRequisitionId: string

    it('an order placed WITHOUT a requisitionId gets the integration\'s VOY- fallback, end to end', async () => {
      /* `requisitionId: undefined` — JSON.stringify drops undefined-valued keys, so the wire body
       * truly omits it; asserted below rather than assumed, because a requisitionId that merely
       * looked empty would exercise a different branch. dmi-api's CreateOrderDto declares the field
       * optional and passes the payload through; the integration then mints its own practice
       * reference — createRequisitionId() in zoetis.service.ts returns `VOY-${Date.now()}` — and
       * getOrderFromZoetisOrderResponse hands it back as BOTH requisitionId and externalId, exactly
       * as with a caller-supplied id. */
      const payload = orderPayload(org.integrationId, {
        patient: { name: 'Rex', sex: sexRefCode, species: speciesRefCode, breed: BREED },
        testCodes: [{ code: serviceCode }],
        requisitionId: undefined,
      })
      expect(JSON.parse(JSON.stringify(payload))).not.toHaveProperty('requisitionId')

      const created = expectOk<{ id: string, externalId: string, requisitionId: string }>(
        await org.api.post('/orders', payload),
        'place a zoetis order without a requisitionId',
      )

      expect(created.externalId).toMatch(/^VOY-\d+$/)
      expect(created.requisitionId).toBe(created.externalId)

      /* And the mock is keyed by exactly that value — the fallback id really was the PracticeRef on
       * the wire, not a dmi-side afterthought. */
      const received = expectOk<{ practiceRef: string }>(
        await mock.get(`/__control__/orders/${encodeURIComponent(created.externalId)}`),
        'read the VOY order from the mock control plane',
      )
      expect(received.practiceRef).toBe(created.externalId)
      voyRequisitionId = created.externalId
    }, 60_000)

    it('re-placing an order under an existing PracticeRef is refused end to end (provider 409)', async () => {
      /* The mock refuses a duplicate PracticeRef with a 409 rather than silently overwriting an
       * order that may already have results — dmi-api itself has no unique constraint on
       * requisitionId (the orders index is non-unique), so the refusal genuinely comes from the
       * provider side. The surface is the same generic mapper message as the rejection test above
       * (XML error bodies never reach providerErrorMapper's structured branch); the 409 in the text
       * is what distinguishes this refusal from a validation 400. */
      const payload = orderPayload(org.integrationId, {
        patient: { name: 'Rex', sex: sexRefCode, species: speciesRefCode, breed: BREED },
        testCodes: [{ code: serviceCode }],
        requisitionId: voyRequisitionId,
      })

      const response = await org.api.post('/orders', payload)
      expect(response.ok).toBe(false)
      expect(response.text).toContain('A request to /vetsync/v1/orders failed with 409 status code.')
    }, 30_000)
  })
})
