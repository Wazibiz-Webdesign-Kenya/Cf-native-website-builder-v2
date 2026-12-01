# Plan: Reviewed Edit with an Approve button

Status (2026-12-01): operator chose option A (section 6). Stages 1 and 2 are built.
Release approved by the operator on 2026-12-01; the deployed commit is recorded in the
Worker deployment message.
Stage 0 (usage-limit wait) shipped in the same release.

Stages 3 and 4 (2026-12-01, decision 143): Approve, Publish and Take offline are built
on the edited copy's page. Changes from the plan: the owner-agreed tick is optional,
and leaving it unticked publishes in pitch mode (search engines asked not to list the
address). A dashboard rollback button is not built; Take offline was added instead.

Changes from the plan below, made while building:
- Hours are omitted from the structured data by an assembly option. The Business
  Facts are not changed: they require hours, and "closed" every day would be false.
- A photo swap moves the Accepted Image between slots, so the hero check still works
  and alt text follows the photo.
- The editor shows each file in a text box. The comparison page shows changed lines.
- The desktop contrast check uses the existing "can this be read at all" bar. On live
  Tibz previews it caught the faint About link and a faint Services menu item, but
  NOT the faint home menu. Faint but readable text still needs a person.

Release order: apply migration 0043 BEFORE deploying this code, because the site
review page reads the new table.

## 1. Why

- A preview that needs a few small fixes can only be changed by another AI revision.
  On Tibz (2026-12-01), revision `52e47d99` improved the header but ended with the
  About page body hidden, the hero photo unchanged in the final version, and visual
  score 80 (parent: 88).
- There is no Approve or Publish button. Both are API routes that need an operator
  capability token minted offline.
- Approval requires a Release Ready record, so human judgement cannot release a
  version that misses only the AI visual score.

## 2. What the operator will do

1. On the site review page choose **Edit a copy** on one Build Version.
2. Edit the four pages and `site.css`. Swap a photo by changing its image slot.
3. Press **Check and preview**. The builder creates a new preview and runs the checks.
4. Review the preview on desktop and phone, and see what changed against the source.
5. Press **Approve** (see section 6).
6. Press **Publish**, a separate action. The site then appears at its Site Address.

## 3. Rules that stay the same

- A Build Version is never changed. An approval is pinned to one artifact manifest hash.
- Approval and Publication are separate. Nothing publishes automatically.
- Publication deploys the exact approved files, with no regeneration.
- The AI pipeline, prompts, models and score thresholds are unchanged.
- Automated results are never rewritten. No score is invented or raised.

## 4. Data model

`CONTEXT.md` says human-requested changes start a new Build, not another Build Version.
So a reviewed edit is a **new Build** whose parent is the source Build.

- Reuse build kind `revision`, and mark it in a new table `reviewed_edits`
  (build id, source version id, editor email, changed files, created time).
  This avoids rebuilding the `builds` table to widen its `kind` check.
- Copy the source version's site bundle, blueprint and accepted images. Apply the edits.
- No AI call is needed to build it. It reuses assembly, preflight and preview deploy.
- New table `human_release_records`: version id, manifest hash, reviewer email, reason,
  actual visual score (or "not scored"), overridden findings, time. Immutable by trigger.
- `build_release_records` stays as the record of automated passes only. Approval accepts
  either record. The dashboard labels the second one **Reviewed by a person**, so
  automated pass rates stay accurate.

## 5. Checks

### Must pass, no override
- Existing technical preflight (page structure, links, images, form contract, metadata).
- Existing deterministic bundle and truth checks.
- Existing phone checks: readable text, tap target size.
- **New: hidden content.** In the rendered page, at desktop and phone width, every
  content section with text or images must be visible. Intentional cases (closed menu,
  success and error messages, skip link, carousel items) need an explicit exclusion list.
- **New: desktop header and hero contrast.** The contrast check currently runs on phone only.

Why the first new check is needed: `findHiddenByDefaultRevealRules` looks only at
selectors named like reveal/fade/animate that use `opacity: 0` or `visibility: hidden`.
The Tibz fault was `display: none` on `.botanical-spine`, which it does not examine.

The two new checks apply to reviewed edits first. Adding them to the automated pipeline
changes the generation system, which decision 135 freezes: separate operator decision.

### Advisory, may be overridden with a written reason
- AI visual score and visual findings. If Z.ai is unavailable, the version shows
  "not scored" and the reason must say so.

## 6. The Approve button: a rule change to decide

Today, signing in through Cloudflare Access identifies the operator but does **not**
authorise release. Release also needs a capability token (deliberate design).

| Option | How it works | Trade-off |
|---|---|---|
| **A (recommended)** | Access sign-in, plus typing the site name to confirm | Simple. Anyone who passes the Access policy can release. |
| B | Button also asks for a pasted capability token | Keeps today's rule. Still needs a terminal for every release. |

For option A:
- Confirm the Access policy lists only people allowed to release.
- The request carries the manifest hash shown on screen; reject it if it differs.
- Reject requests whose `Origin` is not the admin host. No such check was found in the
  admin API, so add one for the release routes.
- Record the Access email as approver.
- Publish needs its own confirmation, including a recorded tick:
  "The business owner has agreed to this site being public."
- Keep the token routes unchanged.

## 7. Delivery stages

Each stage is tested and can be released on its own.

| Stage | Contents | Result |
|---|---|---|
| 0 | Commit and deploy the pending usage-limit fix, separately | Unrelated change is out of the way |
| 1 | Hidden content and desktop contrast checks, with tests | The Tibz About fault is caught by a fixed rule |
| 2 | Reviewed Edit: copy, editor, check, preview, compare | Small fixes without AI rewriting |
| 3 | Human release record, Approve button | A person can approve a checked preview |
| 4 | Publish button, address check, rollback button | Site goes live from the dashboard |

## 8. Tests that must exist

- A `display: none` content section blocks; allowed hidden elements do not.
- The source version's files and records are unchanged after an edit.
- A failed fixed check cannot be approved, with or without a reason.
- Approval is refused for a stale manifest hash, a wrong origin, or no Access identity.
- Publish without approval or without the owner tick is refused.
- Published bytes equal approved bytes.
- Automated pass counts exclude human-reviewed releases.
- Existing approval, publication, rollback and retention tests still pass.

Per `AGENTS.md`, finish each stage with tests, typecheck and the security review.
Add a numbered entry to the Final Decision Record for the rule changes in 4 and 6,
and update `CONTEXT.md` (Release Ready, Approval, new term Reviewed Edit).

## 9. Risks and open points

- **A later AI revision may undo hand edits**, because the Builder regenerates files.
  First release: block AI revision from a reviewed-edit Build and explain why.
- **Opening hours.** Assembly also writes hours into the pages' structured data from the
  business facts. Editing page text alone does not remove them. Stage 2 needs an
  explicit "omit unconfirmed hours" choice, recorded as a fact change.
- **Source files.** The retention sweep removes files of disposable versions. Confirm
  `f38cd2ef` version 3 is still complete before relying on it, and protect the source
  of any open edit.
- **Contact form delivery** setup for a first publication is not yet verified.
- **Editing scope.** First release excludes `site.js`, uploading new photos and a
  visual editor. A text editor with a preview is enough for the Tibz fixes.

## 10. First real use: Tibz

Source: `f38cd2ef` version 3. Fix: flower-aisle hero and a different lower photo;
header and hero shading; About enquiry link; gallery on phones; three services;
unsupported wording; hours; spacing, caption lines and the off-centre button;
phone-or-email contact form. Publish only after the owner agrees.
