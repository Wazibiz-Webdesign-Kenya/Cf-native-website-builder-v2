// V2 Build Version assembly and Preview deployment (issue #12, PRD sections
// 5, 22, 25, 32.3).
//
// Assembly produces one immutable Build Version candidate: pages with image
// placeholders resolved to bundled Accepted Images (asset routing first — a
// slot without its own acceptance may reuse an Accepted Image of the same
// Blueprint role), a hashed artifact manifest, and project-controlled assets.
// Preview then deploys THAT EXACT candidate without regeneration; the
// deployment records the artifact manifest hash so the served bytes are
// traceable to the immutable version. Superseding a candidate creates a new
// Build Version, never a mutation.

import { PLATFORM_SITE_SCRIPT } from "./platform-site-script";
import type { Env } from "../env.d";
import { generateId, nowIso } from "../lib/crypto";
import { getObject, putImmutableObjectTolerant } from "../lib/assets";
import { appendBuildWorkflowEvent } from "./lifecycle";
import { storeBuildStageArtifact, storeBuildStageArtifactIdempotent } from "./stage-artifacts";
import { buildVersionAssetKey, buildVersionManifestKey, buildVersionSourceKey } from "./artifact-keys";
import { runTechnicalPreflight } from "./technical-preflight";
import type { PreflightCheck } from "./technical-preflight";
import type { ImageSlot } from "./site-contracts";
import { getSiteAddress } from "./site-address";
import { sniffImageDimensions, type ImageDimensions } from "../lib/image-dimensions";
import { IMAGE_SIZING_CSS, applyCanonicalLink, applyContactReachability, applyImageAttributes, applyPhotoAlt, applyJsonLd, buildBusinessJsonLd, buildRobotsTxt, buildSitemapXml, canonicalUrl } from "./web-standards";
import type { BusinessFacts } from "./lifecycle-schema";

export interface AssemblyInput {
  buildId: string;
  buildVersionId: string;
  buildVersionNumber: number;
  siteGenerationId: string;
  pages: Record<string, string>;
  sharedCss: string;
  sharedJs: string;
  imagePlanSlots: ImageSlot[];
  /** slotId -> project-controlled R2 key of the Accepted Image. */
  acceptedImages: Map<string, string>;
  formServiceEndpoint: string;
  expectedSiteFormId: string;
  /** The Build's effective Business Facts. When present, the platform writes
   *  the structured data and drops any the Builder wrote. */
  facts?: BusinessFacts;
  /** A person chose to leave unconfirmed hours out of the structured data
   *  (reviewed edit). The Business Facts themselves are unchanged. */
  omitOpeningHours?: boolean;
  /** Slot -> catalog alt text for slots filled by supplied photos. */
  photoAltBySlot?: ReadonlyMap<string, string>;
  /** Issue #66 §16: pageId -> the effective stage-artifact subkey composing
   *  this candidate. Frozen into the assembled manifest so "which Home?
   *  which About?" is answerable from the candidate itself. */
  sourceSubkeys?: Record<string, string>;
}

export interface AssembledCandidate {
  pages: Record<string, string>;
  sharedCss: string;
  sharedJs: string;
  /** Public path -> bytes for everything the candidate ships. */
  files: Map<string, Uint8Array>;
  artifactManifestHash: string;
  manifestR2Key: string;
  /** The exact manifest document the hash was computed over — the freeze
   *  stores this verbatim, so served bytes stay traceable to the hash. */
  manifestJson: string;
  routingNotes: string[];
  /** Technical Preflight check count (for the assembly workflow events). */
  preflightChecksPassed: number;
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export class AssemblyPreflightError extends Error {
  constructor(readonly blockers: PreflightCheck[]) {
    super(`Technical Preflight rejected the candidate: ${blockers.map((blocker) => `${blocker.id} (${blocker.detail})`).join("; ")}`);
    this.name = "AssemblyPreflightError";
  }
}

// Preview-readiness marker (benchmark hardening F1): every assembled page
// carries its Build Version identity so the QA capture can prove the preview
// is serving THIS exact candidate before any screenshot is taken — a
// workers.dev propagation placeholder can never enter Visual QA.
export const PREVIEW_MARKER_META_NAME = "wazibiz-build-version";

export function previewMarkerMeta(buildVersionId: string): string {
  return `<meta name="${PREVIEW_MARKER_META_NAME}" content="${buildVersionId}">`;
}

export function injectBuildVersionMarker(html: string, buildVersionId: string): string {
  if (html.includes(`name="${PREVIEW_MARKER_META_NAME}"`)) return html;
  const meta = previewMarkerMeta(buildVersionId);
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (match) => `${match}${meta}`);
  return `${meta}${html}`;
}

// Pure candidate build (issue #49 lifecycle seam): resolves placeholders,
// computes the artifact manifest and runs the Technical Preflight — with NO
// release-facing persistence. Splitting build from freeze lets the pipeline
// inspect (deploy + craft-preflight + at most one informed repair) the
// candidate BEFORE anything is frozen: only the final candidate ever occupies
// the immutable version keys, so invalid intermediate candidates cannot
// distort Build Version content or repair accounting.
export async function buildAssembledCandidate(env: Env, input: AssemblyInput): Promise<AssembledCandidate> {
  const routingNotes: string[] = [];
  const roleBySlot = new Map(input.imagePlanSlots.map((slot) => [slot.id, slot.blueprintRole]));
  const acceptedByRole = new Map<string, string>();
  for (const [slotId, r2Key] of input.acceptedImages) {
    const role = roleBySlot.get(slotId);
    if (role && !acceptedByRole.has(role)) acceptedByRole.set(role, r2Key);
  }

  // Resolve placeholders: own Accepted Image first, then asset routing to an
  // Accepted Image of the same Blueprint role.
  const publicPathBySlot = new Map<string, string>();
  for (const slot of input.imagePlanSlots) {
    const own = input.acceptedImages.get(slot.id);
    if (own) {
      publicPathBySlot.set(slot.id, `assets/images/${slot.id}.webp`);
      continue;
    }
    const routed = acceptedByRole.get(slot.blueprintRole);
    if (routed) {
      publicPathBySlot.set(slot.id, `assets/images/${slot.id}.webp`);
      routingNotes.push(`slot '${slot.id}' routed to the Accepted Image of role '${slot.blueprintRole}' (asset-routing before regeneration)`);
    }
    // No route: placeholder stays and Technical Preflight rejects it.
  }

  // Real image bytes first: their sniffed sizes become width/height below.
  const imageFiles = new Map<string, Uint8Array>();
  const dimensionsBySrc = new Map<string, ImageDimensions>();
  for (const [slotId, publicPath] of publicPathBySlot) {
    const r2Key = input.acceptedImages.get(slotId) ?? acceptedByRole.get(roleBySlot.get(slotId)!)!;
    const body = await getObject(env, r2Key);
    if (!body) continue;
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    imageFiles.set(publicPath, bytes);
    const dimensions = sniffImageDimensions(bytes);
    if (dimensions) dimensionsBySrc.set(publicPath, dimensions);
  }

  // Canonicals and the sitemap name the Site's stable address, never the
  // preview or published workers.dev origin. A Site still awaiting an address
  // backfill gets none rather than a guessed URL.
  const generation = await env.DB.prepare("SELECT site_id FROM site_generations WHERE id = ?")
    .bind(input.siteGenerationId)
    .first<{ site_id: string }>();
  const siteUrl = generation ? ((await getSiteAddress(env, generation.site_id))?.url ?? null) : null;

  const photoAltBySrc = new Map<string, string>();
  for (const [slotId, alt] of input.photoAltBySlot ?? []) {
    const publicPath = publicPathBySlot.get(slotId);
    if (publicPath) photoAltBySrc.set(publicPath, alt);
  }

  const pages: Record<string, string> = {};
  for (const [pageId, html] of Object.entries(input.pages)) {
    const resolved = html
      .replace(/src="IMG:([a-zA-Z0-9_-]+)"/g, (full, slotId: string) =>
        publicPathBySlot.has(slotId) ? `src="assets/images/${slotId}.webp"` : full
      )
      // Performance-hint references resolve through the SAME plan map (live
      // A/B evidence 2026-09-11: the Builder emits
      // <link rel="preload" as="image" href="IMG:{slot}"> for its heroes;
      // an unresolved href trips UNRESOLVED_IMAGE_SLOT although the slot is
      // planned and accepted).
      .replace(/href="IMG:([a-zA-Z0-9_-]+)"/g, (full, slotId: string) =>
        publicPathBySlot.has(slotId) ? `href="assets/images/${slotId}.webp"` : full
      );
    const standardized = applyCanonicalLink(
      applyContactReachability(applyImageAttributes(applyPhotoAlt(resolved, photoAltBySrc), dimensionsBySrc)),
      siteUrl ? canonicalUrl(siteUrl, pageId) : null
    );
    pages[pageId] = injectBuildVersionMarker(standardized, input.buildVersionId);
  }

  if (input.facts && pages.home) {
    const metaTag = /<meta\b[^>]*name="description"[^>]*>/i.exec(pages.home)?.[0] ?? "";
    const description = /\scontent="([^"]*)"/i.exec(metaTag)?.[1];
    const jsonLd = buildBusinessJsonLd(input.facts, {
      siteUrl,
      pages: Object.values(pages),
      description,
      ...(input.omitOpeningHours ? { omitOpeningHours: true } : {}),
    });
    for (const pageId of Object.keys(pages)) {
      pages[pageId] = applyJsonLd(pages[pageId], pageId === "home" ? jsonLd : null);
    }
  }

  const files = new Map<string, Uint8Array>();
  const pageFiles: Record<string, string> = { home: "index.html", about: "about.html", services: "services.html", contact: "contact.html" };
  const encoder = new TextEncoder();
  for (const [pageId, html] of Object.entries(pages)) {
    files.set(pageFiles[pageId] ?? `${pageId}.html`, encoder.encode(html));
  }
  files.set(
    "site.css",
    encoder.encode(dimensionsBySrc.size > 0 ? `${input.sharedCss}
${IMAGE_SIZING_CSS}
` : input.sharedCss)
  );
  // Platform runtime (forms + WhatsApp prefill) is appended deterministically;
  // the Builder never writes sending logic.
  files.set("site.js", encoder.encode(`${input.sharedJs}
${PLATFORM_SITE_SCRIPT}`));
  for (const [publicPath, bytes] of imageFiles) files.set(publicPath, bytes);
  if (siteUrl) {
    files.set("robots.txt", encoder.encode(buildRobotsTxt(siteUrl)));
    files.set("sitemap.xml", encoder.encode(buildSitemapXml(siteUrl, Object.keys(pages))));
  }

  // Preflight BEFORE any release-facing persistence of the candidate.
  const preflight = runTechnicalPreflight(
    { pages, sharedCss: input.sharedCss, sharedJs: input.sharedJs },
    {
      formServiceEndpoint: input.formServiceEndpoint,
      expectedSiteFormId: input.expectedSiteFormId,
      ...(siteUrl ? { canonicalBaseUrl: siteUrl } : {}),
      criticalSlots: input.imagePlanSlots
        .filter((slot) => slot.priority === "CRITICAL")
        .map((slot) => ({ slotId: slot.id, page: slot.page, ...(slot.regionId ? { section: slot.regionId } : {}) })),
    }
  );

  const manifestEntries: Array<{ path: string; sha256: string; bytes: number }> = [];
  for (const [path, bytes] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    manifestEntries.push({ path, sha256: await sha256Hex(bytes), bytes: bytes.byteLength });
  }
  const artifactManifestHash = await sha256Hex(JSON.stringify(manifestEntries));
  const manifestR2Key = buildVersionManifestKey(input.buildId, input.buildVersionNumber);
  const manifestJson = JSON.stringify(
    {
      schemaVersion: "build-manifest/1",
      buildId: input.buildId,
      buildVersionId: input.buildVersionId,
      versionNumber: input.buildVersionNumber,
      artifactManifestHash,
      files: manifestEntries,
      routingNotes,
      ...(input.sourceSubkeys ? { sourceArtifacts: input.sourceSubkeys } : {}),
    },
    null,
    2
  );

  if (!preflight.passed) {
    // Persist the rejected manifest for diagnosis, then stop: no Preview,
    // no QA, nothing ships. Tolerant re-freeze: a retried step re-running the
    // rejected assembly must surface the PREFLIGHT error again, not crash on
    // its own earlier diagnostic write.
    await putImmutableObjectTolerant(env, manifestR2Key, manifestJson, { httpMetadata: { contentType: "application/json" } });
    throw new AssemblyPreflightError(preflight.blockers);
  }

  return {
    pages,
    sharedCss: input.sharedCss,
    sharedJs: input.sharedJs,
    files,
    artifactManifestHash,
    manifestR2Key,
    manifestJson,
    routingNotes,
    preflightChecksPassed: preflight.checks.filter((item) => item.passed).length,
  };
}

// Freezes the final candidate under the canonical artifact scheme (tolerant
// re-freeze: a retried workflow step finds its own writes) and records the
// assembled manifest artifact. Only ever called for the candidate that
// survived the Technical Preflight and the craft preflight/repair round.
export async function freezeAssembledCandidate(
  env: Env,
  input: AssemblyInput & { candidate: AssembledCandidate }
): Promise<void> {
  const { candidate } = input;
  for (const [path, bytes] of candidate.files) {
    await putImmutableObjectTolerant(env, buildVersionSourceKey(input.buildId, input.buildVersionNumber, path), bytes);
  }
  // Asset objects: the per-version asset keys freeze the same immutable
  // bytes accepted_images already pins (shared read-only R2 content).
  for (const slot of input.imagePlanSlots) {
    const r2Key = input.acceptedImages.get(slot.id);
    if (!r2Key) continue;
    const body = await getObject(env, r2Key);
    if (!body) continue;
    await putImmutableObjectTolerant(env, buildVersionAssetKey(input.buildId, input.buildVersionNumber, `images/${slot.id}.webp`), new Uint8Array(await new Response(body).arrayBuffer()));
  }
  await putImmutableObjectTolerant(env, candidate.manifestR2Key, candidate.manifestJson, { httpMetadata: { contentType: "application/json" } });
  await storeBuildStageArtifactIdempotent(env, {
    buildId: input.buildId,
    buildVersionId: input.buildVersionId,
    siteGenerationId: input.siteGenerationId,
    kind: "assembled_manifest",
    schemaVersion: "build-manifest/1",
    value: JSON.parse(candidate.manifestJson),
  });

  await appendBuildWorkflowEvent(env, {
    buildId: input.buildId, buildVersionId: input.buildVersionId,
    fromState: "ASSET_PERSISTENCE", toState: "ASSEMBLY", stage: "assembly",
    detail: `Immutable candidate assembled (manifest ${candidate.artifactManifestHash.slice(0, 12)}, ${candidate.files.size} files, ${candidate.routingNotes.length} routing fix(es))`,
  });
  await appendBuildWorkflowEvent(env, {
    buildId: input.buildId, buildVersionId: input.buildVersionId,
    fromState: "ASSEMBLY", toState: "TECHNICAL_PREFLIGHT", stage: "technical_preflight",
    detail: `Technical Preflight passed (${candidate.preflightChecksPassed} checks)`,
  });
}

export async function assembleBuildVersionCandidate(env: Env, input: AssemblyInput): Promise<AssembledCandidate> {
  const candidate = await buildAssembledCandidate(env, input);
  await freezeAssembledCandidate(env, { ...input, candidate });
  return candidate;
}

// ── Preview deployment ──────────────────────────────────────────────────────

export interface PreviewDeployer {
  (input: { workerName: string; files: Map<string, Uint8Array> }): Promise<{ previewUrl: string }>;
}

export interface DeployPreviewInput {
  buildId: string;
  buildVersionId: string;
  buildVersionNumber: number;
  candidate: AssembledCandidate;
  deployer?: PreviewDeployer;
}

export interface PreviewDeployment {
  deploymentId: string;
  workerName: string;
  previewUrl: string;
  artifactManifestHash: string;
  alreadyActive: boolean;
}

// Deploys the exact preflight-passing Build Version as the Preview used for
// QA and human review — no regeneration between preflight and deploy.
export async function deployPreview(env: Env, input: DeployPreviewInput): Promise<PreviewDeployment> {
  const existing = await env.DB.prepare(
    "SELECT * FROM build_deployments WHERE build_version_id = ? AND role = 'preview' AND status = 'active'"
  )
    .bind(input.buildVersionId)
    .first<{ id: string; worker_name: string; preview_url: string; artifact_manifest_hash: string }>();
  if (existing && existing.artifact_manifest_hash === input.candidate.artifactManifestHash) {
    // Idempotent: the exact candidate is already serving as Preview.
    return {
      deploymentId: existing.id,
      workerName: existing.worker_name,
      previewUrl: existing.preview_url,
      artifactManifestHash: existing.artifact_manifest_hash,
      alreadyActive: true,
    };
  }

  const workerName = `b-${input.buildId.replace(/[^a-z0-9]/gi, "").slice(0, 10)}-v${input.buildVersionNumber}`;
  const deployer: PreviewDeployer =
    input.deployer ??
    (async ({ workerName: name, files }) => {
      // Production default: the V2 assets-only deploy path. The preview
      // Worker serves the exact uploaded static assets with no script, no
      // per-site mail logic and no secret bindings (PRD section 35).
      const { uploadAssets, createStaticAssetsWorker, getWorkerPreviewUrl } = await import("../lib/publish");
      const upload = new Map<string, string | ArrayBuffer>();
      for (const [path, bytes] of files) upload.set(path, bytes.slice().buffer);
      const uploadJwt = await uploadAssets(env, name, upload);
      await createStaticAssetsWorker(env, name, uploadJwt);
      return { previewUrl: await getWorkerPreviewUrl(env, name) };
    });

  const deployed = await deployer({ workerName, files: input.candidate.files });
  const deploymentId = generateId();
  const now = nowIso();

  // A superseding deploy of the SAME version (the one informed craft repair
  // round, issue #49/#67) REPOINTS the existing preview row at the new
  // candidate bytes in place: the deployment's identity is
  // UNIQUE(build_version_id, role) and artifact_manifest_hash stays the byte
  // pin — a repaired candidate is a new deployment OF the same version, not
  // a second deployment row.
  const repoint = await env.DB.prepare(
    `UPDATE build_deployments
     SET worker_name = ?, preview_url = ?, artifact_manifest_hash = ?, status = 'active', updated_at = ?
     WHERE build_version_id = ? AND role = 'preview' AND artifact_manifest_hash != ?`
  )
    .bind(workerName, deployed.previewUrl, input.candidate.artifactManifestHash, now, input.buildVersionId, input.candidate.artifactManifestHash)
    .run();
  if ((repoint.meta?.changes ?? 0) === 0) {
    await env.DB.prepare(
      `INSERT INTO build_deployments (id, build_id, build_version_id, role, worker_name, preview_url, artifact_manifest_hash, status, created_at, updated_at)
       VALUES (?, ?, ?, 'preview', ?, ?, ?, 'active', ?, ?)`
    )
      .bind(deploymentId, input.buildId, input.buildVersionId, workerName, deployed.previewUrl, input.candidate.artifactManifestHash, now, now)
      .run();
  }

  await appendBuildWorkflowEvent(env, {
    buildId: input.buildId, buildVersionId: input.buildVersionId,
    fromState: "TECHNICAL_PREFLIGHT", toState: "PREVIEW", stage: "preview",
    detail: `Preview deployed exact candidate ${input.candidate.artifactManifestHash.slice(0, 12)} at ${deployed.previewUrl}`,
  });

  // Older Preview Deployments of this Build no longer hold the candidate
  // role; the retention lifecycle (issue #16) disposes of them.
  const { markSupersededPreviews } = await import("./retention");
  await markSupersededPreviews(env, { buildId: input.buildId, activeBuildVersionId: input.buildVersionId });

  return {
    deploymentId,
    workerName,
    previewUrl: deployed.previewUrl,
    artifactManifestHash: input.candidate.artifactManifestHash,
    alreadyActive: false,
  };
}
