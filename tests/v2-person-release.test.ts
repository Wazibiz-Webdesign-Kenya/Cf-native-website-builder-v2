// Approve, Publish and Take offline by a person (reviewed-edit plan, stages 3
// and 4): only a checked hand edit or an automated release can be approved,
// nothing publishes by itself, a pitch is never listable, and the gateway
// serves exactly what publication state says.

import { beforeAll, describe, expect, it, vi } from "vitest";
import { env as providedEnv } from "cloudflare:test";
import { Hono } from "hono";
import type { Env } from "../src/env.d";
import worker from "../src/index";
import { startSiteGeneration } from "../src/domain/lifecycle";
import { runBuildPipeline } from "../src/domain/build-pipeline";
import { createReviewedEdit, getEditableSource, runReviewedEditCheck, type ReviewedEdit } from "../src/domain/reviewed-edit";
import { approveByPerson, getReleaseStatus, publishByPerson, takeSiteOffline } from "../src/domain/person-release";
import { handleSiteGatewayRequest } from "../src/site-gateway/gateway";
import { getSiteAddress } from "../src/domain/site-address";
import { registerAdminReviewedEditRoutes } from "../src/routes/admin-reviewed-edit";
import type { PublicationDeployer } from "../src/domain/publication";
import { createSimpleScripts, persistSimpleScreenshot, SIMPLE_SCRIPTS_BUSINESS } from "./helpers/simple-scripts";
import { canonicalStructuredFacts } from "./helpers/canonical-facts";
import { createAccessHarness, type AccessHarness } from "./helpers/access-test";

const env = providedEnv as unknown as Env;
const access: AccessHarness = await createAccessHarness("person-release");
const REVIEWER = "operator@wazibiz.ke";

let siteId = "";
let releasedVersionId = "";

beforeAll(async () => {
  const key = "references/simple/person-release.png";
  await persistSimpleScreenshot(env, key);
  const started = await startSiteGeneration(env, {
    payload: {
      buildMode: "REFERENCE_BOUND",
      facts: {
        businessName: SIMPLE_SCRIPTS_BUSINESS,
        contactEmail: "ops@rankforge.example",
        businessType: "SEO agency",
        businessDescription: "An SEO agency in Nairobi helping Kenyan businesses grow.",
        ...canonicalStructuredFacts(),
      },
      reference: { screenshotR2Key: key, url: "https://reference.example.com/" },
    },
  });
  const outcome = await runBuildPipeline(env, { siteGenerationId: started.siteGenerationId, deps: createSimpleScripts() });
  expect(outcome.terminal).toBe("RELEASE_READY");
  siteId = outcome.siteId;
  releasedVersionId = outcome.releaseReadyBuildVersionId!;
});

let marker = 0;
async function checkedEdit(options: { hidden?: boolean } = {}): Promise<ReviewedEdit> {
  const source = await getEditableSource(env, releasedVersionId);
  marker += 1;
  const edit = await createReviewedEdit(env, {
    siteId,
    sourceBuildVersionId: releasedVersionId,
    editorEmail: REVIEWER,
    files: { "site.css": `${source.files["site.css"]}\n.release-${marker} { color: #123456; }\n` },
  });
  const scripts = createSimpleScripts();
  return runReviewedEditCheck(env, edit.buildId, {
    previewDeployer: async ({ workerName }) => ({ previewUrl: `https://${workerName}.wazibizwebsites.workers.dev` }),
    qaCapture: (url) => async (spec) =>
      (await scripts.qaCapture!(url)(spec)).map((capture) => ({
        ...capture,
        runtime: {
          consoleErrors: [],
          failedRequests: [],
          hiddenContent: options.hidden ? { violations: 1, offenders: ["section (display: none)"] } : { violations: 0, offenders: [] },
          textContrast: { violations: 0, offenders: [] },
        },
      })),
  });
}

const deployer: PublicationDeployer = async ({ workerName }) => ({
  publishedUrl: `https://${workerName}.wazibizwebsites.workers.dev`,
});

const act = (edit: ReviewedEdit, extra: Record<string, unknown> = {}) => ({
  siteId,
  buildVersionId: edit.buildVersionId,
  artifactManifestHash: edit.artifactManifestHash!,
  typedName: SIMPLE_SCRIPTS_BUSINESS,
  reason: "I compared every page and I am satisfied.",
  reviewerEmail: REVIEWER,
  ...extra,
});

async function visit(): Promise<{ status: number; robots: string | null }> {
  const address = (await getSiteAddress(env, siteId))!;
  const response = await handleSiteGatewayRequest(
    {
      DB: env.DB,
      SITES_BASE_DOMAIN: env.SITES_BASE_DOMAIN,
      PUBLISHED_ORIGIN_SUFFIX: env.PUBLISHED_ORIGIN_SUFFIX,
    },
    new Request(`https://${address.host}/`),
    (async () => new Response("<h1>site</h1>", { status: 200 })) as unknown as typeof fetch
  );
  return { status: response.status, robots: response.headers.get("x-robots-tag") };
}

describe("Approve", () => {
  it("refuses a blocked copy, a wrong name, a stale preview and a missing reason", async () => {
    const blocked = await checkedEdit({ hidden: true });
    expect(blocked.checkStatus).toBe("BLOCKED");
    await expect(approveByPerson(env, act(blocked))).rejects.toMatchObject({ code: "NOT_RELEASABLE" });

    const edit = await checkedEdit();
    expect(edit.checkStatus).toBe("PASSED");
    await expect(approveByPerson(env, act(edit, { typedName: "Another Business" }))).rejects.toMatchObject({
      code: "CONFIRMATION_MISMATCH",
    });
    await expect(approveByPerson(env, act(edit, { artifactManifestHash: "stale" }))).rejects.toMatchObject({
      code: "PREVIEW_CHANGED",
    });
    await expect(approveByPerson(env, act(edit, { reason: "ok" }))).rejects.toMatchObject({ code: "REASON_REQUIRED" });
    await expect(approveByPerson(env, act(edit, { siteId: "another" }))).rejects.toMatchObject({ code: "VERSION_NOT_FOUND" });
    expect((await getReleaseStatus(env, siteId, edit.buildVersionId)).approval).toBeNull();
    await expect(publishByPerson(env, { ...act(edit), ownerAgreed: true, deployer })).rejects.toMatchObject({
      code: "NOT_APPROVED",
    });
  });

  it("records the person separately, invents no score, and publishes nothing", async () => {
    const edit = await checkedEdit();
    await approveByPerson(env, act(edit));
    const record = await env.DB.prepare("SELECT reviewer_email, visual_score FROM human_release_records WHERE build_version_id = ?")
      .bind(edit.buildVersionId)
      .first<{ reviewer_email: string; visual_score: number | null }>();
    expect(record).toEqual({ reviewer_email: REVIEWER, visual_score: null });
    const automated = await env.DB.prepare("SELECT 1 AS x FROM build_release_records WHERE build_version_id = ?")
      .bind(edit.buildVersionId)
      .first();
    expect(automated).toBeNull();
    const status = await getReleaseStatus(env, siteId, edit.buildVersionId);
    expect(status.approval?.approvedBy).toBe(REVIEWER);
    expect(status.live).toBe(false);
    await expect(
      env.DB.prepare("UPDATE human_release_records SET reason = 'x' WHERE build_version_id = ?").bind(edit.buildVersionId).run()
    ).rejects.toThrow(/HUMAN_RELEASE_RECORD_IMMUTABLE/);
    await expect(approveByPerson(env, act(edit))).rejects.toMatchObject({ code: "ALREADY_APPROVED" });
  });
});

describe("Publish and Take offline", () => {
  it("goes live in pitch mode, can allow search engines, comes offline and can be published again", async () => {
    const edit = await checkedEdit();
    await approveByPerson(env, act(edit));

    const first = await publishByPerson(env, { ...act(edit), ownerAgreed: false, deployer });
    expect(first.siteUrl).toBe((await getSiteAddress(env, siteId))!.url);
    expect(await visit()).toEqual({ status: 200, robots: "noindex, nofollow" });

    const allowed = await publishByPerson(env, { ...act(edit), ownerAgreed: true, deployer });
    expect(allowed.alreadyPublished).toBe(true);
    expect(await visit()).toEqual({ status: 200, robots: null });

    await expect(takeSiteOffline(env, { siteId, typedName: "wrong", reviewerEmail: REVIEWER })).rejects.toMatchObject({
      code: "CONFIRMATION_MISMATCH",
    });
    await takeSiteOffline(env, { siteId, typedName: ` ${SIMPLE_SCRIPTS_BUSINESS.toUpperCase()} `, reviewerEmail: REVIEWER });
    expect((await visit()).status).toBe(404);
    await expect(takeSiteOffline(env, { siteId, typedName: SIMPLE_SCRIPTS_BUSINESS, reviewerEmail: REVIEWER })).rejects.toMatchObject({
      code: "NOT_PUBLISHED",
    });

    const again = await publishByPerson(env, { ...act(edit), ownerAgreed: false, deployer });
    expect(again.alreadyPublished).toBe(false);
    expect(await visit()).toEqual({ status: 200, robots: "noindex, nofollow" });
  });
});

describe("the dashboard's release controls", () => {
  const host = "https://admin.example.com";
  const runtime = () => ({ ...env, ...access.envVars }) as Env;

  it("shows Approve, then Publish, and every release route needs sign-in and the same origin", async () => {
    access.stubFetch();
    const headers = await access.validHeaders();
    const edit = await checkedEdit();
    const app = new Hono<{ Bindings: Env }>();
    registerAdminReviewedEditRoutes(app);
    const page = async () => (await app.request(`${host}/edits/${edit.buildId}`, { headers }, runtime())).text();

    let html = await page();
    expect(html).toContain('id="approve-btn"');
    expect(html).not.toContain('id="publish-btn"');

    const post = (action: string, extra: Record<string, string>, body: unknown) =>
      app.request(
        `${host}/api/admin/sites/${siteId}/${action}`,
        { method: "POST", headers: { "content-type": "application/json", ...extra }, body: JSON.stringify(body) },
        runtime()
      );
    for (const action of ["approve", "publish", "take-offline"]) {
      expect((await post(action, { Origin: host }, {})).status).toBe(401);
      expect((await post(action, { ...headers, Origin: "https://pitch.example" }, {})).status).toBe(403);
    }
    const approved = await post("approve", { ...headers, Origin: host }, act(edit));
    expect(approved.status).toBe(200);

    html = await page();
    expect(html).toContain('id="publish-btn"');
    expect(html).not.toContain('id="approve-btn"');
    expect(html).toContain("pitch mode");
  });

  it("makes the deployed app refuse every admin API change sent from another website", async () => {
    vi.unstubAllGlobals();
    const paths = [
      "/api/admin/intake-drafts/x/validate-and-generate",
      "/api/admin/intake-drafts/x/regenerate",
      `/api/admin/sites/${siteId}/notes`,
      `/api/admin/sites/${siteId}/generate-revision`,
    ];
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    for (const path of paths) {
      for (const origin of [undefined, "https://some-site.wazibiz.co.ke"]) {
        const response = await worker.fetch!(
          new Request(`${host}${path}`, { method: "POST", ...(origin ? { headers: { Origin: origin } } : {}) }) as never,
          runtime(),
          ctx
        );
        expect(response.status).toBe(403);
      }
      // The same origin passes this layer and meets the sign-in check.
      const own = await worker.fetch!(
        new Request(`${host}${path}`, { method: "POST", headers: { Origin: host } }) as never,
        runtime(),
        ctx
      );
      expect(own.status).toBe(401);
    }
  });
});
