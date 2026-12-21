# Working in dmi-e2e

Guidance for AI-assisted sessions in this repo. [README.md](README.md) documents the harness itself —
how to run it, every environment variable, what a tripwire is and how to list them. This file is
about how to **change** this repo without degrading the gate. The rules below were each learned the hard way; the
short version is that this suite's only product is a trustworthy red.

## What this repo is

Black-box e2e for the DMI platform: a fast suite (smoke, tenant isolation, event-store throttling
and engine failures against a real dmi-api), plus per-provider full-stack loops
(`HARNESS_FULL_STACK=1 HARNESS_STACK=<provider>`) that boot the **real** provider integration
container against a **synthetic** provider mock and assert the order → result → report loop
closes. This repo is **public**.

## Every assertion must be able to fail

A green e2e suite that cannot go red is worse than no suite — it manufactures confidence. A
retrospective mutation pass over an earlier loop found most mutations to the mock left the suite
green; the assertions were decorative. So:

- **When you add or change an assertion or mock behaviour, prove it can fail.** Mutate the mock —
  rename a field the integration's mapper reads, change a value the scenario asserts, drop an item,
  serve an empty set — and confirm the suite goes **red with a message naming what broke**. Revert
  the mutation. If a mutation leaves the suite green, the assertion is decorative: fix it.
- **Assert values, not existence.** `toBeDefined()` is as true of `LOW` as of `HIGH`. Compare result
  codes, units, numbers, reference-range bounds, and the identity chain report → order → patient.
- **Know the wire-value traps:** dmi-api persists enum *wire* values (`'H'`, not `'HIGH'`), and a
  deleted in-range interpretation serialises as `null`, not `undefined`.
- **A defect the suite finds gets a tripwire.** Write the test for the *correct* behaviour, declare
  it with `tripwire('<repo>#<n>', title, fn)` (`src/tripwire.ts`), and state in its comment what it
  expects, what happens today and why. Name the issue it waits for. If there is none, draft one
  and hand it to the human running the session, who decides where it is filed; the tripwire lands
  once the issue exists. Pair it with a passing test that proves the path is live, because a
  tripwire cannot tell "still broken" from "never ran". When the fix lands, make it a plain `it` in the
  companion commit and keep the test as a regression guard.
- **Never "fix" a red build by relaxing an assertion.** See the README's section of the same name —
  reds here are usually the suite doing its job.

## Mocks imitate the provider, not the test

A mock written alongside its own test encodes the author's *reading* of the provider contract; when
that reading is wrong, mock and integration agree on a fiction and the test is green forever.

- **Read the integration's source first, write the mock second.** The contract is what the
  integration's client, mappers and interceptors actually send and parse — verify endpoints, auth,
  field names and element forms there; don't assume.
- **Validate, never default.** A mock that fills in a missing field can fabricate exactly the value
  the scenario asserts — the test then passes *because* of the defect it should catch. Reject
  missing required fields with the provider's error status; a regressed integration must produce a
  loud red.
- **Error envelopes are part of the contract.** Match the *field names* and the *code values* the
  integration's error mapper actually reads (e.g. an envelope keyed `errorCode` where the mock said
  `code` leaves the mapper's real branch unexercised — the test stays red-capable but proves less
  than it claims). After wiring a rejection, trigger it once and read the surfaced HTTP error:
  "goes red" is not the same as "surfaces correctly". One provider can speak several error dialects
  (its feeds, its write endpoints and its token grant may each differ) and can enforce request
  headers strictly. Emit each envelope where the integration meets it, and enforce the provider's
  content negotiation, so a client-side tidy-up such as an explicit `Accept` goes red here rather
  than in production.
- **Model the provider's acknowledge semantics** (results persist until acked, then stop). A mock that
  serves results unconditionally forever leaves the integration's ack path untested. Those semantics
  differ per provider: the status an ack answers with, what a duplicate ack returns, whether an
  acked item leaves the feed or is only filtered from it, and whether the order and result channels
  are independent. Establish them for each provider, and never inherit them from another loop's
  mock.
- **Where a poll can fail without a trace, assert its acknowledgement.** Some integrations catch and
  swallow poll errors, so a poll that died midway looks exactly like a healthy one that found
  nothing. Assert that the mock saw each acknowledge channel, as positive evidence the poll ran to
  completion, and check the mock's response shapes against the mapper's accessors up front, because
  iterating against the running stack gives no feedback.
- **Use real provider catalogue codes** (test mnemonics) in the mock's catalogue, and **enforce it** —
  an invented code that both mock and scenario agree on is evidence about the author, not the
  provider.

## Per-provider differences that bite

- **Know what each result mapper stamps.** Since
  [dmi-api#384](https://github.com/nominal-systems/dmi-api/pull/384) (the fix for
  [dmi-api#334](https://github.com/nominal-systems/dmi-api/issues/334)) a result reconciles into its
  order whether or not the caller supplied a `pims:patient:id`; two differing ids still refuse, as do
  a different patient name or client last name. Which identifier system a result mapper stamps the
  echoed patient id with (idexx `pims:patient:id`, antech-v3 `antech:pet:id`) is still worth knowing
  when asserting on a result, and a mapper that attaches no `.order` to a result (zoetis,
  wisdom-panel) makes reconciliation pure `externalId`. And mind the shared `orderPayload()`: a
  `patient:` override replaces the whole default patient, identifier included. That no longer
  strands an order, but it drops the id the forwarded-patient assertions read — merge the fields you
  change into the default instead.
- **Ref-mapped fields need value assertions, or they are not tested at all.** dmi-api maps an
  order's species/sex/breed from its canonical refs to provider codes before handing it to the
  engine, and falls back to forwarding the raw string when nothing resolves — so a scenario that
  places an order with a non-ref string exercises no mapping and cannot detect one breaking. Place
  with the canonical ref code (look it up by name over `GET /refs/*` — `lookupRefCode()` in
  `src/refs.ts`; dmi's codes are opaque UUIDs), assert the **provider's** vocabulary arrived at the
  mock, and make sure the two strings differ. Which fields are mapped at all varies: check the
  provider's `provider_ref` rows, not just its reference endpoints. Where the integration
  substitutes a default for a value it does not recognise, place orders whose correct mapping
  differs from that default, so a completely broken mapping goes red naming the default instead of
  delivering the right value by accident.
- **Watch element multiplicity in XML dialects.** Where an integration calls `.find`/`.filter`/`.map`
  on a parsed collection without normalising, a one-element response deserialises to an object and
  throws. Grep the mapper and service for that before deciding how many of each element to emit. Then
  **enforce the requirement in the mock's control plane** with an explanatory error — a shape rule
  stated only in a comment leaves the next author a silent poll timeout.
- **A more faithful mock can WEAKEN an assertion that was sound against a cruder one.** Assertion
  strength does not transfer with the template — re-derive it per provider. Worked example: the idexx
  mock drops an order from the orders feed permanently once acked, so the only route to a
  `COMPLETED` order is the results channel, and waiting on `COMPLETED` is a fair reconciliation proof
  there. The antech-v3 mock does too, but seeding a result also flips its order status, and an order
  the orders poll has not yet acknowledged is still on the orders feed — so the orders channel, which
  applies no identity guard, can complete it in that tick. An antech-v3 completion proof must wait for
  the ack first, as both the loop's completion test and the dmi-api#334 guard do. The
  zoetis mock instead models the provider's re-notification on status change, which is more
  faithful — and that extra fidelity lets its orders poll reach `COMPLETED` on its own, so the same
  assertion passes with the results channel severed outright. It has to wait on the report reaching
  `FINAL`. Ask of every completion assertion: **which channels can satisfy this, and is the one I
  mean the only one?**
- **Wait for each state you read, with `src/poll.ts`'s helpers.** A COMPLETED order does not mean
  its report is filed, nor a FINAL report its order or its event: dmi-api handles a result's two
  messages independently. `waitForOrderStatus`, `waitForReportStatus` and `waitForEvents` wait and
  then fail naming what they last saw; the comment above them says why
  ([dmi-e2e#54](https://github.com/nominal-systems/dmi-e2e/issues/54)). The same holds at the mock:
  an integration acknowledges a result after it emits it, so poll for an acknowledgement rather than
  read it once after a dmi-api state.
- **The idexx integration decides device inclusion from the provider catalogue.** It fetches
  `/ref/tests`, and an order with any `inHouse` code must carry a `devices` serial or it is refused
  before reaching the provider; an all-reference-lab order has its devices stripped. The mock's
  catalogue flags are therefore load-bearing: pick codes by flag, never by position. The two halves
  are guarded differently, on purpose. The Include half the mock enforces too, so the integration's
  kill switch (`IDEXX_DEVICE_RULE_ENABLED`) cannot quietly turn the check off. The Exclude half it
  does **not** — whether the provider tolerates a device on a reference-lab order is unverified, so a
  refusal would be invention — which leaves the scenario's control-plane assertion (device sent,
  `ivls` empty) as the only detector on that side. Read the order's device serial from the mock's
  `/ivls/devices`, never a literal.
- **Poll intervals are dialled down.** Every loop's integration reads its poll interval from the
  environment, and compose sets 3 s (`HARNESS_*_POLL_MS`); their defaults are 30 s to 10 min.
  Budget scenario timeouts for at least one full poll tick and don't mistake the wait for a hang.
- **A loop can be hosted by a shared engine container, built from several checkouts.** The Antech
  V6 and Wisdom Panel integrations are npm modules imported by `dmi-engine`; their loops stand up
  the real engine, as prod runs it (an `api` process for the MQTT handlers, a `worker` for the
  polling jobs), from one image that packs each module from its sibling checkout and installs it
  over the engine's published dependency. Test the working trees, not what `npm install` would
  fetch; list every checkout in the registry entry so the run report records them all (the one
  deliberate exception is dmi-engine-common, an opt-in checkout through `DMI_ENGINE_COMMON_DIR` that
  is `commonCheckout` in `src/stacks.js`, not in any entry, so that the nightly, the workflows and
  slot trees do not take it up unasked; the report records it, or the published version, either
  way); the engine
  has no health endpoint, so readiness is the mock's `/status` and the scenario's first poll wait
  absorbs the engine's start. Ref data for such a provider is seeded the operator's way — read it
  through the engine (`GET /refs/<kind>/<providerId>`), map it over the admin API — never from
  literals in the test. The two engine services carry BOTH loops' compose profiles, and depend on
  no mock: compose refuses a project in which a service enabled by two profiles depends on a
  service enabled by only one ("depends on undefined service" under the other), and the ordering
  would buy nothing — the engine first reaches a mock after the harness has waited on that mock's
  `/status` and the scenario has created an integration.
- Reuse the shared foundation (`HARNESS_STACK` selector, compose profiles, `src/seed.ts`,
  `src/poll.ts`, `src/containers.ts`, `src/env.ts`) rather than forking it per provider. **A new
  loop is one entry in `src/stacks.js`** (stack key → provider id, scenario, compose profile, the
  checkouts it is built from, mock endpoint, poll class) plus its compose profile, scenario and
  workflow — never another `if (env.stack === …)`; everything that varies by stack reads the
  registry. The key is the harness's name, not dmi-api's provider id: where a provider has several
  API generations the key carries the generation (`antech-v3`, `antech-v6`; dmi-api's ids are
  `antech` and `antech-v6`), and no key may be a prefix of another — the workflow `paths:` globs
  are `scenarios/<key>*.e2e.ts`, so `antech` next to `antech-v6` would fire on both.
- **Every host port and every image name belongs to a slot.** Several harness runs can share a
  machine, one per slot (`src/slots.js`: ports + 10 per slot, compose project `dmi-e2e-s<n>`), and
  runs in different slots must share nothing — two runs that do share a database or a broker corrupt
  each other without an error. So a new published port is `${HARNESS_<NAME>_PORT:-<default>}`,
  with its default in `src/slots.js` (a base service) or its registry entry (a mock), and an image
  this repo names is `${COMPOSE_PROJECT_NAME:-dmi-e2e}-<name>` — compose's own naming for what it
  builds. `verifySlots()` refuses anything else at the start of every run.
- **One name per mock: `<stack>-mock`, in every position** — directory, compose service, log
  prefix, `/status` service name, readiness label, env prefix `HARNESS_<STACK>_MOCK_*`. The
  provider's product name (VetConnect Plus, VetSync) belongs in prose only; a mock that goes by
  several names is a mock nobody can grep for.

## Data hygiene — this repo is public, and history is permanent

- **No credentials, real hostnames, or captured clinic/patient data — anywhere, ever**, including
  compose files, workflow files, comments, test names, and **git history** (a secret committed and
  later removed is still published).
- **Mock data is synthetic, authored fresh from the shapes.** Treat fixtures inside the private
  integration repos as potentially containing real clinic/patient data: read them to learn
  structure, copy no values. Genuine provider *catalogue* identifiers (test codes) are fine and
  preferred.
- **Never point the harness at a live provider host.** All base URLs resolve to the mock or the
  compose network.

## Git and PR discipline

- **There is no branch protection.** Branch from your local updated `main`
  (`git pull --ff-only && git switch -c <topic>`), never `git checkout -b <topic> origin/main`
  (that tracks `main`, and a stray push lands there). Make the first push explicit
  (`git push -u origin <topic>`) and verify `git rev-parse --abbrev-ref @{u}`.
- **Humans review and merge.** Never merge a PR; never post issue/PR comments or tick checkboxes on
  a human's behalf — draft the text and hand it over.
- **Provider PRs stay provider-only.** Cross-cutting changes (shared `src/`, another provider's
  scenario or workflow) go in their own PR so provider branches rebase cleanly.
- **Keep a running log in the PR description** — Progress, Corrections (where dmi-api or the
  integration differed from expectation), Deviations (+ why), Blockers, Findings (SUSPECTED = read
  from source, not exercised; CONFIRMED = reproduced by this suite against a running system; with
  evidence either way).
- **Defects found in private integration repos get no specifics here — and don't file them
  yourself.** Surface them to the human running the session, in a clearly separated section of your
  output; the human decides where (and whether) each gets tracked. In this repo, at most a neutral
  "tracked privately" note.

## Running

See the README ("Running it", "Environment"). Practical notes: prefer native Linux (the full-stack
loops build the integration Dockerfiles, which needs a GitHub Packages `read:packages` token as
`GHP_TOKEN`); a cold run is `docker compose down -v` first (a slot tree's `.env` points a bare `docker compose` at its own slot; with only `HARNESS_SLOT` set, add `-p dmi-e2e-s<n>` or you take down slot 0's stack); `maxWorkers: 1` is load-bearing —
scenarios share one database and one event stream and must not race.
