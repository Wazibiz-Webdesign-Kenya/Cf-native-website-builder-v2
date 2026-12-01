import { Context, Hono } from "hono";
import type { Env } from "../env.d";
import { requireCloudflareAccess } from "../domain/admin-access";
import {
  IntakeDraftError,
  editIntakeDraft,
  setDraftImageImport,
  getIntakeDraft,
  listIntakeDrafts,
  regenerateFromDraft,
  setDraftReferenceScreenshot,
  validateAndGenerateFromDraft,
  type DraftConversionInput,
  type DraftEditInput,
} from "../domain/intake-draft";
import {
  AdminRevisionError,
  addSiteNote,
  generateRevisionFromNotes,
} from "../domain/admin-site-notes";
import { getAdminSiteReview } from "../domain/admin-review";
import { acceptDefaultAdaptations } from "./admin-adaptation-contract";
import { parseCreativeDirection } from "../domain/creative-direction";
import { startInitialBuildWorkflowIdempotent } from "../domain/workflow-start";

// Operator admin APIs (operator GO 2026-09-12; fail-closed Access
// verification per the 2026-09-12 integration blocker correction). Every
// route is gated by the Cloudflare Access guard: with CF_ACCESS_TEAM_DOMAIN
// or CF_ACCESS_AUD unset, admin routes answer 503
// ADMIN_ACCESS_NOT_CONFIGURED; with both set, requests must carry a
// Cf-Access-Jwt-Assertion whose RS256 signature verifies against the team's
// published certs and whose exp, iss and aud claims verify. The admin
// hostname itself must sit behind Cloudflare Access at the edge — the guard
// is defense in depth, not the primary authz. The dashboard's
// Approve and Publish buttons are in admin-reviewed-edit.tsx (decision 143);
// the capability-token routes remain. index.ts also refuses any state-changing
// /api/admin/* request from another origin.

function draftErrorResponse(error: IntakeDraftError): Response {
  const status =
    error.code === "DRAFT_NOT_FOUND"
      ? 404
      : error.code === "DRAFT_IMMUTABLE" || error.code === "DRAFT_ALREADY_CONVERTED" || error.code === "RECOVERY_CONFLICT"
        ? 409
        : error.code === "WORKFLOW_START_FAILED"
          ? 502
          : 400;
  return Response.json({ error: { code: error.code, message: error.message } }, { status });
}

function revisionErrorResponse(error: AdminRevisionError): Response {
  const status =
    error.code === "SITE_NOT_FOUND" || error.code === "NOTE_NOT_FOUND" || error.code === "BUILD_NOT_FOUND" ? 404 : 400;
  return Response.json({ error: { code: error.code, message: error.message } }, { status });
}

async function guard(c: Context<{ Bindings: Env }>): Promise<Response | null> {
  return await requireCloudflareAccess(c.env, c.req.raw);
}

// ── Intake drafts ────────────────────────────────────────────────────────────

export async function listDrafts(c: Context<{ Bindings: Env }>): Promise<Response> {
  const denied = await guard(c);
  if (denied) return denied;
  const drafts = await listIntakeDrafts(c.env, { limit: Number(c.req.query("limit") ?? 100) });
  return c.json({ drafts });
}

export async function getDraft(c: Context<{ Bindings: Env }>): Promise<Response> {
  const denied = await guard(c);
  if (denied) return denied;
  const draft = await getIntakeDraft(c.env, c.req.param("draftId") as string);
  if (!draft) return c.json({ error: { code: "DRAFT_NOT_FOUND", message: "Intake Draft not found" } }, 404);
  return c.json({ draft });
}

export async function patchDraft(c: Context<{ Bindings: Env }>): Promise<Response> {
  const denied = await guard(c);
  if (denied) return denied;
  let body: DraftEditInput;
  try {
    body = (await c.req.json()) as DraftEditInput;
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  try {
    const draft = await editIntakeDraft(c.env, c.req.param("draftId") as string, body);
    return c.json({ draft });
  } catch (error) {
    if (error instanceof IntakeDraftError) return draftErrorResponse(error);
    throw error;
  }
}

/** Upload one image from the operator's PC to be imported into this draft's
 *  generation. Stored under imports/drafts/ in our own R2; the caller adds the
 *  returned key to the draft's imageImport list. PNG/JPEG/WebP by magic bytes. */
export async function uploadDraftImportImage(c: Context<{ Bindings: Env }>): Promise<Response> {
  const denied = await guard(c);
  if (denied) return denied;
  const draftId = c.req.param("draftId") as string;
  if (!(await getIntakeDraft(c.env, draftId))) return c.json({ error: "Draft not found" }, 404);
  let body: { filename?: unknown; contentBase64?: unknown };
  try {
    body = (await c.req.json()) as { filename?: unknown; contentBase64?: unknown };
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const contentBase64 = typeof body.contentBase64 === "string" ? body.contentBase64 : "";
  const filename = typeof body.filename === "string" ? body.filename : "image";
  if (contentBase64.length === 0 || contentBase64.length > 12 * 1024 * 1024) {
    return c.json({ error: "Image must be between 1 byte and 8 MB" }, 400);
  }
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(contentBase64), (character) => character.charCodeAt(0));
  } catch {
    return c.json({ error: "contentBase64 is not valid base64" }, 400);
  }
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const isWebp = bytes.length > 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
  if (!isPng && !isJpeg && !isWebp) return c.json({ error: "Only PNG, JPEG and WebP images are accepted" }, 400);
  if (bytes.byteLength > 8 * 1024 * 1024) return c.json({ error: "Image exceeds 8 MB" }, 413);
  const extension = isPng ? "png" : isJpeg ? "jpg" : "webp";
  const safeName = filename.replace(/\.[^.]*$/, "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60) || "image";
  const r2Key = `imports/drafts/${draftId}/${Date.now()}-${safeName}.${extension}`;
  await c.env.SITE_BUCKET.put(r2Key, bytes);
  return c.json({ r2Key }, 201);
}

export async function putDraftImageImport(c: Context<{ Bindings: Env }>): Promise<Response> {
  const denied = await guard(c);
  if (denied) return denied;
  let body: { imageImport?: unknown };
  try {
    body = (await c.req.json()) as { imageImport?: unknown };
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  try {
    const draft = await setDraftImageImport(
      c.env,
      c.req.param("draftId") as string,
      (body.imageImport ?? null) as never
    );
    return c.json({ draft });
  } catch (error) {
    if (error instanceof IntakeDraftError) return draftErrorResponse(error);
    throw error;
  }
}

export async function uploadDraftReferenceScreenshot(c: Context<{ Bindings: Env }>): Promise<Response> {
  const denied = await guard(c);
  if (denied) return denied;
  const draftId = c.req.param("draftId") as string;
  let body: { filename?: unknown; contentBase64?: unknown };
  try {
    body = (await c.req.json()) as { filename?: unknown; contentBase64?: unknown };
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const contentBase64 = typeof body.contentBase64 === "string" ? body.contentBase64 : "";
  const filename = typeof body.filename === "string" ? body.filename : "reference.png";
  if (contentBase64.length === 0 || contentBase64.length > 12 * 1024 * 1024) {
    return c.json({ error: "Screenshot must be between 1 byte and 9 MB (base64)" }, 400);
  }
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(contentBase64), (character) => character.charCodeAt(0));
  } catch {
    return c.json({ error: "contentBase64 is not valid base64" }, 400);
  }
  // Type/size validation on the DECODED bytes: PNG or JPEG magic only.
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  if (!isPng && !isJpeg) return c.json({ error: "Only PNG and JPEG reference screenshots are accepted" }, 400);
  if (bytes.byteLength > 9 * 1024 * 1024) return c.json({ error: "Screenshot exceeds 9 MB" }, 413);

  const extension = isPng ? "png" : "jpg";
  const r2Key = `reference-screenshots/drafts/${draftId}/${Date.now()}-${filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80)}.${extension}`;
  await c.env.SITE_BUCKET.put(r2Key, bytes);
  try {
    const draft = await setDraftReferenceScreenshot(c.env, draftId, r2Key);
    return c.json({ draft, referenceScreenshotR2Key: r2Key }, 201);
  } catch (error) {
    if (error instanceof IntakeDraftError) return draftErrorResponse(error);
    throw error;
  }
}

export async function validateAndGenerateDraft(c: Context<{ Bindings: Env }>): Promise<Response> {
  const denied = await guard(c);
  if (denied) return denied;
  let body: { buildMode?: unknown; creativeDirection?: unknown; referenceUrl?: unknown; confirmPublicContactEmail?: unknown };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const buildMode = body.buildMode;
  if (buildMode !== "ORIGINAL_DESIGN" && buildMode !== "REFERENCE_BOUND") {
    return c.json({ error: { code: "DRAFT_INVALID", message: "buildMode must be ORIGINAL_DESIGN or REFERENCE_BOUND (the admin decides, never the client)" } }, 400);
  }
  const creativeDirection = body.creativeDirection === undefined ? undefined : parseCreativeDirection(body.creativeDirection) ?? undefined;
  if (body.creativeDirection !== undefined && !creativeDirection) {
    return c.json({ error: { code: "DRAFT_INVALID", message: "creativeDirection failed schema validation" } }, 400);
  }
  const conversion: DraftConversionInput = {
    buildMode,
    ...(body.confirmPublicContactEmail === true ? { confirmPublicContactEmail: true } : {}),
    ...(creativeDirection ? { creativeDirection } : {}),
    ...(typeof body.referenceUrl === "string" && body.referenceUrl ? { referenceUrl: body.referenceUrl } : {}),
  };

  try {
    const { converted, alreadyConverted } = await validateAndGenerateFromDraft(c.env, c.req.param("draftId") as string, conversion, async (siteGenerationId) => {
      // Exactly-once initial workflow start: a deterministic instance id
      // converges retries and crash-heals without double-starting.
      return await startInitialBuildWorkflowIdempotent(c.env.WEBSITE_BUILD_WORKFLOW, siteGenerationId);
    });
    return c.json(
      { ...converted, alreadyConverted },
      alreadyConverted ? 200 : 201
    );
  } catch (error) {
    if (error instanceof IntakeDraftError) return draftErrorResponse(error);
    throw error;
  }
}

/**
 * Recovery regeneration (FDR decision 137): a fresh immutable Onboarding
 * Submission + new Site Generation on the SAME stable Site and Build Mode,
 * allowed only while the governed generation is the Site's latest and its
 * latest Build is terminally failed/gated. Same-mode contract means the
 * request body carries no buildMode decision — the draft's original mode
 * governs; optional referenceUrl refreshes the Reference input like V&G.
 */
export async function regenerateDraft(c: Context<{ Bindings: Env }>): Promise<Response> {
  const denied = await guard(c);
  if (denied) return denied;
  let body: { referenceUrl?: unknown; creativeDirection?: unknown; confirmPublicContactEmail?: unknown };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    body = {};
  }
  const creativeDirection = body.creativeDirection === undefined ? undefined : parseCreativeDirection(body.creativeDirection) ?? undefined;
  if (body.creativeDirection !== undefined && !creativeDirection) {
    return c.json({ error: { code: "DRAFT_INVALID", message: "creativeDirection failed schema validation" } }, 400);
  }
  const input = {
    ...(body.confirmPublicContactEmail === true ? { confirmPublicContactEmail: true } : {}),
    ...(typeof body.referenceUrl === "string" && body.referenceUrl ? { referenceUrl: body.referenceUrl } : {}),
    ...(creativeDirection ? { creativeDirection } : {}),
  };

  try {
    const { recovered } = await regenerateFromDraft(c.env, c.req.param("draftId") as string, input, async (siteGenerationId) => {
      return await startInitialBuildWorkflowIdempotent(c.env.WEBSITE_BUILD_WORKFLOW, siteGenerationId);
    });
    return c.json({ recovered }, 201);
  } catch (error) {
    if (error instanceof IntakeDraftError) return draftErrorResponse(error);
    throw error;
  }
}

// ── Site review + revision notes ─────────────────────────────────────────────

export async function getSiteReview(c: Context<{ Bindings: Env }>): Promise<Response> {
  const denied = await guard(c);
  if (denied) return denied;
  const review = await getAdminSiteReview(c.env, c.req.param("siteId") as string);
  if (!review) return c.json({ error: { code: "SITE_NOT_FOUND", message: "Site not found" } }, 404);
  return c.json({ review });
}

export async function postSiteNote(c: Context<{ Bindings: Env }>): Promise<Response> {
  const denied = await guard(c);
  if (denied) return denied;
  let body: { note?: unknown };
  try {
    body = (await c.req.json()) as { note?: unknown };
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  try {
    const note = await addSiteNote(c.env, c.req.param("siteId") as string, typeof body.note === "string" ? body.note : "");
    return c.json({ note }, 201);
  } catch (error) {
    if (error instanceof AdminRevisionError) return revisionErrorResponse(error);
    throw error;
  }
}

export async function postGenerateRevision(c: Context<{ Bindings: Env }>): Promise<Response> {
  const denied = await guard(c);
  if (denied) return denied;
  let body: { noteIds?: unknown; factPatch?: unknown };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  try {
    const result = await generateRevisionFromNotes(c.env, {
      siteId: c.req.param("siteId") as string,
      ...(Array.isArray(body.noteIds) ? { noteIds: body.noteIds.filter((id): id is string => typeof id === "string") } : {}),
      ...(body.factPatch !== undefined ? { factPatch: body.factPatch } : {}),
      startsWorkflow: async (siteGenerationId, buildId) => {
        const instance = await c.env.WEBSITE_BUILD_WORKFLOW.create({ params: { siteGenerationId, buildId } });
        return instance.id;
      },
    });
    return c.json(result, 201);
  } catch (error) {
    if (error instanceof AdminRevisionError) return revisionErrorResponse(error);
    throw error;
  }
}

export function registerAdminApiRoutes(app: Hono<{ Bindings: Env }>): void {
  app.get("/api/admin/intake-drafts", listDrafts);
  app.get("/api/admin/intake-drafts/:draftId", getDraft);
  app.patch("/api/admin/intake-drafts/:draftId", patchDraft);
  app.post("/api/admin/intake-drafts/:draftId/reference-screenshot", uploadDraftReferenceScreenshot);
  app.post("/api/admin/intake-drafts/:draftId/import-image", uploadDraftImportImage);
  app.put("/api/admin/intake-drafts/:draftId/image-import", putDraftImageImport);
  app.post("/api/admin/intake-drafts/:draftId/validate-and-generate", validateAndGenerateDraft);
  app.post("/api/admin/intake-drafts/:draftId/regenerate", regenerateDraft);
  app.get("/api/admin/sites/:siteId", getSiteReview);
  app.post("/api/admin/sites/:siteId/notes", postSiteNote);
  app.post("/api/admin/sites/:siteId/generate-revision", postGenerateRevision);
  app.post("/api/admin/sites/:siteId/generations/:siteGenerationId/accept-default-adaptations", acceptDefaultAdaptations);
}
