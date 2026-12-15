-- Local only. The database, not an in-process lock, owns each one-shot right.
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 2500;
PRAGMA synchronous = FULL;

CREATE TABLE IF NOT EXISTS DemoVisits (
  visitKey TEXT PRIMARY KEY, owner TEXT NOT NULL, lineKey TEXT NOT NULL,
  permit TEXT NOT NULL UNIQUE, journey TEXT NOT NULL UNIQUE, snapshot TEXT NOT NULL,
  prepared INTEGER NOT NULL, expires INTEGER NOT NULL, closed INTEGER,
  CHECK (prepared < expires)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS oneOperator ON DemoVisits(owner) WHERE closed IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS oneLine ON DemoVisits(lineKey) WHERE closed IS NULL;

-- One server-selected physical call per visit, even across restarts. The
-- provider's opaque call-control handle and the raw webhook never go on disk.
CREATE TABLE IF NOT EXISTS DemoVoiceCalls (
  visitKey TEXT PRIMARY KEY REFERENCES DemoVisits,
  callKey TEXT NOT NULL UNIQUE, identity TEXT NOT NULL UNIQUE
) STRICT;
CREATE TABLE IF NOT EXISTS DemoVoiceSteps (
  callKey TEXT NOT NULL REFERENCES DemoVoiceCalls(callKey),
  stage TEXT NOT NULL, observation TEXT NOT NULL, seal TEXT NOT NULL UNIQUE,
  PRIMARY KEY (callKey,stage)
) STRICT;

CREATE TABLE IF NOT EXISTS DemoCalls (
  visitKey TEXT PRIMARY KEY REFERENCES DemoVisits,
  callKey TEXT NOT NULL UNIQUE, admissionKey TEXT NOT NULL UNIQUE, operationKey TEXT NOT NULL UNIQUE,
  parent TEXT NOT NULL UNIQUE, bridge TEXT NOT NULL UNIQUE, receipt TEXT NOT NULL UNIQUE,
  mapping TEXT NOT NULL, conflict INTEGER NOT NULL DEFAULT 0, CHECK (parent <> bridge)
) STRICT;

CREATE TABLE IF NOT EXISTS DemoEvents (
  callKey TEXT NOT NULL REFERENCES DemoCalls(callKey),
  kind TEXT NOT NULL CHECK(kind IN ('call_ended','call_analyzed')),
  common TEXT NOT NULL, digest TEXT NOT NULL, facts TEXT,
  PRIMARY KEY (callKey,kind)
) STRICT;

CREATE TABLE IF NOT EXISTS DemoRequests (
  operationKey TEXT PRIMARY KEY REFERENCES DemoCalls(operationKey),
  evidenceKey TEXT NOT NULL UNIQUE, payloadDigest TEXT NOT NULL, report TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS DemoNotifications (
  operationKey TEXT PRIMARY KEY REFERENCES DemoRequests,
  messageKey TEXT NOT NULL UNIQUE, ownerToken TEXT NOT NULL UNIQUE, claimed INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','accepted','failed','uncertain')),
  rejectionRef TEXT UNIQUE,
  providerRef TEXT UNIQUE, inboxRef TEXT UNIQUE, receivedAt INTEGER, officeRef TEXT UNIQUE, acknowledgedAt INTEGER,
  CHECK ((status = 'accepted') = (providerRef IS NOT NULL)),
  CHECK ((status = 'failed') = (rejectionRef IS NOT NULL)),
  CHECK (status <> 'failed' OR inboxRef IS NULL),
  CHECK ((inboxRef IS NULL) = (receivedAt IS NULL)),
  CHECK ((officeRef IS NULL) = (acknowledgedAt IS NULL)),
  CHECK (receivedAt >= claimed AND acknowledgedAt >= receivedAt),
  CHECK (officeRef IS NULL OR inboxRef IS NOT NULL)
) STRICT;
