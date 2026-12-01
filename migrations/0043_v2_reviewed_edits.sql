-- Reviewed edits (docs/architecture/reviewed-edit-and-approve-plan.md, stage 2).
-- A person's hand edit of one Build Version. It is its own Build (kind
-- 'revision', parent = the source Build), so the source version is never
-- changed. This table marks that Build as hand-made and records what was
-- changed and what the fixed checks said. Provenance columns are write-once;
-- only the check columns move.
CREATE TABLE reviewed_edits (
  build_id TEXT PRIMARY KEY REFERENCES builds(id),
  build_version_id TEXT NOT NULL UNIQUE REFERENCES build_versions(id),
  site_id TEXT NOT NULL REFERENCES site_identities(id),
  source_build_id TEXT NOT NULL REFERENCES builds(id),
  source_build_version_id TEXT NOT NULL REFERENCES build_versions(id),
  editor_email TEXT NOT NULL,
  changed_files_json TEXT NOT NULL,
  photo_changes_json TEXT NOT NULL,
  omit_opening_hours INTEGER NOT NULL CHECK (omit_opening_hours IN (0, 1)),
  created_at TEXT NOT NULL,
  check_status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (check_status IN ('PENDING', 'RUNNING', 'PASSED', 'BLOCKED', 'ERROR')),
  report_json TEXT,
  preview_url TEXT,
  artifact_manifest_hash TEXT,
  check_updated_at TEXT
);

CREATE INDEX idx_reviewed_edits_site ON reviewed_edits(site_id, created_at);

CREATE TRIGGER reviewed_edits_provenance_immutable
BEFORE UPDATE OF build_id, build_version_id, site_id, source_build_id, source_build_version_id,
  editor_email, changed_files_json, photo_changes_json, omit_opening_hours, created_at ON reviewed_edits
BEGIN
  SELECT RAISE(ABORT, 'REVIEWED_EDIT_PROVENANCE_IMMUTABLE');
END;

-- A finished verdict is final: a different result needs a new edit.
CREATE TRIGGER reviewed_edits_verdict_final
BEFORE UPDATE ON reviewed_edits
WHEN OLD.check_status IN ('PASSED', 'BLOCKED')
BEGIN
  SELECT RAISE(ABORT, 'REVIEWED_EDIT_VERDICT_FINAL');
END;

CREATE TRIGGER reviewed_edits_no_delete BEFORE DELETE ON reviewed_edits
BEGIN
  SELECT RAISE(ABORT, 'REVIEWED_EDIT_IMMUTABLE');
END;
