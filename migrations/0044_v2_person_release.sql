-- Release by a person (docs/architecture/reviewed-edit-and-approve-plan.md,
-- stages 3 and 4).
--
-- A reviewed edit that passed the fixed checks may be released by a person.
-- This record is kept APART from build_release_records, which stays the record
-- of automated passes only: no score is invented and automated pass counts are
-- not changed. It is pinned to one manifest hash and never changes.
CREATE TABLE human_release_records (
  build_version_id TEXT PRIMARY KEY REFERENCES build_versions(id),
  build_id TEXT NOT NULL REFERENCES builds(id),
  site_id TEXT NOT NULL REFERENCES site_identities(id),
  artifact_manifest_hash TEXT NOT NULL,
  reviewer_email TEXT NOT NULL,
  reason TEXT NOT NULL,
  -- NULL means "not scored by AI".
  visual_score INTEGER,
  created_at TEXT NOT NULL
);

CREATE TRIGGER human_release_records_no_update BEFORE UPDATE ON human_release_records
BEGIN
  SELECT RAISE(ABORT, 'HUMAN_RELEASE_RECORD_IMMUTABLE');
END;

CREATE TRIGGER human_release_records_no_delete BEFORE DELETE ON human_release_records
BEGIN
  SELECT RAISE(ABORT, 'HUMAN_RELEASE_RECORD_IMMUTABLE');
END;

-- Whether search engines may list a Site's stable address. A Site with no row
-- behaves exactly as before. HIDDEN is "pitch mode": the owner has not agreed.
CREATE TABLE site_listing (
  site_id TEXT PRIMARY KEY REFERENCES site_identities(id),
  search_listing TEXT NOT NULL CHECK (search_listing IN ('HIDDEN', 'ALLOWED')),
  set_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
