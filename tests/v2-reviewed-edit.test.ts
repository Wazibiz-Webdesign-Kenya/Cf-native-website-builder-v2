// Reviewed edits (docs/architecture/reviewed-edit-and-approve-plan.md, stages
// 1 and 2): a hand edit is a new Build that leaves its source untouched, is
// judged by fixed checks only, cannot be approved yet, and cannot be silently
// undone by an AI revision. The in-page measurements themselves need a real
// browser and are verified there; these tests cover what is done with them.

import { beforeAll, describe, expect, it, vi } from "vitest";
import { env as providedEnv } from "cloudflare:test";
import { Hono } from "hono";
import type { Env } from "../src/env.d";
import { startSiteGeneration } from "../src/domain/lifecycle";
import { runBuildPipeline } from "../src/domain/build-pipeline";
import {
  createReviewedEdit,
  getEditableSource,
  getReviewedEdit,
  runReviewedEditCheck,
  type RunReviewedEditDeps,
} from "../src/domain/reviewed-edit";
import { getAcceptedImageMap } from "../src/domain/image-pipeline";
import { getBuildStageArtifact } from "../src/domain/stage-artifacts";
import { addSiteNote, generateRevisionFromNotes } from "../src/domain/admin-site-notes";
import { approveBuildVersion } from "../src/domain/publication";
import { buildBusinessJsonLd } from "../src/domain/web-standards";
import { diffLines } from "../src/lib/line-diff";
import { findForbiddenAdditions } from "../src/domain/edit-guard";
import { registerAdminPageRoutes } from "../src/routes/admin-pages";
import { registerAdminReviewedEditRoutes } from "../src/routes/admin-reviewed-edit";
import type { PageCapture } from "../src/domain/qa-evidence";
import type { SiteBundle } from "../src/simple-design/contracts";
import type { BusinessFacts } from "../src/domain/lifecycle-schema";
import { createSimpleScripts, persistSimpleScreenshot, SIMPLE_SCRIPTS_BUSINESS } from "./helpers/simple-scripts";
import { canonicalStructuredFacts } from "./helpers/canonical-facts";
import { createAccessHarness, type AccessHarness } from "./helpers/access-test";

const env = providedEnv as unknown as Env;
const access: AccessHarness = await createAccessHarness("reviewed-edit");

interface Source {
  siteId: string;
  siteGenerationId: string;
  buildId: string;
  buildVersionId: string;
}

let source: Source;

async function releasedSource(screenshotKey: string): Promise<Source> {
  await persistSimpleScreenshot(env, screenshotKey);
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
      reference: { screenshotR2Key: screenshotKey, url: "https://reference.example.com/" },
    },
  });
  const outcome = await runBuildPipeline(env, { siteGenerationId: started.siteGenerationId, deps: createSimpleScripts() });
  expect(outcome.terminal).toBe("RELEASE_READY");
  return {
    siteId: outcome.siteId,
    siteGenerationId: started.siteGenerationId,
    buildId: outcome.buildId,
    buildVersionId: outcome.releaseReadyBuildVersionId!,
  };
}

type Measure = (page: string, width: number) => NonNullable<PageCapture["runtime"]>;

const cleanMeasure: Measure = () => ({
  consoleErrors: [],
  failedRequests: [],
  hiddenContent: { violations: 0, offenders: [] },
  textContrast: { violations: 0, offenders: [] },
});

/** Fake preview + capture: records what would have been deployed. */
function fakeDeps(measure: Measure = cleanMeasure, deployed: Array<Map<string, Uint8Array>> = []): RunReviewedEditDeps {
  const scripts = createSimpleScripts();
  return {
    previewDeployer: async ({ workerName, files }) => {
      deployed.push(files);
      return { previewUrl: `https://${workerName}.wazibizwebsites.workers.dev` };
    },
    qaCapture: (url) => async (spec) =>
      (await scripts.qaCapture!(url)(spec)).map((capture) => ({
        ...capture,
        runtime: measure(capture.page, capture.viewportWidth),
      })),
  };
}

let marker = 0;
async function edited(extra: Partial<Parameters<typeof createReviewedEdit>[1]> = {}) {
  const current = await getEditableSource(env, source.buildVersionId);
  marker += 1;
  return createReviewedEdit(env, {
    siteId: source.siteId,
    sourceBuildVersionId: source.buildVersionId,
    editorEmail: "operator@wazibiz.ke",
    files: { "site.css": `${current.files["site.css"]}\n.reviewed-${marker} { color: #123456; }\n` },
    ...extra,
  });
}

beforeAll(async () => {
  source = await releasedSource("references/simple/reviewed-edit.png");
});

describe("saving a reviewed edit", () => {
  it("makes a new child Build and leaves the source version exactly as it was", async () => {
    const before = await getBuildStageArtifact<SiteBundle>(env, source.buildVersionId, "site_bundle");
    const imagesBefore = await getAcceptedImageMap(env, source.buildVersionId);

    const edit = await edited();

    expect(edit.buildId).not.toBe(source.buildId);
    expect(edit.sourceBuildVersionId).toBe(source.buildVersionId);
    expect(edit.changedFiles).toEqual(["site.css"]);
    expect(edit.checkStatus).toBe("PENDING");
    const build = await env.DB.prepare("SELECT kind, parent_build_id, state FROM builds WHERE id = ?")
      .bind(edit.buildId)
      .first<{ kind: string; parent_build_id: string; state: string }>();
    expect(build).toEqual({ kind: "revision", parent_build_id: source.buildId, state: "HUMAN_REVIEW_REQUIRED" });

    const after = await getBuildStageArtifact<SiteBundle>(env, source.buildVersionId, "site_bundle");
    expect(after!.checksum).toBe(before!.checksum);
    expect(await getAcceptedImageMap(env, source.buildVersionId)).toEqual(imagesBefore);
    const copy = await getBuildStageArtifact<SiteBundle>(env, edit.buildVersionId, "site_bundle");
    expect(copy!.value.sharedCss).toContain(".reviewed-");
    expect(copy!.value.sharedJs).toBe(before!.value.sharedJs);
  });

  it("moves a photo into another slot, with the attempt that describes it", async () => {
    const images = await getAcceptedImageMap(env, source.buildVersionId);
    const [first, second] = [...images.keys()];
    const edit = await createReviewedEdit(env, {
      siteId: source.siteId,
      sourceBuildVersionId: source.buildVersionId,
      editorEmail: "operator@wazibiz.ke",
      photoSlots: { [first]: second, [second]: first },
    });
    const copy = await getAcceptedImageMap(env, edit.buildVersionId);
    expect(copy.get(first)).toEqual(images.get(second));
    expect(copy.get(second)).toEqual(images.get(first));
    expect(copy.size).toBe(images.size);
    expect(edit.photoChanges).toEqual({ [first]: second, [second]: first });
  });

  it("refuses bad input without creating a Build", async () => {
    const files = (await getEditableSource(env, source.buildVersionId)).files;
    const countBuilds = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM builds").first<{ n: number }>())!.n;
    const before = await countBuilds();
    const attempt = (input: Partial<Parameters<typeof createReviewedEdit>[1]>) =>
      createReviewedEdit(env, {
        siteId: source.siteId,
        sourceBuildVersionId: source.buildVersionId,
        editorEmail: "operator@wazibiz.ke",
        ...input,
      });

    // Browser line endings alone are not a change.
    await expect(attempt({ files: { "about.html": files["about.html"].replace(/\n/g, "\r\n") } })).rejects.toMatchObject({
      code: "NOTHING_CHANGED",
    });
    await expect(attempt({ files: { "site.js": "alert(1)" } })).rejects.toMatchObject({ code: "EDIT_INVALID" });
    await expect(attempt({ files: { "about.html": "" } })).rejects.toMatchObject({ code: "EDIT_INVALID" });
    for (const injected of ['<script src="https://x.example/a.js"></script>', '<img src="x" onerror="go()">', '<a href="javascript:go()">x</a>', "<iframe></iframe>"]) {
      await expect(
        attempt({ files: { "about.html": files["about.html"].replace("</body>", `${injected}</body>`) } })
      ).rejects.toMatchObject({ code: "EDIT_INVALID" });
    }
    await expect(attempt({ files: { "site.css": `@import url("https://x.example/a.css");\n${files["site.css"]}` } })).rejects.toMatchObject({
      code: "EDIT_INVALID",
    });
    await expect(attempt({ photoSlots: { "no-such-slot": "also-none" } })).rejects.toMatchObject({ code: "EDIT_INVALID" });
    await expect(attempt({ siteId: "another-site", omitOpeningHours: true })).rejects.toMatchObject({ code: "SOURCE_NOT_FOUND" });
    expect(await countBuilds()).toBe(before);
  });
});

describe("what an edit may not add", () => {
  const base =
    '<!doctype html><head><script src="site.js" defer></script></head><body><a href="/about">About</a><p>x</p></body>';
  const refused = async (after: string) => (await findForbiddenAdditions("about.html", base, after)).length > 0;
  const add = (markup: string) => base.replace("<p>x</p>", markup);

  it.each([
    ["the existing script repointed to another site", base.replace('src="site.js"', 'src="https://evil.example/a.js"')],
    ["code put inside the existing script tag", base.replace("></script>", ">steal()</script>")],
    ["a second copy of the existing script", add('<script src="site.js" defer></script>')],
    ["a handler after a quoted > character", add('<img alt=">" src="x" onerror="go()">')],
    ["a handler after a stray quote", add('<p data-a=b"><img src=x onerror=go()>')],
    ["a handler with no space before it", add("<svg/onload=go()>")],
    ["an entity-encoded javascript address", add('<a href="&#106;avascript:go()">x</a>')],
    ["a javascript address split by a tab", add('<a href="java&#9;script:go()">x</a>')],
    ["a javascript address with a named colon", add('<a href="javascript&colon;go()">x</a>')],
    ["an HTML data address", add('<a href="data:text/html,<b>x</b>">x</a>')],
    ["a form button with a javascript target", add('<button formaction="JavaScript:go()">x</button>')],
    ["an animation that rewrites a link", add('<svg><a><animate attributeName="href" values="x"/></a></svg>')],
    ["a frame", add("<iframe src=/about></iframe>")],
    ["a base address", add('<base href="https://evil.example/">')],
    ["a refresh redirect", add('<meta http-equiv="refresh" content="0;url=https://evil.example/">')],
  ])("refuses %s", async (_name, after) => {
    expect(await refused(after)).toBe(true);
  });

  it("allows ordinary text and markup changes, and removing a script", async () => {
    expect(await refused(add('<p class="note">Open lawn &amp; trees</p><a href="https://wa.me/254700000000">Chat</a>'))).toBe(false);
    expect(await refused(base.replace('<script src="site.js" defer></script>', ""))).toBe(false);
    expect(await refused(add("<!-- <script>commented out</script> --><p>We write about javascript: the basics</p>"))).toBe(false);
  });

  it("refuses new remote styles, including a swapped address", async () => {
    const css = '.a { background: url("https://one.example/a.png"); }';
    const check = async (after: string) => (await findForbiddenAdditions("site.css", css, after)).length > 0;
    expect(await check(css.replace("one.example", "two.example"))).toBe(true);
    expect(await check('@import "https://two.example/a.css";\n' + css)).toBe(true);
    expect(await check(css + " .b { color: red; }")).toBe(false);
  });
});

describe("Check and preview", () => {
  it("passes a clean edit, which is still not Release Ready and cannot be approved", async () => {
    const edit = await edited();
    const checked = await runReviewedEditCheck(env, edit.buildId, fakeDeps());
    expect(checked.report?.blockers).toEqual([]);
    expect(checked.checkStatus).toBe("PASSED");
    expect(checked.previewUrl).toContain("wazibizwebsites.workers.dev");
    expect(checked.artifactManifestHash).toBeTruthy();
    const build = await env.DB.prepare("SELECT state FROM builds WHERE id = ?").bind(edit.buildId).first<{ state: string }>();
    expect(build?.state).toBe("HUMAN_REVIEW_REQUIRED");
    await expect(
      approveBuildVersion(env, { buildId: edit.buildId, buildVersionId: edit.buildVersionId })
    ).rejects.toMatchObject({ code: "NOT_RELEASE_READY" });
    // A finished verdict is returned as it is, without running again.
    const deployed: Array<Map<string, Uint8Array>> = [];
    expect((await runReviewedEditCheck(env, edit.buildId, fakeDeps(cleanMeasure, deployed))).checkStatus).toBe("PASSED");
    expect(deployed).toHaveLength(0);
  });

  it("blocks hidden content and desktop text that cannot be read", async () => {
    const edit = await edited();
    const checked = await runReviewedEditCheck(
      env,
      edit.buildId,
      fakeDeps((page, width) => ({
        ...cleanMeasure(page, width),
        ...(page === "about"
          ? { hiddenContent: { violations: 3, offenders: ['section#theSetting "A quiet corner" (display: none)'] } }
          : {}),
        ...(page === "services" && width > 500
          ? { textContrast: { violations: 1, offenders: ['"Contact" (contrast 1.2:1)'] } }
          : {}),
      }))
    );
    expect(checked.checkStatus).toBe("BLOCKED");
    const ids = checked.report!.blockers.map((b) => b.id);
    expect(ids).toContain("HIDDEN_CONTENT");
    expect(ids).toContain("TEXT_UNREADABLE_ON_DESKTOP");
    expect(ids).not.toContain("TEXT_UNREADABLE_ON_MOBILE");
    // The verdict is final in the database too.
    await expect(
      env.DB.prepare("UPDATE reviewed_edits SET check_status = 'PASSED' WHERE build_id = ?").bind(edit.buildId).run()
    ).rejects.toThrow(/REVIEWED_EDIT_VERDICT_FINAL/);
  });

  it("treats a measurement that did not run as a block, never a pass", async () => {
    const edit = await edited();
    const checked = await runReviewedEditCheck(env, edit.buildId, fakeDeps(() => ({ consoleErrors: [], failedRequests: [] })));
    expect(checked.checkStatus).toBe("BLOCKED");
    expect(checked.report!.blockers.some((b) => b.id === "CHECK_NOT_RUN")).toBe(true);
  });

  it("blocks a broken page through the existing preflight, with no preview", async () => {
    const current = await getEditableSource(env, source.buildVersionId);
    const edit = await edited({ files: { "contact.html": current.files["contact.html"].replace(/<form\b[\s\S]*?<\/form>/i, "") } });
    const deployed: Array<Map<string, Uint8Array>> = [];
    const checked = await runReviewedEditCheck(env, edit.buildId, fakeDeps(cleanMeasure, deployed));
    expect(checked.checkStatus).toBe("BLOCKED");
    expect(checked.report!.blockers.map((b) => b.id)).toContain("FORM_CONTRACT_FAILURE");
    expect(checked.previewUrl).toBeNull();
    expect(deployed).toHaveLength(0);
  });

  it("records a failed run as ERROR and can be run again", async () => {
    const edit = await edited();
    const failed = await runReviewedEditCheck(env, edit.buildId, {
      ...fakeDeps(),
      previewDeployer: async () => {
        throw new Error("deploy unavailable");
      },
    });
    expect(failed.checkStatus).toBe("ERROR");
    expect(failed.report!.blockers[0].detail).toContain("deploy unavailable");
    expect((await runReviewedEditCheck(env, edit.buildId, fakeDeps())).checkStatus).toBe("PASSED");
  });

  it("refuses a second check while one is running", async () => {
    const edit = await edited();
    await env.DB.prepare("UPDATE reviewed_edits SET check_status = 'RUNNING', check_updated_at = ? WHERE build_id = ?")
      .bind(new Date().toISOString(), edit.buildId)
      .run();
    await expect(runReviewedEditCheck(env, edit.buildId, fakeDeps())).rejects.toMatchObject({ code: "CHECK_ALREADY_RUNNING" });
    await env.DB.prepare("UPDATE reviewed_edits SET check_updated_at = '2026-01-01T00:00:00.000Z' WHERE build_id = ?")
      .bind(edit.buildId)
      .run();
    expect((await runReviewedEditCheck(env, edit.buildId, fakeDeps())).checkStatus).toBe("PASSED");
  });
});

describe("what an edit protects", () => {
  it("blocks an AI revision while the newest build is a hand edit", async () => {
    const edit = await edited();
    await addSiteNote(env, source.siteId, "Make the headings larger.");
    const startsWorkflow = vi.fn(async () => "never");
    await expect(generateRevisionFromNotes(env, { siteId: source.siteId, startsWorkflow })).rejects.toMatchObject({
      code: "REVISION_INVALID",
    });
    expect(startsWorkflow).not.toHaveBeenCalled();
    expect((await getReviewedEdit(env, edit.buildId))!.checkStatus).toBe("PENDING");
  });

  it("can leave opening hours out of the structured data without changing the facts", () => {
    const facts = {
      businessName: "Garden Co",
      contactEmail: "a@garden.example",
      city: "Ngong",
      ...canonicalStructuredFacts(),
    } as BusinessFacts;
    const pages = ["<p>Garden Co, Ngong</p>"];
    expect(buildBusinessJsonLd(facts, { siteUrl: null, pages })).toHaveProperty("openingHoursSpecification");
    expect(buildBusinessJsonLd(facts, { siteUrl: null, pages, omitOpeningHours: true })).not.toHaveProperty(
      "openingHoursSpecification"
    );
    expect(facts.businessHours).toBeDefined();
  });
});

describe("admin routes", () => {
  const runtime = () => ({ ...env, ...access.envVars }) as Env;
  const app = () => {
    const hono = new Hono<{ Bindings: Env }>();
    registerAdminPageRoutes(hono);
    registerAdminReviewedEditRoutes(hono);
    return hono;
  };
  const host = "https://admin.example.com";

  it("require a verified sign-in and refuse requests from another website", async () => {
    access.stubFetch();
    const url = `${host}/api/admin/sites/${source.siteId}/reviewed-edits`;
    const body = JSON.stringify({ sourceBuildVersionId: source.buildVersionId, omitOpeningHours: true });
    const post = async (headers: Record<string, string>) =>
      (await app().request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body }, runtime())).status;

    expect(await post({ Origin: host })).toBe(401);
    const signedIn = await access.validHeaders();
    expect(await post(signedIn)).toBe(403);
    expect(await post({ ...signedIn, Origin: "https://evil.example" })).toBe(403);
    expect(await post({ ...signedIn, Origin: host })).toBe(201);
    const check = await app().request(`${host}/api/admin/reviewed-edits/unknown/check`, { method: "POST", headers: signedIn }, runtime());
    expect(check.status).toBe(403);
    expect((await app().request(`${host}/sites/${source.siteId}/edit/${source.buildVersionId}`, {}, runtime())).status).toBe(401);
  });

  it("render the editor, the comparison and the edit links", async () => {
    access.stubFetch();
    const headers = await access.validHeaders();
    const current = await getEditableSource(env, source.buildVersionId);
    const edit = await edited({
      files: { "about.html": current.files["about.html"].replace("</body>", "<p>A </textarea><b>hand</b> line</p></body>") },
    });
    await runReviewedEditCheck(env, edit.buildId, fakeDeps());
    const get = async (path: string) => {
      const response = await app().request(`${host}${path}`, { headers }, runtime());
      expect(response.status).toBe(200);
      return response.text();
    };

    const editor = await get(`/sites/${source.siteId}/edit/${edit.buildVersionId}`);
    expect(editor).toContain('data-file="about.html"');
    // File text is escaped: it cannot close its own textarea.
    expect(editor).toContain("A &lt;/textarea&gt;");
    expect(editor).not.toContain('data-file="site.js"');

    const compare = await get(`/edits/${edit.buildId}`);
    expect(compare).toContain("What changed");
    expect(compare).toContain("Not approved");
    expect(compare).not.toMatch(/onclick="(approve|publish)/i);

    const review = await get(`/sites/${source.siteId}`);
    expect(review).toContain(`/sites/${source.siteId}/edit/${source.buildVersionId}`);
    expect(review).toContain(`/edits/${edit.buildId}`);
  });
});

describe("diffLines", () => {
  it("shows changed lines with a little context", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g"].join("\n");
    const after = ["a", "b", "c", "D", "e", "f", "g"].join("\r\n");
    expect(diffLines(before, after)).toEqual([
      { kind: "same", text: "b" },
      { kind: "same", text: "c" },
      { kind: "removed", text: "d" },
      { kind: "added", text: "D" },
      { kind: "same", text: "e" },
      { kind: "same", text: "f" },
      { kind: "skipped", text: "…" },
    ]);
    expect(diffLines(before, before)).toEqual([]);
  });
});
