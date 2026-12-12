import { createHash } from "node:crypto";
import { assertWindow, type Window } from "../observations/authority.js";
import { summariseSeries, type AvailableCoverage, type CoverageInterval, type CoverageReport } from "../observations/coverage.js";
import { readSeries, type Series } from "../observations/effective.js";
import { type Archive } from "../observations/intake.js";
import type { PageRef } from "../wire/volume.js";

export interface VolumeProof {
  volume: number;
  digest: string;
}

export interface DecisionBody {
  window: Window;
  revision: number;
  interval: number;
  total: number;
  band: number;
  bandReached: boolean;
  summary: CoverageInterval;
  volumes: VolumeProof[];
  evidence: PageRef[];
}

export interface ReceiptBody extends DecisionBody {
  schema: 1;
}

export interface Receipt extends ReceiptBody {
  checksum: string;
}

export interface DerivedReceiptBody extends DecisionBody {
  schema: 2;
  supersedes: string;
}

export interface DerivedReceipt extends DerivedReceiptBody {
  checksum: string;
}

export type AnyReceipt = Receipt | DerivedReceipt;

export type ReleaseResult = { published: true; receipt: Receipt } | { published: false; coverage: CoverageReport };
export type DerivationResult =
  | { published: true; receipt: DerivedReceipt }
  | { published: false; coverage: CoverageReport };

const hex = /^[0-9a-f]{64}$/;

const ORIGINAL_FIELDS = ["schema", "window", "revision", "interval", "total", "band", "bandReached",
  "summary", "volumes", "evidence", "checksum"];
const DERIVED_FIELDS = [...ORIGINAL_FIELDS, "supersedes"];

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(stableJson).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + stableJson(record[key])).join(",") + "}";
  }
  const serialised = JSON.stringify(value);
  if (serialised === undefined) {
    throw new TypeError("receipt contains a non-JSON field");
  }
  return serialised;
}

export function stableDigest(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function digest(body: ReceiptBody | DerivedReceiptBody): string {
  return stableDigest(body);
}

function pageKey(reference: PageRef): string {
  return reference.volume + ":" + reference.sequence;
}

function evidenceFor(series: Extract<Series, { status: "available" }>): PageRef[] {
  const refs = new Map<string, PageRef>();
  for (const ref of series.planSources) {
    refs.set(pageKey(ref), ref);
  }
  for (const cell of series.cells) {
    for (const ref of [...cell.sources, ...cell.amendments]) {
      refs.set(pageKey(ref), ref);
    }
  }
  return Array.from(refs.values()).sort((a, b) => a.volume - b.volume || a.sequence - b.sequence);
}

function volumeProofs(archive: Archive): VolumeProof[] {
  return Array.from(archive.originals.values())
    .map(({ volume, digest: sourceDigest }) => ({ volume, digest: sourceDigest }))
    .sort((a, b) => a.volume - b.volume);
}

function decisionFields(series: Extract<Series, { status: "available" }>,
  coverage: AvailableCoverage): Omit<DecisionBody, "volumes" | "evidence"> {
  return {
    window: series.window,
    revision: series.revision,
    interval: series.interval,
    total: coverage.total!,
    band: series.band,
    bandReached: coverage.bandReached!,
    summary: coverage.intervals[0],
  };
}

type Decision = { status: "available"; body: Omit<DecisionBody, "volumes" | "evidence">; series: Extract<Series, { status: "available" }> }
  | { status: "unavailable"; coverage: CoverageReport };

function decisionBody(archive: Archive, window: Window): Decision {
  const series = readSeries(archive, window);
  const coverage = summariseSeries(series);
  if (coverage.status !== "complete" || series.status !== "available") {
    return { status: "unavailable", coverage };
  }
  return { status: "available", body: decisionFields(series, coverage), series };
}

export function releaseWindow(archive: Archive, window: Window): ReleaseResult {
  const decision = decisionBody(archive, window);
  if (decision.status !== "available") {
    return { published: false, coverage: decision.coverage };
  }
  const body: ReceiptBody = {
    schema: 1,
    ...decision.body,
    volumes: volumeProofs(archive),
    evidence: evidenceFor(decision.series),
  };
  return { published: true, receipt: { ...body, checksum: digest(body) } };
}

export function deriveWindow(archive: Archive, window: Window, supersedes: string): DerivationResult {
  if (typeof supersedes !== "string" || !hex.test(supersedes)) {
    throw new TypeError("invalid predecessor checksum");
  }
  const decision = decisionBody(archive, window);
  if (decision.status !== "available") {
    return { published: false, coverage: decision.coverage };
  }
  const body: DerivedReceiptBody = {
    schema: 2,
    supersedes,
    ...decision.body,
    volumes: volumeProofs(archive),
    evidence: evidenceFor(decision.series),
  };
  return { published: true, receipt: { ...body, checksum: digest(body) } };
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("receipt object expected");
  }
  return value as Record<string, unknown>;
}

function exactFields(value: Record<string, unknown>, names: string[]): void {
  const expected = new Set(names);
  if (Object.keys(value).length !== names.length || Object.keys(value).some(key => !expected.has(key))) {
    throw new TypeError("receipt has unexpected fields");
  }
}

function positive(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new RangeError("invalid receipt " + label);
  }
  return value;
}

function unsigned(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number {
  return value === 0 ? 0 : positive(value, label, max);
}

function digestField(value: unknown): string {
  if (typeof value !== "string" || !hex.test(value)) {
    throw new TypeError("invalid receipt hash");
  }
  return value;
}

function readWindow(value: unknown): Window {
  const row = object(value);
  exactFields(row, ["station", "start", "end"]);
  const window = {
    station: positive(row.station, "station", 0xffff),
    start: unsigned(row.start, "start"),
    end: positive(row.end, "end"),
  };
  assertWindow(window);
  return window;
}

function readSummary(value: unknown): CoverageInterval {
  const row = object(value);
  exactFields(row, ["start", "end", "count", "amount", "peak", "firstPeakAt", "devices"]);
  if (!Array.isArray(row.devices) || row.devices.length > 1440) {
    throw new TypeError("invalid receipt devices");
  }
  return {
    start: unsigned(row.start, "start"),
    end: positive(row.end, "end"),
    count: positive(row.count, "count", 1440),
    amount: unsigned(row.amount, "amount"),
    peak: unsigned(row.peak, "peak", 50_000),
    firstPeakAt: unsigned(row.firstPeakAt, "peak tick"),
    devices: row.devices.map(id => positive(id, "device", 0xffff)),
  };
}

function readVolumes(values: unknown): VolumeProof[] {
  if (!Array.isArray(values) || values.length > 32 || values.length === 0) {
    throw new TypeError("invalid receipt volume list");
  }
  let previous = 0;
  return values.map(value => {
    const row = object(value);
    exactFields(row, ["volume", "digest"]);
    const volume = positive(row.volume, "volume", 0xffffffff);
    if (volume <= previous) {
      throw new RangeError("receipt volumes must be unique and ordered");
    }
    previous = volume;
    return { volume, digest: digestField(row.digest) };
  });
}

function readEvidence(values: unknown, originals: Set<number>): PageRef[] {
  if (!Array.isArray(values) || values.length === 0 || values.length > 131_072) {
    throw new TypeError("invalid receipt evidence list");
  }
  let previousVolume = 0;
  let previousSequence = 0;
  return values.map(value => {
    const entry = object(value);
    exactFields(entry, ["volume", "sequence", "hash"]);
    const volume = positive(entry.volume, "page volume", 0xffffffff);
    const sequence = positive(entry.sequence, "page sequence", 0xffff);
    if (!originals.has(volume) || volume < previousVolume
        || (volume === previousVolume && sequence <= previousSequence)) {
      throw new RangeError("receipt page order or ownership does not match volume list");
    }
    previousVolume = volume;
    previousSequence = sequence;
    return { volume, sequence, hash: digestField(entry.hash) };
  });
}

function readBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError("unsupported receipt");
  }
  return value;
}

function readDecision(row: Record<string, unknown>): DecisionBody {
  const volumes = readVolumes(row.volumes);
  return {
    window: readWindow(row.window),
    revision: positive(row.revision, "revision", 0xffff),
    interval: positive(row.interval, "interval", 60),
    total: unsigned(row.total, "total"),
    band: positive(row.band, "band", 50_000),
    bandReached: readBoolean(row.bandReached),
    summary: readSummary(row.summary),
    volumes,
    evidence: readEvidence(row.evidence, new Set(volumes.map(volume => volume.volume))),
  };
}

export function parseReceipt(candidate: unknown): AnyReceipt {
  const row = object(candidate);
  if (row.schema === 1) {
    exactFields(row, ORIGINAL_FIELDS);
    const receipt: Receipt = {
      schema: 1,
      ...readDecision(row),
      checksum: digestField(row.checksum),
    };
    const { checksum, ...body } = receipt;
    if (digest(body) !== checksum) {
      throw new TypeError("receipt checksum does not match");
    }
    return receipt;
  }
  if (row.schema === 2) {
    exactFields(row, DERIVED_FIELDS);
    const receipt: DerivedReceipt = {
      schema: 2,
      supersedes: digestField(row.supersedes),
      ...readDecision(row),
      checksum: digestField(row.checksum),
    };
    const { checksum, ...body } = receipt;
    if (digest(body) !== checksum) {
      throw new TypeError("receipt checksum does not match");
    }
    return receipt;
  }
  throw new TypeError("unsupported receipt");
}

export type ReceiptVerification =
  | { verified: true }
  | { verified: false; reason: "receipt-format" | "originals-changed" | "cannot-replay" | "decision-changed" };

function sameOriginals(archive: Archive, receipt: AnyReceipt): boolean {
  return archive.originals.size === receipt.volumes.length && receipt.volumes.every(volume =>
    archive.originals.get(volume.volume)?.digest === volume.digest);
}

export function verifyReceipt(archive: Archive, candidate: unknown): ReceiptVerification {
  let receipt: AnyReceipt;
  try {
    receipt = parseReceipt(candidate);
  } catch (error) {
    if (!(error instanceof TypeError) && !(error instanceof RangeError)) {
      throw error;
    }
    return { verified: false, reason: "receipt-format" };
  }
  if (!sameOriginals(archive, receipt)) {
    return { verified: false, reason: "originals-changed" };
  }
  const replay = receipt.schema === 1
    ? releaseWindow(archive, receipt.window)
    : deriveWindow(archive, receipt.window, receipt.supersedes);
  if (!replay.published) {
    return { verified: false, reason: "cannot-replay" };
  }
  if (replay.receipt.checksum !== receipt.checksum) {
    return { verified: false, reason: "decision-changed" };
  }
  return { verified: true };
}

export type DerivedVerification =
  | { verified: true }
  | {
      verified: false;
      reason: "receipt-format" | "link-broken" | "originals-changed" | "cannot-replay" | "decision-changed";
    };

/**
 * Re-verifies a derived receipt side by side with the issuance it claims to
 * supersede: the link must name the original checksum, the archive must still
 * contain exactly the bound originals, and replaying the window must reproduce
 * the derived checksum.
 */
export function verifyDerived(archive: Archive, originalCandidate: unknown, derivedCandidate: unknown): DerivedVerification {
  let original: AnyReceipt;
  let derived: AnyReceipt;
  try {
    original = parseReceipt(originalCandidate);
    derived = parseReceipt(derivedCandidate);
  } catch (error) {
    if (!(error instanceof TypeError) && !(error instanceof RangeError)) {
      throw error;
    }
    return { verified: false, reason: "receipt-format" };
  }
  if (derived.schema !== 2) {
    return { verified: false, reason: "receipt-format" };
  }
  if (derived.supersedes !== original.checksum) {
    return { verified: false, reason: "link-broken" };
  }
  if (!sameOriginals(archive, derived)) {
    return { verified: false, reason: "originals-changed" };
  }
  const replay = deriveWindow(archive, derived.window, derived.supersedes);
  if (!replay.published) {
    return { verified: false, reason: "cannot-replay" };
  }
  if (replay.receipt.checksum !== derived.checksum) {
    return { verified: false, reason: "decision-changed" };
  }
  return { verified: true };
}
