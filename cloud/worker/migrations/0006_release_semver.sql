ALTER TABLE release ADD COLUMN version_valid INTEGER NOT NULL DEFAULT 0 CHECK (version_valid IN (0, 1));
ALTER TABLE release ADD COLUMN version_precedence TEXT;

CREATE INDEX IF NOT EXISTS idx_release_semver_lookup
  ON release(channel, platform, arch, version_valid, version_precedence DESC, published_at DESC, id DESC);
