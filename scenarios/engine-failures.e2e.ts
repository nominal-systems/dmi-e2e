import { randomUUID } from 'crypto'
import { ApiClient, expectOk } from '../src/api-client'
import { adminLogin, seedOrganization, SeededOrg } from '../src/seed'
import { closePool } from '../src/sql'

/* What dmi-api tells the caller when the engine behind a provider route does not answer. The fast
 * suite runs no engine — the demo provider's integration RPCs a topic nobody serves — and starts
 * dmi-api with ENGINE_RESPONSE_TIMEOUT=2000, so every engine round trip here times out in 2s. That is
 * the shape of a real outage: on 2026-09-16 the IDEXX engine stopped answering within dmi-api's 90s
 * budget while IDEXX's ordering API degraded, and on 2026-09-21 one pod stopped receiving replies.
 *
 * A timeout is a 504, whichever route asked. Only a lookup that fails before the round trip — an
 * integration that does not exist, or not for the provider asked — is a 404. */

describe('engine failures', () => {
  let org: SeededOrg

  beforeAll(async () => {
    org = await seedOrganization(ApiClient.create(), 'engine')
  }, 120_000)

  afterAll(async () => {
    await closePool()
  })

  /* Regression guard (dmi-api#364): `getDevices` wrapped every failure of the engine round trip in a
   * NotFoundException, so the timeout below came back as 404 — 335 times during the 2026-09-16
   * outage, each logged as `404 GET /providers/idexx/devices - "The engine did not respond in time"`.
   * The PIMS was told the devices were not found, and alerting that counts 5xx saw a healthy service.
   * The body must name the timeout, not only carry its status. */
  it('GET /providers/:id/devices reports an engine that does not answer as 504, naming the timeout', async () => {
    const response = await org.api.get(`/providers/demo/devices?integrationId=${org.integrationId}`)

    expect(response.status).toBe(504)
    expect(response.body.message).toBe('The engine did not respond in time')
  }, 30_000)

  /* The same absent engine, through a route that never had the wrapper: the two must agree. This is
   * the answer every other provider read path gave during the outage the devices route hid. */
  it('GET /providers/:id/refs reports the same absent engine as 504', async () => {
    const response = await org.api.get(`/providers/demo/refs?integrationId=${org.integrationId}`)

    expect(response.status).toBe(504)
    expect(response.body.message).toBe('The engine did not respond in time')
  }, 30_000)

  /* The 404s the devices route keeps: the integration lookup fails before any engine is asked. First a
   * well-formed id (the query must be a UUID) that names no integration. */
  it('GET /providers/:id/devices still answers 404 for an integration that does not exist', async () => {
    const response = await org.api.get(`/providers/demo/devices?integrationId=${randomUUID()}`)

    expect(response.status).toBe(404)
    expect(response.body.message).toBe('The integration was not found')
  })

  /* Then a real integration asked for under another provider. The provider in the path picks the engine
   * the lookup is sent to, so asking idexx about a demo integration would hand the idexx engine the demo
   * integration's options, and a provider id nobody serves would only time out — a 504 for what is a
   * wrong request. No engine runs here, so a lookup that went out would take the full 2s timeout, where
   * a refusal takes milliseconds: the answer must come well inside the 2s timeout. */
  it("GET /providers/:id/devices answers 404 for an integration of another provider, without asking an engine", async () => {
    const started = Date.now()
    const response = await org.api.get(`/providers/idexx/devices?integrationId=${org.integrationId}`)

    expect(response.status).toBe(404)
    expect(response.body.message).toBe('The integration was not found')
    expect(Date.now() - started).toBeLessThan(1_500)
  })

  /* dmi-api#342: the Admin UI's Remove calls DELETE /admin/integrations/:id, which asks the engine to stop the
   * integration and then soft-deletes it whether or not the stop worked, recording the stop's failure in the delete's
   * log entry. So the route answers 200 for an integration whose engine never answered: it is gone from dmi-api, and
   * its engine may still be polling for it. That is why the UI removes only a STOPPED or NEW integration. Here no engine
   * answers, so the stop times out; the log's delete must name the failed stop and its cause. A new integration of its
   * own, since the tests above read the organization's. The idexx loop pins the rest of the removal against a real
   * engine. */
  it('DELETE /admin/integrations/:id still deletes an integration whose engine never answers, and its log names the failed stop', async () => {
    const admin = await adminLogin(ApiClient.create())
    const { id } = expectOk<{ id: string }>(
      await org.api.post('/integrations', {
        practiceId: org.practiceId,
        providerConfigurationId: org.providerConfigurationId,
        integrationOptions: { apiKey: `demo-key-${randomUUID().slice(0, 8)}` },
      }),
      'create the integration to remove',
    )

    const removed = await admin.delete(`/admin/integrations/${id}`)
    expect({ status: removed.status, text: removed.text }).toEqual({ status: 200, text: '' })
    expect((await admin.get(`/admin/integrations/${id}`)).status).toBe(404)

    const log = expectOk<{ total: number, data: Array<{ action: string, actorType: string, actor: string, error: string | null }> }>(
      await admin.get(`/admin/integrations/${id}/log`),
      'read the integration log',
    )
    console.log(`[engine-failures] the removed integration's log -> ${JSON.stringify(log.data)}`)
    const organizationName = expectOk<{ name: string }>(
      await org.jwt.get(`/organizations/${org.organizationId}`),
      'read the organization',
    ).name
    /* Newest first: the delete, then its create (dmi-api#436). Compared whole, so that a short log fails on its
     * entries rather than on reading one that is not there. */
    expect({
      total: log.total,
      entries: log.data.map(({ action, actorType, actor, error }) => ({ action, actorType, actor, error })),
    }).toEqual({
      total: 2,
      entries: [
        {
          action: 'delete',
          actorType: 'admin',
          actor: 'Admin',
          error: expect.stringMatching(new RegExp(`stopping integration ${id}\\b.*did not respond in time`)),
        },
        { action: 'create', actorType: 'organization', actor: organizationName, error: null },
      ],
    })
  }, 30_000)
})
