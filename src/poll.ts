import { expectOk } from './api-client'
import type { ApiClient, Json } from './api-client'

/* Shared polling helpers for the full-system scenarios. Each provider loop waits on the same shape of
 * thing — an order reaching a status, a report appearing — on its own cadence, so the interval and
 * budget stay per-caller while the loop itself lives here. */

/* Poll a request until `done` holds or the deadline passes; returns the last response either way, so
 * the caller asserts on a real value (and gets a legible diff) rather than on a timeout. */
export async function pollUntil<T> (
  fetchFn: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs: number,
  intervalMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last = await fetchFn()
  while (!done(last) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
    last = await fetchFn()
  }
  return last
}

/* ---- The states a result moves, each waited for on its own ----
 *
 * An integration hands dmi-api each results batch as two messages, `external_order_results` and
 * `external_results`, and dmi-api handles them independently, in no guaranteed order: one moves the
 * order to COMPLETED; the other saves the report (FINAL, PARTIAL, …) and only then writes
 * `report:updated`, retrying a throttled write after a second. So none of these states implies
 * another. A COMPLETED order can still have a REGISTERED report, a FINAL report a SUBMITTED order, and
 * either can be in place before its event. A test reads each of these states through a wait for that
 * state, never once after waiting for a different one (dmi-e2e#54: the idexx loop read the report once
 * after seeing COMPLETED, and failed whenever the read fell in between).
 *
 * Each helper waits up to its budget and then THROWS, naming what it last saw and how long it waited.
 * A state that never arrived therefore reads as exactly that, and not as a read that came too early. */

/* The default budget for a state that follows one the test has already waited for. Both messages leave
 * the integration together, so it normally follows within milliseconds. */
export const FOLLOWING_STATE_WAIT_MS = 20_000
const STATE_POLL_MS = 500

export interface StateWait {
  timeoutMs?: number
  /* Names the case in the error, where one test waits for several orders. */
  label?: string
}

async function waitForStatus (
  api: ApiClient,
  what: 'order' | 'report',
  orderId: string,
  status: string,
  { timeoutMs = FOLLOWING_STATE_WAIT_MS, label }: StateWait,
): Promise<Json> {
  const path = what === 'order' ? `/orders/${orderId}` : `/orders/${orderId}/report`
  const last = await pollUntil(
    async () => await api.get(path),
    (response) => response.ok && response.body?.status === status,
    timeoutMs,
    STATE_POLL_MS,
  )
  if (!last.ok || last.body?.status !== status) {
    const seen = last.ok ? `still ${String(last.body?.status)}` : `answering HTTP ${last.status}`
    const subject = what === 'order' ? `order ${orderId}` : `the report of order ${orderId}`
    throw new Error(
      `${label !== undefined ? `${label}: ` : ''}${subject} was ${seen} after waiting ${timeoutMs / 1000} s for ${status}`,
    )
  }
  return last.body
}

/* Wait until the order has `status`, and return the order. */
export async function waitForOrderStatus (api: ApiClient, orderId: string, status: string, wait: StateWait = {}): Promise<Json> {
  return await waitForStatus(api, 'order', orderId, status, wait)
}

/* Wait until the order's report has `status`, and return the report. */
export async function waitForReportStatus (api: ApiClient, orderId: string, status: string, wait: StateWait = {}): Promise<Json> {
  return await waitForStatus(api, 'report', orderId, status, wait)
}

export interface LifecycleEvent {
  seq: number
  type: string
  data?: { orderId?: string, reportId?: string, status?: string }
}

/* An event type, or a type and the status its data must carry: an `order:updated` says which status
 * the order moved to, and only one of them may be the one the test means. */
export type EventMatch = string | { type: string, status: string }

const describeMatch = (match: EventMatch): string => typeof match === 'string' ? match : `${match.type} (${match.status})`
const matches = (event: LifecycleEvent, match: EventMatch): boolean => typeof match === 'string'
  ? event.type === match
  : event.type === match.type && event.data?.status === match.status

const EVENTS_PAGE = 1000

/* Wait until every one of `types` is among this order's or report's events after `afterSeq` (0: all
 * of them), and return all of the order's and report's events for the caller's own
 * assertions. Scoped to the ids explicitly, rather than assuming the stream holds this test's events
 * alone (/events was once unscoped across tenants, dmi-api#339). */
export async function waitForEvents (
  api: ApiClient,
  ids: { orderId: string, reportId?: string },
  types: EventMatch[],
  { afterSeq = 0, timeoutMs = FOLLOWING_STATE_WAIT_MS, label }: StateWait & { afterSeq?: number } = {},
): Promise<LifecycleEvent[]> {
  const read = async (): Promise<LifecycleEvent[]> => {
    const stream = expectOk<{ total: number, data: LifecycleEvent[] }>(
      await api.get('/events', { start_seq: 0, limit: EVENTS_PAGE }),
      'list events',
    )
    /* One page holds the organization's whole stream, as long as it is a fresh one. Past a page, an
     * event this wait needs could be on another page and look as if it never came: refuse instead.
     * Compared with the page, not with the rows returned: dmi-api counts the events and fetches them
     * in two reads at once, so an event written between the two makes `total` one more than the rows
     * of a stream far below a page. */
    if (stream.total > EVENTS_PAGE) {
      throw new Error(`the organization has ${stream.total} events, more than one ${EVENTS_PAGE}-event page; waitForEvents reads one`)
    }
    return stream.data.filter((event) =>
      event.data?.orderId === ids.orderId || (ids.reportId !== undefined && event.data?.reportId === ids.reportId))
  }
  const missing = (events: LifecycleEvent[]): string[] => {
    const after = events.filter((event) => event.seq > afterSeq)
    return types.filter((match) => !after.some((event) => matches(event, match))).map(describeMatch)
  }
  const events = await pollUntil(read, (current) => missing(current).length === 0, timeoutMs, STATE_POLL_MS)
  const notSeen = missing(events)
  if (notSeen.length > 0) {
    const seen = [...new Set(events.filter((event) => event.seq > afterSeq)
      .map((event) => event.data?.status !== undefined ? `${event.type} (${event.data.status})` : event.type))]
    throw new Error(
      `${label !== undefined ? `${label}: ` : ''}no ${notSeen.join(', ')} for order ${ids.orderId}` +
      `${ids.reportId !== undefined ? ` / report ${ids.reportId}` : ''}${afterSeq > 0 ? ` after seq ${afterSeq}` : ''} ` +
      `after waiting ${timeoutMs / 1000} s; seen: ${seen.length > 0 ? seen.join(', ') : 'none'}`,
    )
  }
  return events
}
