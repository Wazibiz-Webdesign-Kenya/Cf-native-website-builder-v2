// Reviewed edits (docs/architecture/reviewed-edit-and-approve-plan.md, stage
// 2): a person fixes a generated site by hand, without an AI call. Saving
// makes a NEW Build whose parent is the source Build; "Check and preview"
// assembles it through the same assembly, preflight and preview path as the
// pipeline and judges it with fixed checks only. A passing edit is NOT
// Release Ready and cannot be approved: human approval is stage 3.

import type { Env } from "../env.d";
import { nowIso } from "../lib/crypto";
import {
  AssemblyPreflightError,
  buildAssembledCandidate,
  deployPreview,
  freezeAssembledCandidate,
  type PreviewDeployer,
} from "./assembly";
import { appendBuildWorkflowEvent } from "./lifecycle";
import { createRevisionBuild, getEffectiveBusinessFacts } from "./revision";
import { getAcceptedImageMap } from "./image-pipeline";
import { getBuildStageArtifact, storeBuildStageArtifactIdempotent } from "./stage-artifacts";
import { buildStandardEvidenceBundle, type QaCaptureFn, type QaEvidenceBundle } from "./qa-evidence";
import { createProductionQaCapture } from "./qa-capture";
import { findForbiddenAdditions } from "./edit-guard";
import { materializeBlueprintImageSlots, type DesignBlueprintV2, type SiteBundle } from "../simple-design/contracts";
import { runDeterministicBundleQa } from "../simple-design/bundle-qa";
import { placedPhotosBySlot, readCatalog } from "../simple-design/photo-catalog";

export const EDITABLE_FILES = ["index.html", "about.html", "services.html", "contact.html", "site.css"] as const;
export type EditableFile = (typeof EDITABLE_FILES)[number];
export type EditableContents = Record<EditableFile, string>;

const MAX_FILE_CHARS = 300_000;
/** A check older than this is treated as dead and may be started again. */
const STALE_RUNNING_MS = 10 * 60_000;
const EDITABLE_SOURCE_STATES = ["RELEASE_READY", "HUMAN_REVIEW_REQUIRED", "APPROVED", "PUBLISHED", "DEGRADED", "FAILED"];

export class ReviewedEditError extends Error {
  constructor(
    readonly code:
      | "SOURCE_NOT_FOUND"
      | "SOURCE_NOT_EDITABLE"
      | "EDIT_INVALID"
      | "NOTHING_CHANGED"
      | "EDIT_NOT_FOUND"
      | "CHECK_ALREADY_RUNNING",
    message: string
  ) {
    super(message);
    this.name = "ReviewedEditError";
  }
}

export interface CheckFinding {
  id: string;
  detail: string;
}

export interface ReviewedEditReport {
  blockers: CheckFinding[];
  warnings: CheckFinding[];
}

export type ReviewedEditStatus = "PENDING" | "RUNNING" | "PASSED" | "BLOCKED" | "ERROR";

export interface ReviewedEdit {
  buildId: string;
  buildVersionId: string;
  siteId: string;
  sourceBuildId: string;
  sourceBuildVersionId: string;
  editorEmail: string;
  changedFiles: EditableFile[];
  /** slot -> the source slot whose photo it now shows. */
  photoChanges: Record<string, string>;
  omitOpeningHours: boolean;
  createdAt: string;
  checkStatus: ReviewedEditStatus;
  report: ReviewedEditReport | null;
  previewUrl: string | null;
  artifactManifestHash: string | null;
  checkUpdatedAt: string | null;
}

interface ReviewedEditRow {
  build_id: string;
  build_version_id: string;
  site_id: string;
  source_build_id: string;
  source_build_version_id: string;
  editor_email: string;
  changed_files_json: string;
  photo_changes_json: string;
  omit_opening_hours: number;
  created_at: string;
  check_status: ReviewedEditStatus;
  report_json: string | null;
  preview_url: string | null;
  artifact_manifest_hash: string | null;
  check_updated_at: string | null;
}

function fromRow(row: ReviewedEditRow): ReviewedEdit {
  return {
    buildId: row.build_id,
    buildVersionId: row.build_version_id,
    siteId: row.site_id,
    sourceBuildId: row.source_build_id,
    sourceBuildVersionId: row.source_build_version_id,
    editorEmail: row.editor_email,
    changedFiles: JSON.parse(row.changed_files_json) as EditableFile[],
    photoChanges: JSON.parse(row.photo_changes_json) as Record<string, string>,
    omitOpeningHours: row.omit_opening_hours === 1,
    createdAt: row.created_at,
    checkStatus: row.check_status,
    report: row.report_json ? (JSON.parse(row.report_json) as ReviewedEditReport) : null,
    previewUrl: row.preview_url,
    artifactManifestHash: row.artifact_manifest_hash,
    checkUpdatedAt: row.check_updated_at,
  };
}

export async function getReviewedEdit(env: Env, buildId: string): Promise<ReviewedEdit | null> {
  const row = await env.DB.prepare("SELECT * FROM reviewed_edits WHERE build_id = ?").bind(buildId).first<ReviewedEditRow>();
  return row ? fromRow(row) : null;
}

export async function getActivePreviewUrl(env: Env, buildVersionId: string): Promise<string | null> {
  const row = await env.DB.prepare(
    "SELECT preview_url FROM build_deployments WHERE build_version_id = ? AND role = 'preview' AND status = 'active'"
  )
    .bind(buildVersionId)
    .first<{ preview_url: string }>();
  return row?.preview_url ?? null;
}

export function contentsOf(bundle: SiteBundle): EditableContents {
  return {
    "index.html": bundle.pages.home,
    "about.html": bundle.pages.about,
    "services.html": bundle.pages.services,
    "contact.html": bundle.pages.contact,
    "site.css": bundle.sharedCss,
  };
}

export interface PhotoSlot {
  slotId: string;
  page: string;
  /** What the photo in this slot shows, when the catalog described it. */
  shows: string | null;
}

export interface EditableSource {
  siteId: string;
  businessName: string;
  buildId: string;
  buildVersionId: string;
  versionNumber: number;
  siteGenerationId: string;
  submissionId: string;
  bundle: SiteBundle;
  blueprint: DesignBlueprintV2;
  files: EditableContents;
  photoSlots: PhotoSlot[];
  previewUrl: string | null;
  /** Carried over when the source is itself a reviewed edit. */
  omitOpeningHours: boolean;
}

export async function getEditableSource(env: Env, buildVersionId: string): Promise<EditableSource> {
  const row = await env.DB.prepare(
    `SELECT v.version_number, b.id AS build_id, b.state, g.id AS generation_id, g.site_id,
            g.onboarding_submission_id, biz.name AS business_name
     FROM build_versions v
     JOIN builds b ON b.id = v.build_id
     JOIN site_generations g ON g.id = b.site_generation_id
     JOIN site_identities s ON s.id = g.site_id
     JOIN businesses biz ON biz.id = s.business_id
     WHERE v.id = ?`
  )
    .bind(buildVersionId)
    .first<{
      version_number: number;
      build_id: string;
      state: string;
      generation_id: string;
      site_id: string;
      onboarding_submission_id: string;
      business_name: string;
    }>();
  if (!row) throw new ReviewedEditError("SOURCE_NOT_FOUND", `Build Version ${buildVersionId} does not exist`);
  const previous = await getReviewedEdit(env, row.build_id);
  // An unchecked or blocked edit may be edited again whatever its Build state.
  if (!previous && !EDITABLE_SOURCE_STATES.includes(row.state)) {
    throw new ReviewedEditError("SOURCE_NOT_EDITABLE", `This build is still running (${row.state}); edit it once it has finished`);
  }
  if (previous?.checkStatus === "RUNNING") {
    throw new ReviewedEditError("SOURCE_NOT_EDITABLE", "This edit is being checked; edit it once the check has finished");
  }
  const bundle = await getBuildStageArtifact<SiteBundle>(env, buildVersionId, "site_bundle");
  const blueprint = await getBuildStageArtifact<DesignBlueprintV2>(env, buildVersionId, "design_blueprint");
  if (!bundle || !blueprint || blueprint.value.version !== "2") {
    throw new ReviewedEditError("SOURCE_NOT_EDITABLE", "This version has no complete stored site to edit");
  }
  const accepted = await getAcceptedImageMap(env, buildVersionId);
  const catalog = await readCatalog(env, row.onboarding_submission_id);
  const described = catalog ? await placedPhotosBySlot(env, buildVersionId, catalog) : new Map();
  const photoSlots = materializeBlueprintImageSlots(blueprint.value)
    .filter((slot) => accepted.has(slot.id))
    .map((slot) => ({ slotId: slot.id, page: slot.page, shows: described.get(slot.id)?.shows ?? null }));
  return {
    siteId: row.site_id,
    businessName: row.business_name,
    buildId: row.build_id,
    buildVersionId,
    versionNumber: row.version_number,
    siteGenerationId: row.generation_id,
    submissionId: row.onboarding_submission_id,
    bundle: bundle.value,
    blueprint: blueprint.value,
    files: contentsOf(bundle.value),
    photoSlots,
    previewUrl: await getActivePreviewUrl(env, buildVersionId),
    omitOpeningHours: previous?.omitOpeningHours ?? false,
  };
}

const normalizeNewlines = (value: string) => value.replace(/\r\n?/g, "\n");

const MAX_ERRORS_PER_FILE = 5;

export interface CreateReviewedEditInput {
  siteId: string;
  sourceBuildVersionId: string;
  editorEmail: string;
  files?: Partial<Record<string, unknown>>;
  /** slot -> source slot whose photo it should show. */
  photoSlots?: Partial<Record<string, unknown>>;
  omitOpeningHours?: boolean;
}

export async function createReviewedEdit(env: Env, input: CreateReviewedEditInput): Promise<ReviewedEdit> {
  const source = await getEditableSource(env, input.sourceBuildVersionId);
  if (source.siteId !== input.siteId) {
    throw new ReviewedEditError("SOURCE_NOT_FOUND", "That version belongs to a different Site");
  }

  // Validate everything before writing anything.
  const files: EditableContents = { ...source.files };
  const changedFiles: EditableFile[] = [];
  const problems: string[] = [];
  for (const [name, value] of Object.entries(input.files ?? {})) {
    if (!(EDITABLE_FILES as readonly string[]).includes(name)) {
      problems.push(`'${name}' is not an editable file`);
      continue;
    }
    const file = name as EditableFile;
    if (typeof value !== "string" || value.trim() === "") {
      problems.push(`${file}: must not be empty`);
      continue;
    }
    // Browsers submit textareas with \n line endings: that alone is no change.
    if (normalizeNewlines(value) === normalizeNewlines(source.files[file])) continue;
    if (value.length > MAX_FILE_CHARS) problems.push(`${file}: larger than ${MAX_FILE_CHARS} characters`);
    problems.push(...(await findForbiddenAdditions(file, source.files[file], value)).slice(0, MAX_ERRORS_PER_FILE));
    files[file] = normalizeNewlines(value);
    changedFiles.push(file);
  }

  const sourceImages = await getAcceptedImageMap(env, source.buildVersionId);
  const photoChanges: Record<string, string> = {};
  for (const [slotId, from] of Object.entries(input.photoSlots ?? {})) {
    if (typeof from !== "string" || !sourceImages.has(slotId) || !sourceImages.has(from)) {
      problems.push(`photo change '${slotId}': both slots must already hold a photo`);
      continue;
    }
    if (from !== slotId) photoChanges[slotId] = from;
  }
  if (problems.length > 0) throw new ReviewedEditError("EDIT_INVALID", problems.join("; "));

  const omitOpeningHours = input.omitOpeningHours ?? source.omitOpeningHours;
  if (changedFiles.length === 0 && Object.keys(photoChanges).length === 0 && omitOpeningHours === source.omitOpeningHours) {
    throw new ReviewedEditError("NOTHING_CHANGED", "Nothing was changed, so no edited copy was made");
  }

  const created = await createRevisionBuild(env, {
    parentBuildId: source.buildId,
    payload: { requestNote: `Reviewed edit by hand of Build Version v${source.versionNumber}. No AI generation.` },
  });

  const createdAt = nowIso();
  await env.DB.prepare(
    `INSERT INTO reviewed_edits (
       build_id, build_version_id, site_id, source_build_id, source_build_version_id, editor_email,
       changed_files_json, photo_changes_json, omit_opening_hours, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      created.buildId,
      created.buildVersionId,
      source.siteId,
      source.buildId,
      source.buildVersionId,
      input.editorEmail,
      JSON.stringify(changedFiles),
      JSON.stringify(photoChanges),
      omitOpeningHours ? 1 : 0,
      createdAt
    )
    .run();

  // A photo change moves a whole accepted image (and the attempt that
  // describes it) into the slot, so the page markup, the hero contract and the
  // alt text all stay correct without hand edits.
  await env.DB.batch(
    [...sourceImages.keys()].map((slotId) =>
      env.DB.prepare(
        `INSERT INTO accepted_images (build_version_id, slot_id, attempt_id, r2_key, accepted_at)
         SELECT ?, ?, attempt_id, r2_key, ? FROM accepted_images WHERE build_version_id = ? AND slot_id = ?`
      ).bind(created.buildVersionId, slotId, createdAt, source.buildVersionId, photoChanges[slotId] ?? slotId)
    )
  );

  const bundle: SiteBundle = {
    ...source.bundle,
    pages: {
      home: files["index.html"],
      about: files["about.html"],
      services: files["services.html"],
      contact: files["contact.html"],
    },
    sharedCss: files["site.css"],
  };
  const ids = { buildId: created.buildId, buildVersionId: created.buildVersionId, siteGenerationId: source.siteGenerationId };
  await storeBuildStageArtifactIdempotent(env, { ...ids, kind: "site_bundle", schemaVersion: "site-bundle/1", value: bundle });
  await storeBuildStageArtifactIdempotent(env, {
    ...ids,
    kind: "design_blueprint",
    schemaVersion: "design-blueprint/2",
    value: source.blueprint,
  });

  const summary = [
    changedFiles.length ? `files: ${changedFiles.join(", ")}` : null,
    Object.keys(photoChanges).length
      ? `photos: ${Object.entries(photoChanges).map(([slot, from]) => `${slot} now shows ${from}`).join(", ")}`
      : null,
    omitOpeningHours ? "opening hours left out of structured data" : null,
  ].filter(Boolean);
  await appendBuildWorkflowEvent(env, {
    buildId: created.buildId,
    buildVersionId: created.buildVersionId,
    fromState: "INTAKE_READY",
    toState: "HUMAN_REVIEW_REQUIRED",
    stage: "reviewed_edit",
    detail: `Edited by ${input.editorEmail}; not yet checked. ${summary.join("; ")}`.slice(0, 400),
  });

  return (await getReviewedEdit(env, created.buildId))!;
}

/** The fixed checks. Every finding in `blockers` stops approval; nothing here
 *  asks a model for an opinion. */
export function evaluateReviewedEdit(input: {
  bundle: SiteBundle;
  deterministic: ReturnType<typeof runDeterministicBundleQa>;
  evidence: QaEvidenceBundle;
}): ReviewedEditReport {
  const blockers: CheckFinding[] = [];
  const warnings: CheckFinding[] = [];
  for (const finding of input.deterministic.truthFindings) blockers.push({ id: finding.id, detail: finding.detail });
  for (const finding of input.deterministic.technicalFindings) {
    (finding.severity === "blocker" ? blockers : warnings).push({ id: finding.id, detail: finding.detail });
  }
  for (const [gate, passed] of Object.entries(input.deterministic.gates)) {
    if (!passed) blockers.push({ id: "MANDATORY_GATE_FAILED", detail: gate });
  }
  for (const capture of input.evidence.captures) {
    const where = `${capture.page} at ${capture.viewportWidth}px`;
    // A measurement that is missing is never a pass.
    if (!capture.hiddenContent || !capture.textContrast) {
      blockers.push({ id: "CHECK_NOT_RUN", detail: `${where}: the rendered page was not measured` });
      continue;
    }
    if (capture.hiddenContent.violations > 0) {
      blockers.push({
        id: "HIDDEN_CONTENT",
        detail: `${where}: ${capture.hiddenContent.violations} block(s) not shown: ${capture.hiddenContent.offenders.join("; ")}`,
      });
    }
    // Phone-width contrast already blocks through the deterministic checks.
    if (capture.viewportWidth > 500 && capture.textContrast.violations > 0) {
      blockers.push({
        id: "TEXT_UNREADABLE_ON_DESKTOP",
        detail: `${where}: ${capture.textContrast.offenders.join("; ")}`,
      });
    }
  }
  return { blockers, warnings };
}

export interface RunReviewedEditDeps {
  previewDeployer?: PreviewDeployer;
  qaCapture?: (previewUrl: string) => QaCaptureFn;
}

/** "Check and preview". Safe to run again after an ERROR: assembly, the
 *  preview deployment and the evidence are each reused if already made. */
export async function runReviewedEditCheck(env: Env, buildId: string, deps: RunReviewedEditDeps = {}): Promise<ReviewedEdit> {
  const edit = await getReviewedEdit(env, buildId);
  if (!edit) throw new ReviewedEditError("EDIT_NOT_FOUND", `Build ${buildId} is not a reviewed edit`);
  if (edit.checkStatus === "PASSED" || edit.checkStatus === "BLOCKED") return edit;

  const startedAt = nowIso();
  const claimed = await env.DB.prepare(
    `UPDATE reviewed_edits SET check_status = 'RUNNING', check_updated_at = ?2
     WHERE build_id = ?1 AND (check_status IN ('PENDING', 'ERROR') OR (check_status = 'RUNNING' AND check_updated_at < ?3))`
  )
    .bind(buildId, startedAt, new Date(Date.now() - STALE_RUNNING_MS).toISOString())
    .run();
  if ((claimed.meta.changes ?? 0) === 0) {
    throw new ReviewedEditError("CHECK_ALREADY_RUNNING", "A check of this edit is already running");
  }

  const finish = async (
    status: "PASSED" | "BLOCKED" | "ERROR",
    report: ReviewedEditReport,
    preview: { previewUrl: string; manifestHash: string } | null
  ) => {
    await env.DB.prepare(
      `UPDATE reviewed_edits SET check_status = ?2, report_json = ?3, preview_url = ?4, artifact_manifest_hash = ?5, check_updated_at = ?6
       WHERE build_id = ?1`
    )
      .bind(buildId, status, JSON.stringify(report), preview?.previewUrl ?? null, preview?.manifestHash ?? null, nowIso())
      .run();
    // Always back to a person: a passing edit is not Release Ready.
    await appendBuildWorkflowEvent(env, {
      buildId,
      buildVersionId: edit.buildVersionId,
      toState: "HUMAN_REVIEW_REQUIRED",
      stage: "reviewed_edit",
      detail: (status === "PASSED"
        ? "Reviewed edit passed the fixed checks; awaiting human review (not scored by AI, not approved)"
        : status === "BLOCKED"
          ? `Reviewed edit blocked by ${report.blockers.length} fixed check finding(s): ${report.blockers.map((b) => b.id).join(", ")}`
          : `Reviewed edit check did not finish: ${report.blockers[0]?.detail ?? "unknown error"}`
      ).slice(0, 400),
    });
  };

  try {
    const source = await env.DB.prepare(
      `SELECT g.id AS generation_id, g.onboarding_submission_id FROM builds b
       JOIN site_generations g ON g.id = b.site_generation_id WHERE b.id = ?`
    )
      .bind(buildId)
      .first<{ generation_id: string; onboarding_submission_id: string }>();
    const bundle = (await getBuildStageArtifact<SiteBundle>(env, edit.buildVersionId, "site_bundle"))?.value;
    const blueprint = (await getBuildStageArtifact<DesignBlueprintV2>(env, edit.buildVersionId, "design_blueprint"))?.value;
    if (!source || !bundle || !blueprint) throw new Error("the edited copy is incomplete; make a new edit");

    const { facts } = await getEffectiveBusinessFacts(env, buildId);
    const imagePlan = materializeBlueprintImageSlots(blueprint);
    const accepted = await getAcceptedImageMap(env, edit.buildVersionId);
    const catalog = await readCatalog(env, source.onboarding_submission_id);
    const placed = catalog ? await placedPhotosBySlot(env, edit.buildVersionId, catalog) : new Map<string, { alt: string }>();
    const formServiceEndpoint = `${env.PUBLIC_APP_URL}/api/v2/forms/submit`;
    const siteFormId = `site:${edit.siteId}`;
    const ids = {
      siteGenerationId: source.generation_id,
      buildId,
      buildVersionId: edit.buildVersionId,
      buildVersionNumber: 1,
    };
    const assemblyInput = {
      ...ids,
      pages: bundle.pages,
      sharedCss: bundle.sharedCss,
      sharedJs: bundle.sharedJs,
      imagePlanSlots: imagePlan,
      acceptedImages: new Map([...accepted].map(([slotId, entry]) => [slotId, entry.r2Key] as const)),
      formServiceEndpoint,
      expectedSiteFormId: siteFormId,
      facts,
      omitOpeningHours: edit.omitOpeningHours,
      photoAltBySlot: new Map([...placed].map(([slotId, photo]) => [slotId, photo.alt] as const)),
    };

    let candidate;
    try {
      candidate = await buildAssembledCandidate(env, assemblyInput);
    } catch (error) {
      if (!(error instanceof AssemblyPreflightError)) throw error;
      await finish(
        "BLOCKED",
        { blockers: error.blockers.map((b) => ({ id: b.id, detail: b.detail ?? b.id })), warnings: [] },
        null
      );
      return (await getReviewedEdit(env, buildId))!;
    }
    await freezeAssembledCandidate(env, { ...assemblyInput, candidate });
    const preview = await deployPreview(env, {
      ...ids,
      candidate,
      ...(deps.previewDeployer ? { deployer: deps.previewDeployer } : {}),
    });
    const evidence = await buildStandardEvidenceBundle(env, {
      ...ids,
      capture: deps.qaCapture
        ? deps.qaCapture(preview.previewUrl)
        : createProductionQaCapture(env, preview.previewUrl, {
            expectedBuildVersionId: edit.buildVersionId,
            reviewChecks: true,
          }),
    });
    const captures = evidence.bundle.captures;
    const deterministic = runDeterministicBundleQa({
      bundle,
      blueprint,
      facts,
      formServiceEndpoint,
      siteFormId,
      slotIds: new Set(imagePlan.map((slot) => slot.id)),
      resolvedSlotIds: new Set(accepted.keys()),
      renderEvidence: {
        capturesRendered: captures.length,
        mobileCaptured: captures.some((c) => c.viewportWidth === 390),
        failedRequestCount: captures.reduce((sum, c) => sum + c.failedRequestCount, 0),
        tapTargetViolations: captures.reduce((sum, c) => sum + (c.tapTargets?.violations ?? 0), 0),
        tapTargetOffenders: [...new Set(captures.flatMap((c) => c.tapTargets?.offenders ?? []))].slice(0, 10),
        // This gate words its findings as phone findings: give it phone widths.
        unreadableTextOffenders: captures
          .filter((c) => c.viewportWidth <= 500)
          .flatMap((c) => (c.textContrast?.offenders ?? []).map((offender) => `${c.page}: ${offender}`)),
      },
    });
    const report = evaluateReviewedEdit({ bundle, deterministic, evidence: evidence.bundle });
    await finish(report.blockers.length === 0 ? "PASSED" : "BLOCKED", report, {
      previewUrl: preview.previewUrl,
      manifestHash: candidate.artifactManifestHash,
    });
  } catch (error) {
    await finish(
      "ERROR",
      { blockers: [{ id: "CHECK_ERROR", detail: (error as Error).message.slice(0, 400) }], warnings: [] },
      null
    );
  }
  return (await getReviewedEdit(env, buildId))!;
}
