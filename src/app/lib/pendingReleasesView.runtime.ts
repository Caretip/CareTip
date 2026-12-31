/**
 * Release dates shown next to a live pending balance (R1): inline when not deferred; from the separate
 * read when deferred; never marked complete unless computed for the pending total that is displayed.
 *   npm run test:pending-releases-view
 */
import assert from "node:assert/strict";
import { releasesForDisplay } from "./pendingReleasesView";

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const r1 = [
  { availableOn: "2027-01-02T00:00:00.000Z", amountCents: 4000 },
  { availableOn: "2027-01-05T00:00:00.000Z", amountCents: 2789 },
];

console.log("pending releases view (R1)");

check("not deferred: inline releases are used unchanged", () => {
  assert.deepEqual(releasesForDisplay({ pendingCents: 6789, pendingReleases: r1, pendingReleasesComplete: true }, null), {
    releases: r1,
    complete: true,
  });
});

check("deferred and not yet loaded: nothing shown, not complete", () => {
  assert.deepEqual(releasesForDisplay({ pendingReleasesDeferred: true, pendingCents: 6789, pendingReleases: null }, null), {
    releases: null,
    complete: false,
  });
});

check("deferred and loaded for the same pending total: complete", () => {
  const view = releasesForDisplay(
    { pendingReleasesDeferred: true, pendingCents: 6789 },
    { balancesRetrieved: true, currency: "eur", pendingCents: 6789, pendingReleases: r1, pendingReleasesComplete: true },
  );
  assert.deepEqual(view, { releases: r1, complete: true });
});

check("balance moved between the two reads: shown as partial, never as complete", () => {
  const view = releasesForDisplay(
    { pendingReleasesDeferred: true, pendingCents: 7289 },
    { balancesRetrieved: true, currency: "eur", pendingCents: 6789, pendingReleases: r1, pendingReleasesComplete: true },
  );
  assert.equal(view.complete, false);
  assert.deepEqual(view.releases, r1);
});

check("separate read could not reach Stripe: nothing shown", () => {
  const view = releasesForDisplay(
    { pendingReleasesDeferred: true, pendingCents: 6789 },
    { balancesRetrieved: false, currency: "eur", pendingCents: 0, pendingReleases: null, pendingReleasesComplete: false },
  );
  assert.deepEqual(view, { releases: null, complete: false });
});

check("incomplete scan stays incomplete even when totals match", () => {
  const view = releasesForDisplay(
    { pendingReleasesDeferred: true, pendingCents: 6789 },
    { balancesRetrieved: true, currency: "eur", pendingCents: 6789, pendingReleases: [r1[0]!], pendingReleasesComplete: false },
  );
  assert.equal(view.complete, false);
});

console.log(`\n${passed} passed`);
