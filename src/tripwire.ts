/* Tripwires: tests for a defect that is still open.
 *
 * A tripwire asserts the CORRECT behaviour and runs as `it.failing`, so CI stays green while the
 * defect stands and goes red the moment it is fixed: jest then reports "Failing test passed even
 * though it was supposed to fail". It is a promise that someone will fix something, so it names the
 * issue that tracks the fix. That issue is this helper's first argument and ends up in the test's
 * title, where a red run shows it: `the order is reported SUBMITTED [dmi-engine-idexx-integration#93]`.
 *
 * When one fires, the fix has landed: turn `tripwire('<issue>', '<title>', fn)` into
 * `it('<title>', fn)` in the fix's companion commit, and say in the comment above it what it now
 * guards. Never relax the assertion instead (the README's "Tripwires").
 *
 * Every tripwire goes through here. ESLint refuses `.failing` anywhere else (.eslintrc.js), so
 * `grep -rnE '^[[:space:]]*tripwire\(' scenarios` lists every open tripwire and its issue. */

/* `<repo>#<number>` for a nominal-systems repo (`dmi-api#379`), or `<owner>/<repo>#<number>`.
 * The type rejects a placeholder ('not yet filed') or a comment URL (`…/issues/29#issuecomment-…`)
 * at compile time; ISSUE_REF below rejects what the type lets through, such as prose around a
 * reference, when the scenario file loads. Both check the form only: whether the issue is the
 * right one, and open, is for review. */
export type IssueRef = `${string}#${number}`

const ISSUE_REF = /^([a-z0-9-]+\/)?[a-z0-9-]+#[1-9]\d*$/

export function tripwire (issue: IssueRef, title: string, fn: jest.ProvidesCallback, timeout?: number): void {
  if (!ISSUE_REF.test(issue)) {
    throw new Error(`tripwire: '${issue}' is not an issue reference (expected <repo>#<n> or <owner>/<repo>#<n>), in '${title}'`)
  }
  // eslint-disable-next-line no-restricted-syntax -- the one place a tripwire is declared
  it.failing(`${title} [${issue}]`, fn, timeout)
}
