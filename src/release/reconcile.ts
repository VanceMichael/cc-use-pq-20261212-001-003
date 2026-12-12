import type { Reading } from "../wire/records.js";
import type { Page, PageRef } from "../wire/volume.js";
import { authorisedDevice, registerDevices, type Window } from "../observations/authority.js";
import { summariseSeries, type CoverageInterval, type CoverageReport } from "../observations/coverage.js";
import { readSeries, type Series } from "../observations/effective.js";
import { pagesOf, type Archive } from "../observations/intake.js";
import {
  deriveWindow,
  parseReceipt,
  stableDigest,
  type AnyReceipt,
  type DerivedReceipt,
} from "./receipt.js";

/**
 * What a late correction does to an already issued credential:
 *  - retained: the effective decision is unchanged, so the historic credential
 *    stays authoritative and no additional notice is emitted;
 *  - superseded: an attributable, provable late correction changed the
 *    decision, so a derived credential naming its predecessor is issued;
 *  - withdrawn: the correction chain cannot be confirmed or the material now
 *    carries an explicit gap, so the conclusion is retracted while the
 *    original issuance and the cause remain intact.
 */
export type ReconcileStatus = "retained" | "superseded" | "withdrawn";

export type WithdrawalReason =
  | "explicit-missing"
  | "correction-chain-broken"
  | "approval-ambiguous"
  | "window-unavailable"
  | "original-materials-changed"
  | "cannot-replay";

export interface LateCorrection {
  tick: number;
  device: number;
  grant: number;
  approval: number;
  before: Reading;
  after: Reading;
  /** Attribution is provable only when the named device and grant hold authority at the tick. */
  attributed: boolean;
  refs: PageRef[];
}

export interface MaterialChange {
  tick: number;
  before: Reading;
  after: Reading;
  beforeStatus: string;
  afterStatus: string;
  /** Approvals that contributed to the changed outcome, in approval order. */
  approvals: number[];
  /** Late pages responsible for this change, in stable order. */
  refs: PageRef[];
}

export interface ReconcileBase {
  original: AnyReceipt;
  /** One entry per distinct late correction outside the original evidence. */
  corrections: LateCorrection[];
  /** Cells whose effective outcome moved, one entry per cell regardless of duplicate copies. */
  changes: MaterialChange[];
  /** Every page the reconciliation consulted, in stable order. */
  evidence: PageRef[];
  /** Digest binding input material and outcome, so a report can be replayed. */
  checksum: string;
}

export type ReconcileResult =
  | (ReconcileBase & { status: "retained" })
  | (ReconcileBase & { status: "superseded"; derived: DerivedReceipt })
  | (ReconcileBase & { status: "withdrawn"; reason: WithdrawalReason; cause: PageRef[] });

type AvailableSeries = Extract<Series, { status: "available" }>;

interface Decision {
  revision: number;
  interval: number;
  total: number;
  band: number;
  bandReached: boolean;
  summary: CoverageInterval;
}

function pageKey(ref: PageRef): string {
  return ref.volume + ":" + ref.sequence;
}

function compareRefs(a: PageRef, b: PageRef): number {
  return a.volume - b.volume || a.sequence - b.sequence || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0);
}

function stableRefs(refs: Iterable<PageRef>): PageRef[] {
  const seen = new Map<string, PageRef>();
  for (const ref of refs) {
    seen.set(pageKey(ref), ref);
  }
  return Array.from(seen.values()).sort(compareRefs);
}

function decisionOf(series: Series): { series: AvailableSeries; decision: Decision } | null {
  if (series.status !== "available") {
    return null;
  }
  const coverage: CoverageReport = summariseSeries(series);
  if (coverage.status !== "complete") {
    return null;
  }
  return {
    series,
    decision: {
      revision: series.revision,
      interval: series.interval,
      total: coverage.total!,
      band: series.band,
      bandReached: coverage.bandReached!,
      summary: coverage.intervals[0],
    },
  };
}

function receiptDecision(receipt: AnyReceipt): Decision {
  return {
    revision: receipt.revision,
    interval: receipt.interval,
    total: receipt.total,
    band: receipt.band,
    bandReached: receipt.bandReached,
    summary: receipt.summary,
  };
}

function sameDecision(left: Decision, right: Decision): boolean {
  return left.revision === right.revision
    && left.interval === right.interval
    && left.total === right.total
    && left.band === right.band
    && left.bandReached === right.bandReached
    && stableDigest(left.summary) === stableDigest(right.summary);
}

function receiptWindow(receipt: AnyReceipt): Window {
  return { station: receipt.window.station, start: receipt.window.start, end: receipt.window.end };
}

/** The credential remains bound to the exact original volumes it was issued over. */
function originsIntact(archive: Archive, receipt: AnyReceipt): boolean {
  return receipt.volumes.every(volume => archive.originals.get(volume.volume)?.digest === volume.digest);
}

/**
 * Removes only the late correction pages while keeping every original page.
 * Replaying that reduced archive must reproduce the historic decision;
 * otherwise the received originals are not the material the credential was
 * issued against.
 */
function withoutLateCorrections(archive: Archive, late: readonly Page[]): Archive {
  const dropped = new Set(late.map(page => pageKey(page.ref)));
  return {
    ...archive,
    pages: archive.pages.filter(page =>
      page.record.kind !== "correction" || !dropped.has(pageKey(page.ref))),
  };
}

function gatherLate(archive: Archive, receipt: AnyReceipt, window: Window):
  { corrections: LateCorrection[]; pages: Page[] } {
  const cited = new Set(receipt.evidence.map(pageKey));
  const devices = registerDevices(archive, window.station);
  const corrections = pagesOf(archive, window.station, "correction")
    .filter(page => page.record.tick >= window.start && page.record.tick < window.end)
    .filter(page => !cited.has(pageKey(page.ref)))
    .toSorted((a, b) => a.record.tick - b.record.tick
      || a.record.approval - b.record.approval
      || a.record.device - b.record.device
      || a.record.grant - b.record.grant
      || compareRefs(a.ref, b.ref));

  const ownership = new Map<number, { device: number; grant: number }>();
  const grouped = new Map<string, LateCorrection>();
  for (const page of corrections) {
    const record = page.record;
    let owner = ownership.get(record.tick);
    if (!owner) {
      const result = authorisedDevice(devices, record.tick);
      owner = result.status === "authorised"
        ? { device: result.device.grant.device, grant: result.device.grant.grant }
        : { device: -1, grant: -1 };
      ownership.set(record.tick, owner);
    }
    const key = [record.tick, record.device, record.grant, record.approval,
      record.before ?? "null", record.after ?? "null"].join(":");
    const existing = grouped.get(key);
    if (existing) {
      existing.refs.push(page.ref);
      continue;
    }
    grouped.set(key, {
      tick: record.tick,
      device: record.device,
      grant: record.grant,
      approval: record.approval,
      before: record.before,
      after: record.after,
      attributed: owner.device === record.device && owner.grant === record.grant,
      refs: [page.ref],
    });
  }
  return { corrections: Array.from(grouped.values()), pages: corrections };
}

interface Interruption {
  reason: WithdrawalReason;
  refs: PageRef[];
  ticks: number[];
}

function interruption(series: Series): Interruption | null {
  if (series.status !== "available") {
    return { reason: "window-unavailable", refs: series.planSources, ticks: [] };
  }
  const conflicts = series.cells.filter(cell => cell.status === "correction-conflict");
  if (conflicts.length) {
    const failed = conflicts.flatMap(cell => cell.steps.filter(step => !step.applied));
    return {
      reason: failed.some(step => step.reason === "approval-ambiguous")
        ? "approval-ambiguous"
        : "correction-chain-broken",
      refs: stableRefs(failed.flatMap(step => step.refs)),
      ticks: conflicts.map(cell => cell.tick),
    };
  }
  const missing = series.cells.filter(cell => cell.status === "explicit-missing");
  if (missing.length) {
    return {
      reason: "explicit-missing",
      refs: stableRefs(missing.flatMap(cell => [...cell.sources, ...cell.amendments])),
      ticks: missing.map(cell => cell.tick),
    };
  }
  if (series.cells.some(cell => cell.status !== "measured")) {
    return {
      reason: "window-unavailable",
      refs: stableRefs(series.cells.flatMap(cell => [...cell.sources, ...cell.amendments])),
      ticks: [],
    };
  }
  return null;
}

function changedTicks(baseline: Series, current: Series): Set<number> {
  const ticks = new Set<number>();
  if (baseline.status !== "available" || current.status !== "available") {
    return ticks;
  }
  for (const [index, oldCell] of baseline.cells.entries()) {
    const newCell = current.cells[index];
    if (oldCell.tick === newCell.tick
        && (oldCell.status !== newCell.status || oldCell.reading !== newCell.reading)) {
      ticks.add(newCell.tick);
    }
  }
  return ticks;
}

function changesBetween(baseline: Series, current: Series, late: readonly LateCorrection[]): MaterialChange[] {
  if (baseline.status !== "available" || current.status !== "available") {
    return [];
  }
  const latePages = new Set(late.flatMap(correction => correction.refs.map(pageKey)));
  const changes: MaterialChange[] = [];
  for (const [index, oldCell] of baseline.cells.entries()) {
    const newCell = current.cells[index];
    if (oldCell.tick !== newCell.tick) {
      continue;
    }
    if (oldCell.status === newCell.status && oldCell.reading === newCell.reading) {
      continue;
    }
    const refs = stableRefs(newCell.amendments.filter(ref => latePages.has(pageKey(ref))));
    const contributing = newCell.steps
      .filter(step => step.refs.some(ref => latePages.has(pageKey(ref))))
      .map(step => step.approval);
    changes.push({
      tick: newCell.tick,
      before: oldCell.reading,
      after: newCell.reading,
      beforeStatus: oldCell.status,
      afterStatus: newCell.status,
      approvals: Array.from(new Set(contributing)).sort((a, b) => a - b),
      refs,
    });
  }
  return changes;
}

function checksumFor(
  original: AnyReceipt,
  corrections: readonly LateCorrection[],
  changes: readonly MaterialChange[],
  evidence: readonly PageRef[],
  outcome: { status: ReconcileStatus; derived: string | null; reason: WithdrawalReason | null; cause: readonly PageRef[] },
): string {
  return stableDigest({
    supersedes: original.checksum,
    window: original.window,
    corrections: corrections.map(correction => ({
      tick: correction.tick,
      device: correction.device,
      grant: correction.grant,
      approval: correction.approval,
      before: correction.before,
      after: correction.after,
      attributed: correction.attributed,
      refs: stableRefs(correction.refs),
    })),
    changes: changes.map(change => ({
      tick: change.tick,
      before: change.before,
      after: change.after,
      beforeStatus: change.beforeStatus,
      afterStatus: change.afterStatus,
      approvals: change.approvals,
      refs: change.refs,
    })),
    evidence: stableRefs(evidence),
    status: outcome.status,
    derived: outcome.derived,
    reason: outcome.reason,
    cause: stableRefs(outcome.cause),
  });
}

export function reconcileReceipt(archive: Archive, candidate: unknown): ReconcileResult {
  const original = parseReceipt(candidate);
  const window = receiptWindow(original);
  const late = gatherLate(archive, original, window);
  const evidence = stableRefs([...original.evidence, ...late.pages.map(page => page.ref)]);
  const finish = (
    outcome: { status: ReconcileStatus; derived: DerivedReceipt | null; reason: WithdrawalReason | null; cause: PageRef[] },
    changes: MaterialChange[],
  ) => {
    const base: ReconcileBase = {
      original,
      corrections: late.corrections,
      changes,
      evidence,
      checksum: checksumFor(original, late.corrections, changes, evidence, {
        status: outcome.status,
        derived: outcome.derived?.checksum ?? null,
        reason: outcome.reason,
        cause: outcome.cause,
      }),
    };
    if (outcome.status === "superseded" && outcome.derived) {
      return { ...base, status: "superseded" as const, derived: outcome.derived };
    }
    if (outcome.status === "withdrawn") {
      return { ...base, status: "withdrawn" as const, reason: outcome.reason!, cause: outcome.cause };
    }
    return { ...base, status: "retained" as const };
  };

  if (!originsIntact(archive, original)) {
    return finish({
      status: "withdrawn", derived: null, reason: "original-materials-changed",
      cause: stableRefs(original.evidence),
    }, []);
  }

  const baselineSeries = readSeries(withoutLateCorrections(archive, late.pages), window);
  const baseline = decisionOf(baselineSeries);
  if (!baseline || !sameDecision(baseline.decision, receiptDecision(original))) {
    return finish({
      status: "withdrawn", derived: null, reason: "original-materials-changed",
      cause: stableRefs(original.evidence),
    }, []);
  }

  const currentSeries = readSeries(archive, window);
  const changes = changesBetween(baselineSeries, currentSeries, late.corrections);
  const touched = changedTicks(baselineSeries, currentSeries);
  const blocked = interruption(currentSeries);
  if (blocked) {
    // Only an interruption at a cell a late correction actually moved retracts
    // the conclusion. A conflict elsewhere belongs to unrelated material.
    const onTouchedCell = blocked.ticks.some(tick => touched.has(tick));
    if (onTouchedCell || blocked.reason === "window-unavailable") {
      return finish({ status: "withdrawn", derived: null, reason: blocked.reason, cause: blocked.refs }, changes);
    }
  }

  const current = decisionOf(currentSeries);
  if (!current) {
    return finish({
      status: "withdrawn", derived: null, reason: "cannot-replay",
      cause: currentSeries.status === "available" ? [] : stableRefs(currentSeries.planSources),
    }, changes);
  }
  if (sameDecision(current.decision, receiptDecision(original))) {
    // Nothing provable moved the conclusion: keep the historic credential and
    // emit no additional notice for duplicate or irrelevant material.
    return finish({ status: "retained", derived: null, reason: null, cause: [] }, changes);
  }

  const derived = deriveWindow(archive, window, original.checksum);  if (!derived.published
      || !sameDecision({
        revision: derived.receipt.revision,
        interval: derived.receipt.interval,
        total: derived.receipt.total,
        band: derived.receipt.band,
        bandReached: derived.receipt.bandReached,
        summary: derived.receipt.summary,
      }, current.decision)) {
    return finish({
      status: "withdrawn", derived: null, reason: "cannot-replay",
      cause: stableRefs([...late.pages.map(page => page.ref), ...current.series.planSources]),
    }, changes);
  }
  return finish({ status: "superseded", derived: derived.receipt, reason: null, cause: [] }, changes);
}

const HEX = /^[0-9a-f]{64}$/;

function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new TypeError("reconciliation rows expected");
  }
  return value.map(row => {
    if (typeof row !== "object" || row === null || Array.isArray(row)) {
      throw new TypeError("reconciliation row expected");
    }
    return row as Record<string, unknown>;
  });
}

function hashString(value: unknown): string {
  if (typeof value !== "string" || !HEX.test(value)) {
    throw new TypeError("reconciliation hash expected");
  }
  return value;
}

function readPageRefs(value: unknown): PageRef[] {
  return rows(value).map(row => ({
    volume: hashNumber(row.volume),
    sequence: hashNumber(row.sequence),
    hash: hashString(row.hash),
  }));
}

function readNumbers(value: unknown): number[] {
  if (!Array.isArray(value)) {
    throw new TypeError("reconciliation number list expected");
  }
  return value.map(hashNumber);
}

function hashNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("reconciliation number expected");
  }
  return value;
}

function optionalNumber(value: unknown): Reading {
  return value === null ? null : hashNumber(value);
}

function reportChecksum(report: Record<string, unknown>): string {
  const status = report.status;
  if (status !== "retained" && status !== "superseded" && status !== "withdrawn") {
    throw new TypeError("reconciliation status expected");
  }
  const original = reportRow(report.original);
  if (typeof original.checksum !== "string") {
    throw new TypeError("original receipt expected");
  }
  const corrections = rows(report.corrections).map(row => ({
    tick: hashNumber(row.tick),
    device: hashNumber(row.device),
    grant: hashNumber(row.grant),
    approval: hashNumber(row.approval),
    before: optionalNumber(row.before),
    after: optionalNumber(row.after),
    attributed: row.attributed === true,
    refs: readPageRefs(row.refs),
  }));
  const changes = rows(report.changes).map(row => ({
    tick: hashNumber(row.tick),
    before: optionalNumber(row.before),
    after: optionalNumber(row.after),
    beforeStatus: String(row.beforeStatus),
    afterStatus: String(row.afterStatus),
    approvals: readNumbers(row.approvals),
    refs: readPageRefs(row.refs),
  }));
  const derived = status === "superseded" ? reportRow(report.derived) : null;
  if (derived && typeof derived.checksum !== "string") {
    throw new TypeError("derived receipt expected");
  }
  return checksumFor(original as unknown as AnyReceipt, corrections as LateCorrection[], changes as MaterialChange[],
    readPageRefs(report.evidence), {
      status,
      derived: derived ? String(derived.checksum) : null,
      reason: status === "withdrawn" ? String(report.reason) as WithdrawalReason : null,
      cause: status === "withdrawn" ? readPageRefs(report.cause) : [],
    });
}

export type ReconciliationVerification =
  | { verified: true; status: ReconcileStatus }
  | {
      verified: false;
      reason: "report-format" | "link-broken" | "originals-changed" | "report-changed";
    };

function reportRow(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("reconciliation report expected");
  }
  return value as Record<string, unknown>;
}

/**
 * Replays a reconciliation against the archive and checks it side by side with
 * the original issuance: the report must supersede that exact checksum, the
 * archived originals must be the bound ones, and the recomputed report must be
 * byte-identical. This covers retained, superseded and withdrawn outcomes.
 */
export function verifyReconciliation(archive: Archive, originalCandidate: unknown,
  reportCandidate: unknown): ReconciliationVerification {
  let original: AnyReceipt;
  let recomputed: string;
  try {
    original = parseReceipt(originalCandidate);
    const report = reportRow(reportCandidate);
    if (report.status !== "retained" && report.status !== "superseded" && report.status !== "withdrawn") {
      return { verified: false, reason: "report-format" };
    }
    if (typeof report.checksum !== "string" || !HEX.test(report.checksum)) {
      return { verified: false, reason: "report-format" };
    }
    if (report.status === "superseded") {
      const derived = reportRow(report.derived);
      if (derived.schema !== 2 || derived.supersedes !== original.checksum) {
        return { verified: false, reason: "link-broken" };
      }
      parseReceipt(derived);
    } else if (report.status === "withdrawn" && typeof report.reason !== "string") {
      return { verified: false, reason: "report-format" };
    }
    // Recompute the report digest from the report's own content so a tampered
    // field cannot ride on an untouched checksum.
    recomputed = reportChecksum(report);
    if (recomputed !== report.checksum) {
      return { verified: false, reason: "report-changed" };
    }
  } catch (error) {
    if (!(error instanceof TypeError) && !(error instanceof RangeError)) {
      throw error;
    }
    return { verified: false, reason: "report-format" };
  }
  if (!originsIntact(archive, original)) {
    return { verified: false, reason: "originals-changed" };
  }
  const replay = reconcileReceipt(archive, original);
  if (replay.checksum !== recomputed) {
    return { verified: false, reason: "report-changed" };
  }
  return { verified: true, status: replay.status };
}

export const reconcile = reconcileReceipt;
export const reconcileArchive = reconcileReceipt;
export const verifyReconcile = verifyReconciliation;
