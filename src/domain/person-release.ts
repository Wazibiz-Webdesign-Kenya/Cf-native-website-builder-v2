// Approve, Publish and Take offline from the admin dashboard (reviewed-edit
// plan, stages 3 and 4, operator option A: a verified Access sign-in plus
// typing the Site's name). Approval and Publication stay separate acts and use
// the same domain functions as the capability-token routes, which are
// unchanged.

import type { Env } from "../env.d";
import { nowIso } from "../lib/crypto";
import {
  approveBuildVersion,
  publishApprovedBuildVersion,
  type PublicationDeployer,
  type PublicationResult,
} from "./publication";
import { getBuildStageArtifact } from "./stage-artifacts";
import { appendBuildWorkflowEvent } from "./lifecycle";

export const MIN_REASON_CHARS = 10;
const MAX_REASON_CHARS = 1000;

export class PersonReleaseError extends Error {
  constructor(
    readonly code:
      | "VERSION_NOT_FOUND"
      | "CONFIRMATION_MISMATCH"
      | "PREVIEW_CHANGED"
      | "NOT_RELEASABLE"
      | "REASON_REQUIRED"
      | "NOT_APPROVED"
      | "NOT_PUBLISHED",
    message: string
  ) {
    super(message);
    this.name = "PersonReleaseError";
  }
}

interface Target {
  siteId: string;
  businessName: string;
  buildId: string;
  buildVersionId: string;
  versionNumber: number;
}

async function siteName(env: Env, siteId: string): Promise<string> {
  const row = await env.DB.prepare(
    "SELECT b.name FROM site_identities s JOIN businesses b ON b.id = s.business_id WHERE s.id = ?"
  )
    .bind(siteId)
    .first<{ name: string }>();
  if (!row) throw new PersonReleaseError("VERSION_NOT_FOUND", `Site ${siteId} does not exist`);
  return row.name;
}

const normalizeName = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();

function requireTypedName(typed: string, businessName: string): void {
  if (normalizeName(typed) !== normalizeName(businessName)) {
    throw new PersonReleaseError("CONFIRMATION_MISMATCH", `To confirm, type the site name exactly: ${businessName}`);
  }
}

async function loadTarget(env: Env, siteId: string, buildVersionId: string): Promise<Target> {
  const row = await env.DB.prepare(
    `SELECT v.build_id, v.version_number, g.site_id FROM build_versions v
     JOIN builds b ON b.id = v.build_id JOIN site_generations g ON g.id = b.site_generation_id
     WHERE v.id = ?`
  )
    .bind(buildVersionId)
    .first<{ build_id: string; version_number: number; site_id: string }>();
  if (!row || row.site_id !== siteId) {
    throw new PersonReleaseError("VERSION_NOT_FOUND", "That version does not belong to this site");
  }
  return {
    siteId,
    businessName: await siteName(env, siteId),
    buildId: row.build_id,
    buildVersionId,
    versionNumber: row.version_number,
  };
}

/** The page the operator confirmed from showed this exact candidate. */
async function requireSameCandidate(env: Env, buildVersionId: string, shownHash: string): Promise<void> {
  const manifest = await getBuildStageArtifact<{ artifactManifestHash: string }>(env, buildVersionId, "assembled_manifest");
  if (!manifest || manifest.value.artifactManifestHash !== shownHash) {
    throw new PersonReleaseError("PREVIEW_CHANGED", "The version no longer matches what was on screen; reload and review it again");
  }
}

export interface ReleaseStatus {
  approval: { approvedBy: string | null; approvedAt: string } | null;
  /** This exact version is the Site's current Published Version. */
  live: boolean;
  /** Some version of the Site is published. */
  sitePublished: boolean;
  searchListing: "HIDDEN" | "ALLOWED" | null;
}

export async function getReleaseStatus(env: Env, siteId: string, buildVersionId: string): Promise<ReleaseStatus> {
  const [approval, published, listing] = await Promise.all([
    env.DB.prepare("SELECT approved_by, approved_at FROM build_approvals WHERE build_version_id = ?")
      .bind(buildVersionId)
      .first<{ approved_by: string | null; approved_at: string }>(),
    env.DB.prepare("SELECT current_build_version_id FROM site_published_state WHERE site_id = ?")
      .bind(siteId)
      .first<{ current_build_version_id: string }>(),
    env.DB.prepare("SELECT search_listing FROM site_listing WHERE site_id = ?")
      .bind(siteId)
      .first<{ search_listing: "HIDDEN" | "ALLOWED" }>(),
  ]);
  return {
    approval: approval ? { approvedBy: approval.approved_by, approvedAt: approval.approved_at } : null,
    live: published?.current_build_version_id === buildVersionId,
    sitePublished: published != null,
    searchListing: listing?.search_listing ?? null,
  };
}

export async function approveByPerson(
  env: Env,
  input: {
    siteId: string;
    buildVersionId: string;
    artifactManifestHash: string;
    typedName: string;
    reason?: string;
    reviewerEmail: string;
  }
): Promise<void> {
  const target = await loadTarget(env, input.siteId, input.buildVersionId);
  requireTypedName(input.typedName, target.businessName);
  await requireSameCandidate(env, input.buildVersionId, input.artifactManifestHash);

  const reason = (input.reason ?? "").trim().slice(0, MAX_REASON_CHARS);
  const automated = await env.DB.prepare("SELECT 1 AS passed FROM build_release_records WHERE build_version_id = ?")
    .bind(input.buildVersionId)
    .first<{ passed: number }>();
  if (!automated) {
    // A person may release only a hand edit whose FIXED checks all passed, for
    // exactly the candidate that was checked. No reason overrides a blocker.
    const edit = await env.DB.prepare(
      "SELECT check_status, artifact_manifest_hash FROM reviewed_edits WHERE build_version_id = ?"
    )
      .bind(input.buildVersionId)
      .first<{ check_status: string; artifact_manifest_hash: string | null }>();
    if (!edit || edit.check_status !== "PASSED" || edit.artifact_manifest_hash !== input.artifactManifestHash) {
      throw new PersonReleaseError(
        "NOT_RELEASABLE",
        "Only a version that passed the automated release, or an edited copy that passed every fixed check, can be approved"
      );
    }
    if (reason.length < MIN_REASON_CHARS) {
      throw new PersonReleaseError(
        "REASON_REQUIRED",
        `Say why you are approving without an AI score (at least ${MIN_REASON_CHARS} characters)`
      );
    }
    await env.DB.prepare(
      `INSERT INTO human_release_records
         (build_version_id, build_id, site_id, artifact_manifest_hash, reviewer_email, reason, visual_score, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT (build_version_id) DO NOTHING`
    )
      .bind(
        input.buildVersionId,
        target.buildId,
        target.siteId,
        input.artifactManifestHash,
        input.reviewerEmail,
        reason,
        nowIso()
      )
      .run();
  }
  await approveBuildVersion(env, {
    buildId: target.buildId,
    buildVersionId: input.buildVersionId,
    approvedBy: input.reviewerEmail,
    ...(reason ? { approvalNote: reason } : {}),
  });
}

export async function publishByPerson(
  env: Env,
  input: {
    siteId: string;
    buildVersionId: string;
    artifactManifestHash: string;
    typedName: string;
    ownerAgreed: boolean;
    reviewerEmail: string;
    deployer?: PublicationDeployer;
  }
): Promise<PublicationResult> {
  const target = await loadTarget(env, input.siteId, input.buildVersionId);
  requireTypedName(input.typedName, target.businessName);
  await requireSameCandidate(env, input.buildVersionId, input.artifactManifestHash);
  const status = await getReleaseStatus(env, input.siteId, input.buildVersionId);
  if (!status.approval) throw new PersonReleaseError("NOT_APPROVED", "Approve this version before publishing it");

  // Written BEFORE publishing, so a pitch is never listable even for a moment.
  await env.DB.prepare(
    `INSERT INTO site_listing (site_id, search_listing, set_by, updated_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (site_id) DO UPDATE SET search_listing = ?2, set_by = ?3, updated_at = ?4`
  )
    .bind(input.siteId, input.ownerAgreed ? "ALLOWED" : "HIDDEN", input.reviewerEmail, nowIso())
    .run();

  return publishApprovedBuildVersion(env, {
    siteId: input.siteId,
    buildId: target.buildId,
    buildVersionId: input.buildVersionId,
    buildVersionNumber: target.versionNumber,
    expectedArtifactManifestHash: input.artifactManifestHash,
    ...(input.deployer ? { deployer: input.deployer } : {}),
  });
}

/** Stops serving the Site at its address at once. Approval and publication
 *  history are kept, so the approved version can be published again. */
export async function takeSiteOffline(
  env: Env,
  input: { siteId: string; typedName: string; reviewerEmail: string }
): Promise<void> {
  requireTypedName(input.typedName, await siteName(env, input.siteId));
  const state = await env.DB.prepare(
    `SELECT s.current_build_version_id AS version_id, v.build_id FROM site_published_state s
     JOIN build_versions v ON v.id = s.current_build_version_id WHERE s.site_id = ?`
  )
    .bind(input.siteId)
    .first<{ version_id: string; build_id: string }>();
  if (!state) throw new PersonReleaseError("NOT_PUBLISHED", "This site is not published");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM site_published_state WHERE site_id = ?").bind(input.siteId),
    env.DB.prepare(
      "UPDATE build_deployments SET status = 'superseded', updated_at = ? WHERE build_version_id = ? AND role = 'published' AND status = 'active'"
    ).bind(nowIso(), state.version_id),
  ]);
  await appendBuildWorkflowEvent(env, {
    buildId: state.build_id,
    buildVersionId: state.version_id,
    fromState: "PUBLISHED",
    toState: "APPROVED",
    stage: "taken_offline",
    detail: `Taken offline by ${input.reviewerEmail}`,
  });
}
