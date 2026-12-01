# Security Sign-Off: Reviewed Edit (stages 1 and 2) and usage-limit wait

**Date:** 2026-12-01
**Scope:** Changes on top of `50cd4c6`: reviewed-edit domain, guard, routes and pages;
migration `0043_v2_reviewed_edits.sql`; hidden-content and contrast capture;
structured-data hours option; Z.ai usage-limit wait.
**Reviewer:** AI-assisted pass by the same assistant that wrote the code, using the
built-in security review method. `/morabeza-cso` was not available on this machine.
This is not an independent or external audit.

## Findings

### F1: The "no new script" rule could be bypassed (Medium, FIXED before release)
The first version counted text-pattern matches. Five reproduced bypasses: repointing
the existing script tag, adding code inside it, a handler after a quoted `>`, and two
entity or tab encoded `javascript:` addresses. Only a signed-in operator could use it,
but published Sites share the parent domain `wazibiz.co.ke` with the admin host.
**Fix:** `src/domain/edit-guard.ts` reads HTML with `HTMLRewriter` and requires every
script-capable item in the edited file to exist exactly in the source. 15 refusal cases
and the allowed cases are tested.

Limit: this is a guard against bringing in script, not a sanitizer for hostile authors.
The editor is a trusted operator. Remote CSS detection does not decode CSS escapes.

## Verified properties
- All four new routes require a verified Cloudflare Access assertion. The two POST
  routes also require a matching `Origin` (tested: missing, foreign, correct).
- All new SQL uses bound parameters.
- Editable file names come from a fixed list. Photo changes accept only slots already in
  the source's accepted images. No R2 key or Worker name is built from request input.
- Page text, file contents, findings and diff lines are rendered as escaped JSX
  children. Inline scripts are static strings. Textarea escaping is tested.
- Preview frames are cross-origin and now sandboxed without top navigation.
- A reviewed edit has no release record, so Approval refuses it (tested). No approval
  or publication route was added.
- Check verdicts and edit provenance are protected by database triggers.
- The editor email is read from the same assertion the guard verified.
- Usage-limit wait: no new input surface. The truncated provider message stored in the
  build history is rendered escaped.

## Follow-up outside this change (existing behaviour, not fixed here)
The older admin POST routes (`/api/admin/intake-drafts/...`, notes, generate revision)
rely on the Access assertion and do not check `Origin`. Published Sites on
`*.wazibiz.co.ke` are same-site with the admin host. Add `requireSameOrigin` to them
**before stage 3 or 4**, and certainly before publishing Sites that carry any script
not produced by this platform.

## Verdict
SECURITY OK WITH FOLLOW-UP. No unresolved High or Medium finding introduced by this change.
