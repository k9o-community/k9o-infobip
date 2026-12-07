-- k9o-infobip initial schema (slug: infobip). Four tables.
-- Extension-owned namespace: k9o_<proj_id>_ext_infobip.*; search_path is set by the platform applicator.
-- Tables, columns and indexes only: the platform refuses a migration that creates a function or trigger.
--
-- Personal-data columns (declared by class and subject column):
--   infobip_messages.recipient  class: contact  subject: the recipient (a phone number, an email address or a business-scoped user id)
--   infobip_windows.recipient   class: contact  subject: the recipient
--   infobip_calls.recipient     class: contact  subject: the recipient
-- No message text, no email subject, no call text and no webhook payload is stored anywhere. Retention is the platform's: 30 days for
-- infobip_messages and infobip_calls, 24 hours past last_inbound_at for infobip_windows, 7 days for infobip_dedupe.

CREATE TABLE infobip_messages (
  send_id        TEXT PRIMARY KEY,                    -- the platform's opaque send id; the claim that makes a repeat a refusal
  channel        TEXT NOT NULL,                       -- sms | email | whatsapp
  message_id     TEXT NOT NULL,                       -- the id Infobip echoes in reports: the send id is supplied as the messageId, so reports tie to this row
  bulk_id        TEXT NOT NULL DEFAULT '',            -- Infobip's bulk id, set when Infobip accepts
  recipient      TEXT NOT NULL,                       -- number, address or business-scoped user id
  status         TEXT NOT NULL,                       -- pending | accepted | sent | delivered | read | failed
  status_rank    INT  NOT NULL,                       -- -1 pending, 0 accepted, 1 sent, 2 delivered or failed, 3 read, 4 late bounce; status only moves up
  status_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  failure_code   TEXT NOT NULL DEFAULT '',            -- Infobip's numeric error id as text; '' when none
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX infobip_messages_by_message_id ON infobip_messages (message_id);
CREATE INDEX infobip_messages_by_status_at ON infobip_messages (status_at DESC);

CREATE TABLE infobip_calls (
  send_id        TEXT PRIMARY KEY,
  message_id     TEXT NOT NULL,
  recipient      TEXT NOT NULL,
  status         TEXT NOT NULL,                       -- pending | accepted | reported | failed
  outcome        TEXT NOT NULL DEFAULT '',            -- answered | no_answer | busy | failed; '' until a verified report carries one
  status_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  failure_code   TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX infobip_calls_by_message_id ON infobip_calls (message_id);

CREATE TABLE infobip_windows (
  recipient        TEXT PRIMARY KEY,
  last_inbound_at  TIMESTAMPTZ NOT NULL
);

CREATE TABLE infobip_dedupe (
  delivery_key   TEXT PRIMARY KEY,                    -- <kind>:<channel>:<id>... per section 7.3; the first part names the channel
  first_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX infobip_dedupe_by_first_seen ON infobip_dedupe (first_seen_at DESC);
