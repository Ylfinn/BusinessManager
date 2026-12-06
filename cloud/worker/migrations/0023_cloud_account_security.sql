-- Optional for existing accounts; new registrations require a security question.
-- Password changes never reinterpret the independent security-answer salt.
ALTER TABLE account ADD COLUMN security_question TEXT;
ALTER TABLE account ADD COLUMN security_answer_hash TEXT;
ALTER TABLE account ADD COLUMN security_salt TEXT;
-- A code issued through a security answer cannot escalate into an MFA reset.
-- Existing, initial-registration and seller-issued codes retain their prior authority.
ALTER TABLE account ADD COLUMN recovery_mfa_reset_allowed INTEGER NOT NULL DEFAULT 1 CHECK (recovery_mfa_reset_allowed IN (0, 1));
ALTER TABLE auth_challenge ADD COLUMN auth_revision TEXT NOT NULL DEFAULT '';
