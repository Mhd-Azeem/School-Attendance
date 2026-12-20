-- Reserve monotonically increasing teacher usernames; keep invitation records after activation/revocation.
CREATE TABLE teacher_id_sequence (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  last_number INTEGER NOT NULL CHECK(last_number BETWEEN 0 AND 999999999)
);
INSERT INTO teacher_id_sequence(singleton,last_number)
SELECT 1, COALESCE(MAX(CAST(substr(username,4) AS INTEGER)),0)
FROM users
WHERE upper(substr(username,1,3))='TCH'
  AND length(username)>3 AND substr(username,4) NOT GLOB '*[^0-9]*';
CREATE TABLE teacher_invitations (
  username TEXT PRIMARY KEY COLLATE NOCASE,
  sequence_number INTEGER NOT NULL UNIQUE,
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by TEXT NOT NULL,
  activated_at TEXT,
  activated_user_id TEXT UNIQUE,
  revoked_at TEXT
);
CREATE INDEX teacher_invitations_sequence_idx ON teacher_invitations(sequence_number DESC);
