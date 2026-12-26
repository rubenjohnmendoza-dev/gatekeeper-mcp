CREATE TABLE exceptions (
  tenant_id           TEXT NOT NULL,
  id                  TEXT NOT NULL,
  shipment_ref        TEXT NOT NULL,
  description         TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('open', 'pending_approval', 'resolved')),
  pending_approval_id TEXT,
  created_at          TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id),
  CHECK ((status = 'pending_approval') = (pending_approval_id IS NOT NULL))
) STRICT;

CREATE TABLE approvals (
  tenant_id       TEXT NOT NULL,
  id              TEXT NOT NULL,
  exception_id    TEXT NOT NULL,
  resolution      TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  proposed_by     TEXT NOT NULL,
  proposal_reason TEXT NOT NULL,
  proposed_at     TEXT NOT NULL,
  decided_by      TEXT,
  decision_reason TEXT,
  decided_at      TEXT,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, exception_id) REFERENCES exceptions (tenant_id, id),
  -- Maker-checker, repeated here so that a bug in the code cannot save a self-approval.
  CHECK (decided_by IS NULL OR decided_by <> proposed_by),
  CHECK ((status = 'pending') = (decided_by IS NULL))
) STRICT;

CREATE UNIQUE INDEX one_pending_approval ON approvals (tenant_id, exception_id)
  WHERE status = 'pending';

-- The key allows one confirmation per approver and approval, so a new one replaces the old.
CREATE TABLE confirmations (
  tenant_id   TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  approver_id TEXT NOT NULL,
  token_hash  TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  decision    TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
  issued_at   TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  used_at     TEXT,
  PRIMARY KEY (tenant_id, approval_id, approver_id),
  FOREIGN KEY (tenant_id, approval_id) REFERENCES approvals (tenant_id, id)
) STRICT;

CREATE TABLE audit_log (
  tenant_id    TEXT NOT NULL,
  seq          INTEGER NOT NULL CHECK (seq >= 1),
  actor        TEXT NOT NULL,
  actor_role   TEXT NOT NULL,
  action       TEXT NOT NULL,
  target_type  TEXT NOT NULL,
  target_id    TEXT NOT NULL,
  payload      TEXT NOT NULL,
  payload_hash TEXT NOT NULL CHECK (length(payload_hash) = 64),
  prev_hash    TEXT NOT NULL CHECK (length(prev_hash) = 64),
  hash         TEXT NOT NULL CHECK (length(hash) = 64),
  created_at   TEXT NOT NULL,
  PRIMARY KEY (tenant_id, seq),
  -- One event can follow another, so a chain cannot fork. The tenant is part of the key
  -- because every tenant's first event has the same genesis prev_hash.
  UNIQUE (tenant_id, prev_hash)
) STRICT;

-- The newest event of each chain, kept apart from the events so that deleting them shows.
CREATE TABLE audit_head (
  tenant_id TEXT PRIMARY KEY NOT NULL,
  seq       INTEGER NOT NULL,
  hash      TEXT NOT NULL
) STRICT;

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

-- Compare: a new event must follow the recorded head. This also stops INSERT OR REPLACE,
-- which removes the old row without firing the delete trigger.
CREATE TRIGGER audit_log_extends_head BEFORE INSERT ON audit_log
WHEN NEW.seq <> 1 + COALESCE((SELECT seq FROM audit_head WHERE tenant_id = NEW.tenant_id), 0)
  OR NEW.prev_hash <> COALESCE(
    (SELECT hash FROM audit_head WHERE tenant_id = NEW.tenant_id),
    '0000000000000000000000000000000000000000000000000000000000000000'
  )
BEGIN
  SELECT RAISE(ABORT, 'audit_chain_conflict');
END;

-- And swap: the head moves in the same transaction as the event.
CREATE TRIGGER audit_log_moves_head AFTER INSERT ON audit_log
BEGIN
  INSERT INTO audit_head (tenant_id, seq, hash) VALUES (NEW.tenant_id, NEW.seq, NEW.hash)
  ON CONFLICT (tenant_id) DO UPDATE SET seq = excluded.seq, hash = excluded.hash;
END;

CREATE TRIGGER audit_head_only_forward BEFORE UPDATE ON audit_head
WHEN NEW.tenant_id <> OLD.tenant_id OR NEW.seq <> OLD.seq + 1
BEGIN
  SELECT RAISE(ABORT, 'audit_head only moves forward');
END;

CREATE TRIGGER audit_head_no_delete BEFORE DELETE ON audit_head
BEGIN
  SELECT RAISE(ABORT, 'audit_head only moves forward');
END;
