import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli } from "../src/archive-cli.js";
import { collect } from "../src/observations/intake.js";
import { reconcileReceipt, verifyReconciliation } from "../src/release/reconcile.js";
import { deriveWindow, releaseWindow, verifyDerived, verifyReceipt } from "../src/release/receipt.js";
import { encodeVolume } from "../src/wire/volume.js";
import { complete, correction, grant, plan, samples, window } from "./fixtures.js";

const late = (overrides: Parameters<typeof correction>[0] = {}) => encodeVolume(200, 2, [correction(overrides)]);

function issued() {
  const archive = collect([complete()]);
  const result = releaseWindow(archive, window);
  assert.equal(result.published, true);
  return result.receipt;
}

test("a provable late correction supersedes the historic credential side by side", () => {
  const receipt = issued();
  const archive = collect([complete(), encodeVolume(200, 2, [correction({ approval: 2, before: 3, after: 15 })])]);
  const result = reconcileReceipt(archive, receipt);
  assert.equal(result.status, "superseded");
  assert.equal(result.original.checksum, receipt.checksum);
  assert.deepEqual(result.changes.map(change => [change.tick, change.before, change.after]), [[130, 3, 15]]);
  assert.equal(result.derived.schema, 2);
  assert.equal(result.derived.supersedes, receipt.checksum);
  assert.equal(result.derived.total, 30);
  assert.deepEqual(verifyDerived(archive, receipt, result.derived), { verified: true });
  assert.deepEqual(verifyReceipt(archive, result.derived), { verified: true });
  // The historic receipt no longer replays against the enlarged archive.
  assert.deepEqual(verifyReceipt(archive, receipt), { verified: false, reason: "originals-changed" });
  assert.deepEqual(verifyReconciliation(archive, receipt, result), { verified: true, status: "superseded" });
});

test("corrections outside attribution, window or approval lineage do not move the conclusion", () => {
  const receipt = issued();
  const irrelevant = encodeVolume(201, 2, [
    correction({ device: 22, grant: 5, before: 0, after: 17 }),   // wrong device
    correction({ grant: 4, before: 0, after: 17 }),                  // wrong grant
    correction({ tick: 160, before: 10, after: 17 }),                // outside window
    correction({ station: 30, before: 3, after: 17 }),               // other station
  ]);  const archive = collect([complete(), irrelevant]);
  const result = reconcileReceipt(archive, receipt);
  assert.equal(result.status, "retained");
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.corrections.map(item => [item.tick, item.attributed]), [[130, false], [130, false]]);
  assert.deepEqual(verifyReconciliation(archive, receipt, result), { verified: true, status: "retained" });
});

test("a correction that restates the same value keeps the historic credential and emits one notice", () => {
  const receipt = issued();
  const noop = encodeVolume(202, 2, [correction({ approval: 2, before: 3, after: 3 })]);
  const first = reconcileReceipt(collect([complete(), noop]), receipt);
  const again = reconcileReceipt(collect([complete(), noop, Buffer.from(noop)]), receipt);
  assert.equal(first.status, "retained");
  assert.deepEqual(first.changes, []);
  assert.equal(again.status, "retained");
  assert.equal(again.checksum, first.checksum);
});

test("out of order corrections, duplicate copies and an unrelated station settle to one ordering", () => {
  const receipt = issued();
  const batch = encodeVolume(210, 2, [
    correction({ approval: 5, before: 15, after: 7 }),
    correction({ approval: 2, before: 3, after: 15 }),
  ]);
  const copy = encodeVolume(211, 2, [
    correction({ approval: 5, before: 15, after: 7 }),
    correction({ approval: 2, before: 3, after: 15 }),
  ]);
  const other = encodeVolume(300, 2, [
    plan({ station: 30 }), grant({ station: 30 }), samples([1, 1, 1, 1], { station: 30 }),
    correction({ station: 30 }),
  ]);
  const orders = [
    [complete(), batch],
    [buffer(batch), complete()],
    [complete(), copy, batch, other],
    [other, batch, complete(), copy],
  ];
  const results = orders.map(files => {
    const archive = collect(files);
    return reconcileReceipt(archive, receipt);
  });
  for (const result of results) {
    assert.equal(result.status, "superseded");
    assert.deepEqual(result.changes.map(change => [change.tick, change.before, change.after]), [[130, 3, 7]]);
    assert.equal(result.changes.length, 1);
    assert.deepEqual(new Set(result.corrections.map(item => item.approval)), new Set([2, 5]));
  }
  assert.deepEqual(new Set(results.map(result => result.checksum)).size, 2);
  // Same material, same notice: only the pure input permutation and the byte-identical copy converge.
  const derivedChecksums = results.map(result => result.status === "superseded" ? result.derived.checksum : "");
  assert.equal(results[0].checksum, results[1].checksum);
  assert.equal(results[2].checksum, results[3].checksum);
  assert.equal(derivedChecksums[0], derivedChecksums[1]);
  assert.equal(derivedChecksums[2], derivedChecksums[3]);
});

test("a broken approval chain withdraws the conclusion and retains the original with its cause", () => {
  const receipt = issued();
  const broken = late({ approval: 3, before: 99, after: 7 });
  const archive = collect([complete(), broken]);
  const result = reconcileReceipt(archive, receipt);
  assert.equal(result.status, "withdrawn");
  assert.equal(result.reason, "correction-chain-broken");
  assert.equal(result.original.checksum, receipt.checksum);
  assert.deepEqual(result.cause, [{ volume: 200, sequence: 1, hash: brokenPageHash(broken) }]);
  assert.deepEqual(verifyReconciliation(archive, receipt, result), { verified: true, status: "withdrawn" });
});

test("an explicit missing value introduced by a late correction withdraws without inventing a zero", () => {
  const receipt = issued();
  const archive = collect([complete(), late({ approval: 2, before: 3, after: null })]);
  const result = reconcileReceipt(archive, receipt);
  assert.equal(result.status, "withdrawn");
  assert.equal(result.reason, "explicit-missing");
  assert.equal(result.original.total, 18);
  assert.deepEqual(verifyReconciliation(archive, receipt, result), { verified: true, status: "withdrawn" });
});

test("conflicting content under one approval is withdrawn as ambiguous, not promoted", () => {
  const receipt = issued();
  const archive = collect([complete(), encodeVolume(203, 2, [
    correction({ approval: 2, before: 3, after: 15 }),
    correction({ approval: 2, before: 3, after: 16 }),
  ])]);
  const result = reconcileReceipt(archive, receipt);
  assert.equal(result.status, "withdrawn");
  assert.equal(result.reason, "approval-ambiguous");
});

test("re-delivered or already applied corrections keep the superseding credential authoritative", () => {
  const first = encodeVolume(150, 2, [correction({ approval: 2, before: 3, after: 15 })]);
  const receipt = releaseWindow(collect([complete(), first]), window);
  assert.equal(receipt.published, true);
  const reissued = receipt.receipt;
  const redelivery = encodeVolume(151, 2, [correction({ approval: 2, before: 3, after: 15 })]);
  const duplicate = reconcileReceipt(collect([complete(), first, redelivery]), reissued);
  assert.equal(duplicate.status, "retained");
  assert.deepEqual(duplicate.changes, []);
  const further = encodeVolume(152, 2, [correction({ approval: 3, before: 15, after: 4 })]);
  const advanced = reconcileReceipt(collect([complete(), first, further]), reissued);
  assert.equal(advanced.status, "superseded");
  assert.equal(advanced.derived.total, 19);
  assert.deepEqual(advanced.changes.map(change => [change.tick, change.before, change.after, change.approvals]),
    [[130, 15, 4, [3]]]);
});

test("a conflict confined to unrelated material leaves the issued credential intact", () => {
  const receipt = issued();
  const unrelated = encodeVolume(205, 2, [
    correction({ device: 30, grant: 1, approval: 2, before: 0, after: 1 }), // unauthorised device at 130
    correction({ device: 30, grant: 1, approval: 2, before: 0, after: 2 }), // same approval, conflicting content
  ]);
  const archive = collect([complete(), unrelated]);
  const result = reconcileReceipt(archive, receipt);
  assert.equal(result.status, "retained");
  assert.deepEqual(result.changes, []);
  assert.deepEqual(verifyReconciliation(archive, receipt, result), { verified: true, status: "retained" });
});

test("originals that no longer match the bound material cannot be reconciled", () => {
  const receipt = issued();
  const replaced = encodeVolume(100, 1, [plan(), grant(), samples([0, 4, 5, 10])]);
  const changed = reconcileReceipt(collect([replaced]), receipt);
  const absent = reconcileReceipt(collect([]), receipt);
  assert.ok(changed.status === "withdrawn" && changed.reason === "original-materials-changed");
  assert.ok(absent.status === "withdrawn" && absent.reason === "original-materials-changed");
  assert.deepEqual(verifyReconciliation(collect([replaced]), receipt, changed),
    { verified: false, reason: "originals-changed" });
});

test("derived credentials reject tampering, wrong links and foreign archives", () => {
  const receipt = issued();
  const archive = collect([complete(), late()]);
  const derived = deriveWindow(archive, window, receipt.checksum);
  assert.equal(derived.published, true);
  assert.deepEqual(verifyDerived(archive, receipt, derived.receipt), { verified: true });
  assert.deepEqual(verifyDerived(archive, { ...receipt, checksum: "0".repeat(64) }, derived.receipt),
    { verified: false, reason: "receipt-format" });
  assert.deepEqual(verifyDerived(archive, receipt, { ...derived.receipt, checksum: derived.receipt.checksum.replace(/^./, "0") }),
    { verified: false, reason: "receipt-format" });
  assert.deepEqual(verifyDerived(collect([complete()]), receipt, derived.receipt),
    { verified: false, reason: "originals-changed" });
  assert.deepEqual(verifyDerived(archive, receipt, receipt), { verified: false, reason: "receipt-format" });
  const otherPredecessor = releaseWindow(collect([complete()]), { ...window, start: 110 });
  assert.equal(otherPredecessor.published, false);
  const rewritten = { ...derived.receipt, supersedes: "f".repeat(64) };
  assert.deepEqual(verifyDerived(archive, receipt, rewritten), { verified: false, reason: "receipt-format" });
});

test("each reconciliation keeps a per-material-change record and is replayable", () => {
  const receipt = issued();
  const archive = collect([complete(), encodeVolume(204, 2, [
    correction({ approval: 2, before: 3, after: 15 }),
    correction({ approval: 3, before: 5, after: 6, tick: 140 }),
  ])]);
  const result = reconcileReceipt(archive, receipt);
  assert.equal(result.status, "superseded");
  assert.deepEqual(result.changes.map(change => [change.tick, change.before, change.after, change.approvals]), [
    [130, 3, 15, [2]],
    [140, 5, 6, [3]],
  ]);
  assert.deepEqual(result.evidence.map(ref => [ref.volume, ref.sequence]), [
    [100, 1], [100, 2], [100, 3], [204, 1], [204, 2],
  ]);
  assert.deepEqual(verifyReconciliation(archive, receipt, result), { verified: true, status: "superseded" });
  assert.deepEqual(verifyReconciliation(archive, receipt, { ...result, changes: [] }),
    { verified: false, reason: "report-changed" });
});

test("the CLI reconciles and re-verifies beside the original receipt", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "rain-reconcile-"));
  try {
    const base = join(sandbox, "base.rawd");
    const addition = join(sandbox, "late.rawd");
    const receiptFile = join(sandbox, "release.json");
    const reportFile = join(sandbox, "report.json");
    await writeFile(base, complete());
    await writeFile(addition, late());
    const receipt = issued();
    await writeFile(receiptFile, JSON.stringify(receipt));
    const report = await cli(["reconcile", receiptFile, base, addition]);
    assert.equal((report as { status: string }).status, "superseded");
    await writeFile(reportFile, JSON.stringify(report));
    assert.deepEqual(await cli(["reverify", receiptFile, reportFile, base, addition]),
      { verified: true, status: "superseded" });
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

function buffer(bytes: Buffer): Buffer {
  return Buffer.from(bytes);
}

function brokenPageHash(bytes: Buffer): string {
  const decoded = collect([bytes]).pages[0];
  assert.ok(decoded);
  return decoded.ref.hash;
}
