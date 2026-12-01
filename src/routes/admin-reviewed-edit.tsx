// Reviewed edit admin surface (docs/architecture/reviewed-edit-and-approve-
// plan.md): edit a copy of a Build Version, run the fixed checks, compare it
// with its source, then Approve, Publish and, if needed, Take offline.

import { Hono, type Context } from "hono";
import type { Env } from "../env.d";
import { requireCloudflareAccess, requireSameOrigin, verifiedAccessEmail } from "../domain/admin-access";
import {
  EDITABLE_FILES,
  ReviewedEditError,
  contentsOf,
  createReviewedEdit,
  getActivePreviewUrl,
  getEditableSource,
  getReviewedEdit,
  runReviewedEditCheck,
  type EditableSource,
  type ReviewedEdit,
} from "../domain/reviewed-edit";
import { getBuildStageArtifact } from "../domain/stage-artifacts";
import type { SiteBundle } from "../simple-design/contracts";
import { diffLines } from "../lib/line-diff";
import {
  PersonReleaseError,
  approveByPerson,
  getReleaseStatus,
  publishByPerson,
  takeSiteOffline,
  type ReleaseStatus,
} from "../domain/person-release";
import { PublicationError } from "../domain/publication";
import { getSiteAddress } from "../domain/site-address";
import { ReleaseCard, RELEASE_SCRIPT } from "./admin-release-card";
import { Layout } from "./admin-pages";

type Ctx = Context<{ Bindings: Env }>;

function errorResponse(error: ReviewedEditError): Response {
  const status =
    error.code === "SOURCE_NOT_FOUND" || error.code === "EDIT_NOT_FOUND"
      ? 404
      : error.code === "CHECK_ALREADY_RUNNING" || error.code === "SOURCE_NOT_EDITABLE"
        ? 409
        : 400;
  return Response.json({ error: { code: error.code, message: error.message } }, { status });
}

async function postReviewedEdit(c: Ctx): Promise<Response> {
  const denied = (await requireCloudflareAccess(c.env, c.req.raw)) ?? requireSameOrigin(c.req.raw);
  if (denied) return denied;
  const editorEmail = verifiedAccessEmail(c.req.raw);
  if (!editorEmail) {
    return Response.json({ error: { code: "EDITOR_UNKNOWN", message: "The sign-in carries no email address" } }, { status: 401 });
  }
  let body: { sourceBuildVersionId?: unknown; files?: unknown; photoSlots?: unknown; omitOpeningHours?: unknown };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: { code: "EDIT_INVALID", message: "Invalid JSON body" } }, 400);
  }
  if (typeof body.sourceBuildVersionId !== "string") {
    return c.json({ error: { code: "EDIT_INVALID", message: "sourceBuildVersionId is required" } }, 400);
  }
  const record = (value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  try {
    const edit = await createReviewedEdit(c.env, {
      siteId: c.req.param("siteId") as string,
      sourceBuildVersionId: body.sourceBuildVersionId,
      editorEmail,
      ...(record(body.files) ? { files: record(body.files)! } : {}),
      ...(record(body.photoSlots) ? { photoSlots: record(body.photoSlots)! } : {}),
      ...(typeof body.omitOpeningHours === "boolean" ? { omitOpeningHours: body.omitOpeningHours } : {}),
    });
    return c.json({ buildId: edit.buildId }, 201);
  } catch (error) {
    if (error instanceof ReviewedEditError) return errorResponse(error);
    throw error;
  }
}

async function postReviewedEditCheck(c: Ctx): Promise<Response> {
  const denied = (await requireCloudflareAccess(c.env, c.req.raw)) ?? requireSameOrigin(c.req.raw);
  if (denied) return denied;
  try {
    const edit = await runReviewedEditCheck(c.env, c.req.param("buildId") as string);
    return c.json({ checkStatus: edit.checkStatus, report: edit.report, previewUrl: edit.previewUrl });
  } catch (error) {
    if (error instanceof ReviewedEditError) return errorResponse(error);
    throw error;
  }
}

async function releaseAction(c: Ctx, action: "approve" | "publish" | "take-offline"): Promise<Response> {
  const denied = (await requireCloudflareAccess(c.env, c.req.raw)) ?? requireSameOrigin(c.req.raw);
  if (denied) return denied;
  const reviewerEmail = verifiedAccessEmail(c.req.raw);
  if (!reviewerEmail) {
    return Response.json({ error: { code: "EDITOR_UNKNOWN", message: "The sign-in carries no email address" } }, { status: 401 });
  }
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: { code: "INVALID_BODY", message: "Invalid JSON body" } }, 400);
  }
  const text = (key: string) => (typeof body?.[key] === "string" ? (body[key] as string) : "");
  const siteId = c.req.param("siteId") as string;
  const common = {
    siteId,
    buildVersionId: text("buildVersionId"),
    artifactManifestHash: text("artifactManifestHash"),
    typedName: text("typedName"),
    reviewerEmail,
  };
  try {
    if (action === "approve") {
      await approveByPerson(c.env, { ...common, reason: text("reason") });
      return c.json({ approved: true });
    }
    if (action === "publish") {
      const result = await publishByPerson(c.env, { ...common, ownerAgreed: body.ownerAgreed === true });
      return c.json({ published: true, siteUrl: result.siteUrl });
    }
    await takeSiteOffline(c.env, { siteId, typedName: common.typedName, reviewerEmail });
    return c.json({ offline: true });
  } catch (error) {
    if (error instanceof PersonReleaseError || error instanceof PublicationError) {
      const status = error.code === "VERSION_NOT_FOUND" ? 404 : error.code === "PUBLISH_FAILED" ? 502 : 409;
      return Response.json({ error: { code: error.code, message: error.message } }, { status });
    }
    throw error;
  }
}

const EXTRA_STYLES = `
  textarea.code { font-family: ui-monospace, Consolas, monospace; font-size: 0.8rem; min-height: 22rem; white-space: pre; overflow-wrap: normal; tab-size: 2; }
  details.file { border: 1px solid var(--line); border-radius: 8px; padding: 0.6rem 0.8rem; margin-top: 0.7rem; }
  details.file summary { cursor: pointer; font-weight: 600; color: var(--ink-strong); }
  .photo-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 1.1rem 0.9rem; align-items: start; }
  .photo-frame { position: relative; height: 0; padding-bottom: 75%; overflow: hidden; border-radius: 6px; background: var(--field); }
  .photo-frame img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; font-size: 0.75rem; }
  .compare { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; }
  .compare iframe { width: 100%; height: 70vh; border: 1px solid var(--line); border-radius: 8px; background: #fff; }
  .compare.phone iframe { width: 390px; max-width: 100%; display: block; margin: 0 auto; }
  .toggles { display: flex; gap: 0.5rem; flex-wrap: wrap; margin: 0.8rem 0; }
  .toggles button { min-height: 34px; padding: 0.35rem 0.9rem; }
  .diff { font-family: ui-monospace, Consolas, monospace; font-size: 0.75rem; border: 1px solid var(--line); border-radius: 7px; overflow-x: auto; }
  .diff div { white-space: pre; padding: 0 0.6rem; }
  .diff .added { background: #14301f; color: var(--ok-ink); }
  .diff .removed { background: #33191b; color: var(--err-ink); }
  .diff .skipped { color: var(--muted); }
  @media (max-width: 900px) { .compare { grid-template-columns: 1fr; } }
`;

// Values reach these scripts through data attributes and form fields only:
// nothing a person or a model wrote is interpolated into script text.
const EDITOR_SCRIPT = `
function flash(message, isError) {
  var box = document.getElementById('flash');
  box.textContent = message;
  box.className = isError ? 'flash error' : 'flash';
  box.style.display = 'block';
  box.scrollIntoView({ block: 'nearest' });
}
var originals = {};
document.querySelectorAll('textarea[data-file]').forEach(function (el) { originals[el.dataset.file] = el.value; });
var dirty = false;
document.addEventListener('input', function () { dirty = true; });
window.addEventListener('beforeunload', function (event) { if (dirty) event.preventDefault(); });
async function saveCopy() {
  var form = document.getElementById('editor');
  var files = {};
  document.querySelectorAll('textarea[data-file]').forEach(function (el) {
    if (el.value !== originals[el.dataset.file]) files[el.dataset.file] = el.value;
  });
  var photoSlots = {};
  document.querySelectorAll('select[data-slot]').forEach(function (el) {
    if (el.value !== el.dataset.slot) photoSlots[el.dataset.slot] = el.value;
  });
  var button = document.getElementById('save-btn');
  button.disabled = true;
  try {
    var response = await fetch('/api/admin/sites/' + form.dataset.site + '/reviewed-edits', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceBuildVersionId: form.dataset.version, files: files, photoSlots: photoSlots,
        omitOpeningHours: document.getElementById('omit-hours').checked })
    });
    var result = await response.json().catch(function () { return null; });
    if (!response.ok) { flash('Not saved: ' + ((result && result.error && (result.error.message || result.error)) || response.status), true); button.disabled = false; return; }
    dirty = false;
    location.href = '/edits/' + result.buildId;
  } catch (e) {
    flash('Not saved: ' + e.message, true);
    button.disabled = false;
  }
}
`;

const COMPARE_SCRIPT = `
function show(path) {
  document.querySelectorAll('iframe[data-base]').forEach(function (frame) { frame.src = frame.dataset.base + path; });
}
function device(phone) { document.getElementById('compare').classList.toggle('phone', phone); }
async function runCheck() {
  var button = document.getElementById('check-btn');
  var box = document.getElementById('flash');
  button.disabled = true;
  box.className = 'flash'; box.style.display = 'block';
  box.textContent = 'Building the preview and checking every page on desktop and phone. This can take a few minutes; keep this tab open.';
  try {
    var response = await fetch('/api/admin/reviewed-edits/' + button.dataset.build + '/check', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
    });
    var result = await response.json().catch(function () { return null; });
    if (!response.ok) { box.className = 'flash error'; box.textContent = 'Check not run: ' + ((result && result.error && (result.error.message || result.error)) || response.status); button.disabled = false; return; }
    location.reload();
  } catch (e) {
    box.className = 'flash error';
    box.textContent = 'The connection ended: ' + e.message + '. Reload this page to see whether the check finished.';
    button.disabled = false;
  }
}
`;

function EditorPage(c: Ctx, source: EditableSource) {
  return c.html(
    <Layout active="sites">
      <style dangerouslySetInnerHTML={{ __html: EXTRA_STYLES }} />
      <div id="flash" class="flash" style={{ display: "none" }} aria-live="polite" />
      <div class="card" id="editor" data-site={source.siteId} data-version={source.buildVersionId}>
        <h2>
          Edit a copy: {source.businessName}, build {source.buildId.slice(0, 8)} v{source.versionNumber}
        </h2>
        <p class="muted">
          Saving makes a new copy. The version you are editing is not changed, nothing is published and no AI is used. Links
          and image placeholders (IMG:…) must stay as they are; to change a photo, use the photo list below. Scripts cannot be
          added.
        </p>
        <p>
          <a href={`/sites/${source.siteId}`}>Back to site review</a>
          {source.previewUrl ? (
            <>
              {" · "}
              <a href={source.previewUrl} target="_blank" rel="noreferrer">
                Open the preview of this version
              </a>
            </>
          ) : (
            <span class="muted"> · This version no longer has a live preview.</span>
          )}
        </p>
        {EDITABLE_FILES.map((file) => (
          <details class="file">
            <summary>{file}</summary>
            <textarea class="code" data-file={file} spellcheck={false} aria-label={file}>
              {source.files[file]}
            </textarea>
          </details>
        )) as never}
        <h3>Photos</h3>
        <p class="muted">
          Choose which photo each place shows. To swap two photos, change both places, or one photo will appear twice. The
          alt text follows the photo. Captions are page text: edit them above.
        </p>
        <div class="photo-grid">
          {source.photoSlots.map((slot) => (
            <div>
              {source.previewUrl ? (
                <div class="photo-frame">
                  <img
                    src={`${source.previewUrl.replace(/\/$/, "")}/assets/images/${slot.slotId}.webp`}
                    alt={slot.shows ?? slot.slotId}
                    loading="lazy"
                  />
                </div>
              ) : null}
              <label for={`slot-${slot.slotId}`}>{slot.slotId}</label>
              <select id={`slot-${slot.slotId}`} data-slot={slot.slotId}>
                {source.photoSlots.map((option) => (
                  <option value={option.slotId} selected={option.slotId === slot.slotId}>
                    {option.slotId === slot.slotId ? "Keep current photo" : `Use the photo from ${option.slotId}`}
                  </option>
                )) as never}
              </select>
              {slot.shows ? <div class="muted">{slot.shows}</div> : null}
            </div>
          )) as never}
        </div>
        <label class="note-include" for="omit-hours">
          <input type="checkbox" class="note-select" id="omit-hours" checked={source.omitOpeningHours} /> Leave opening hours
          out of the hidden search-engine data (use when hours are unconfirmed; remove them from the page text too)
        </label>
        <div class="actions">
          <span class="muted spacer">Next: check and preview the saved copy.</span>
          <button type="button" id="save-btn" onclick="saveCopy()">
            Save as edited copy
          </button>
        </div>
      </div>
      <script dangerouslySetInnerHTML={{ __html: EDITOR_SCRIPT }} />
    </Layout>
  );
}

const STATUS_LABEL: Record<ReviewedEdit["checkStatus"], { text: string; css: string }> = {
  PENDING: { text: "Not checked yet", css: "review" },
  RUNNING: { text: "Check running", css: "review" },
  PASSED: { text: "Passed the fixed checks", css: "ready" },
  BLOCKED: { text: "Blocked by the fixed checks", css: "failed" },
  ERROR: { text: "Check did not finish", css: "failed" },
};

async function ComparePage(c: Ctx, edit: ReviewedEdit) {
  const [sourceBundle, editBundle, sourcePreview, release, address] = await Promise.all([
    getBuildStageArtifact<SiteBundle>(c.env, edit.sourceBuildVersionId, "site_bundle"),
    getBuildStageArtifact<SiteBundle>(c.env, edit.buildVersionId, "site_bundle"),
    getActivePreviewUrl(c.env, edit.sourceBuildVersionId),
    getReleaseStatus(c.env, edit.siteId, edit.buildVersionId),
    getSiteAddress(c.env, edit.siteId),
  ]);
  const business = await c.env.DB.prepare(
    "SELECT b.name FROM site_identities s JOIN businesses b ON b.id = s.business_id WHERE s.id = ?"
  )
    .bind(edit.siteId)
    .first<{ name: string }>();
  const status = STATUS_LABEL[edit.checkStatus];
  const canCheck = edit.checkStatus === "PENDING" || edit.checkStatus === "ERROR" || edit.checkStatus === "RUNNING";
  const before = sourceBundle ? contentsOf(sourceBundle.value) : null;
  const after = editBundle ? contentsOf(editBundle.value) : null;
  const frame = (title: string, url: string | null, missing: string) => (
    <div>
      <h3>{title}</h3>
      {url ? (
        <>
          <p>
            <a href={url} target="_blank" rel="noreferrer">
              Open in a new tab
            </a>
          </p>
          {/* No top navigation: a preview must not be able to replace the admin page. */}
          <iframe
            title={title}
            src={url}
            data-base={url.replace(/\/$/, "")}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
          />
        </>
      ) : (
        <p class="muted">{missing}</p>
      )}
    </div>
  );
  return c.html(
    <Layout active="sites">
      <style dangerouslySetInnerHTML={{ __html: EXTRA_STYLES }} />
      <div id="flash" class="flash" style={{ display: "none" }} aria-live="polite" />
      <div class="card">
        <h2>Edited copy {edit.buildId.slice(0, 8)}</h2>
        <p>
          <span class={`badge ${status.css}`}>{status.text}</span>{" "}
          <span class="muted">
            Edited by {edit.editorEmail} from build {edit.sourceBuildId.slice(0, 8)}. Not scored by AI.{" "}
            {release.approval ? `Approved by ${release.approval.approvedBy ?? "an operator"}.` : "Not approved."}
          </span>
        </p>
        <p>
          <a href={`/sites/${edit.siteId}`}>Back to site review</a>
          {" · "}
          <a href={`/sites/${edit.siteId}/edit/${edit.buildVersionId}`}>Edit this copy again</a>
        </p>
        <ul class="muted">
          {edit.changedFiles.length > 0 ? <li>Files changed: {edit.changedFiles.join(", ")}</li> : null}
          {Object.entries(edit.photoChanges).map(([slot, from]) => (
            <li>
              Photo: {slot} now shows the photo from {from}
            </li>
          )) as never}
          {edit.omitOpeningHours ? <li>Opening hours are left out of the search-engine data.</li> : null}
        </ul>
        {canCheck ? (
          <div class="actions">
            <span class="muted spacer">
              {edit.checkStatus === "RUNNING"
                ? "If the check has been running for more than ten minutes, you can start it again."
                : "Builds a preview and checks it. No AI is used."}
            </span>
            <button type="button" id="check-btn" data-build={edit.buildId} onclick="runCheck()">
              Check and preview
            </button>
          </div>
        ) : null}
        {edit.report && edit.report.blockers.length > 0 ? (
          <div class="qa-failed">
            <strong>Must be fixed</strong>
            <ul>
              {edit.report.blockers.map((finding) => (
                <li>
                  {finding.id}: {finding.detail}
                </li>
              )) as never}
            </ul>
          </div>
        ) : null}
        {edit.report && edit.report.warnings.length > 0 ? (
          <details>
            <summary class="muted">{edit.report.warnings.length} warning(s)</summary>
            <ul class="muted">
              {edit.report.warnings.map((finding) => (
                <li>
                  {finding.id}: {finding.detail}
                </li>
              )) as never}
            </ul>
          </details>
        ) : null}
        {edit.checkStatus === "PASSED" ? (
          <p class="muted">
            The fixed checks catch hidden blocks, text that can hardly be read and broken structure. They do not judge looks,
            faint-but-readable text or whether captions and claims are true: compare the pages yourself.
          </p>
        ) : null}
      </div>
      {edit.checkStatus === "PASSED" && edit.artifactManifestHash ? (
        <ReleaseCard
          siteId={edit.siteId}
          buildVersionId={edit.buildVersionId}
          manifestHash={edit.artifactManifestHash}
          businessName={business?.name ?? ""}
          siteUrl={address?.url ?? null}
          status={release as ReleaseStatus}
        />
      ) : null}
      <div class="card">
        <h2>Compare</h2>
        <div class="toggles">
          {[
            ["/", "Home"],
            ["/about", "About"],
            ["/services", "Services"],
            ["/contact", "Contact"],
          ].map(([path, label]) => (
            <button type="button" class="secondary" onclick={`show('${path}')`}>
              {label}
            </button>
          )) as never}
          <button type="button" class="secondary" onclick="device(false)">
            Desktop width
          </button>
          <button type="button" class="secondary" onclick="device(true)">
            Phone width
          </button>
        </div>
        <div class="compare" id="compare">
          {frame("Original", sourcePreview, "The original no longer has a live preview.")}
          {frame("Edited copy", edit.previewUrl, "No preview yet. Press Check and preview.")}
        </div>
      </div>
      <div class="card">
        <h2>What changed</h2>
        {edit.changedFiles.length === 0 ? <p class="muted">No page or style text changed.</p> : null}
        {before && after
          ? (edit.changedFiles.map((file) => (
              <details class="file">
                <summary>{file}</summary>
                <div class="diff">
                  {diffLines(before[file], after[file]).map((line) => (
                    <div class={line.kind}>
                      {line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  "}
                      {line.text}
                    </div>
                  )) as never}
                </div>
              </details>
            )) as never)
          : null}
      </div>
      <script dangerouslySetInnerHTML={{ __html: COMPARE_SCRIPT }} />
      <script dangerouslySetInnerHTML={{ __html: RELEASE_SCRIPT }} />
    </Layout>
  );
}

function messagePage(c: Ctx, message: string, status: 404 | 409) {
  return c.html(
    <Layout active="sites">
      <div class="card">{message}</div>
    </Layout>,
    status
  );
}

export function registerAdminReviewedEditRoutes(app: Hono<{ Bindings: Env }>): void {
  app.post("/api/admin/sites/:siteId/reviewed-edits", postReviewedEdit);
  app.post("/api/admin/reviewed-edits/:buildId/check", postReviewedEditCheck);
  app.post("/api/admin/sites/:siteId/approve", (c) => releaseAction(c, "approve"));
  app.post("/api/admin/sites/:siteId/publish", (c) => releaseAction(c, "publish"));
  app.post("/api/admin/sites/:siteId/take-offline", (c) => releaseAction(c, "take-offline"));

  app.get("/sites/:siteId/edit/:buildVersionId", async (c) => {
    const denied = await requireCloudflareAccess(c.env, c.req.raw);
    if (denied) return denied;
    try {
      const source = await getEditableSource(c.env, c.req.param("buildVersionId") as string);
      if (source.siteId !== c.req.param("siteId")) return messagePage(c, "Version not found for this site.", 404);
      return await EditorPage(c, source);
    } catch (error) {
      if (!(error instanceof ReviewedEditError)) throw error;
      return messagePage(c, error.message, error.code === "SOURCE_NOT_FOUND" ? 404 : 409);
    }
  });

  app.get("/edits/:buildId", async (c) => {
    const denied = await requireCloudflareAccess(c.env, c.req.raw);
    if (denied) return denied;
    const edit = await getReviewedEdit(c.env, c.req.param("buildId") as string);
    if (!edit) return messagePage(c, "Edited copy not found.", 404);
    return await ComparePage(c, edit);
  });
}
