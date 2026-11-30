-- For a database that already exists: adds the tables the everyday features need (blocked guests, password resets, date changes, listing photos).
-- A fresh database gets them from 001_schema.sql, so this is only for one that was set up before.
-- Safe to run more than once.
-- Run it with:
--   docker compose exec -T mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" airbnb' < infra/mysql/migrations/002_everyday_features.sql

-- A host can stop one guest from booking or messaging them. One row per pair.
CREATE TABLE IF NOT EXISTS host_blocked_guests (
  host_id    VARCHAR(40)  NOT NULL,
  guest_id   VARCHAR(40)  NOT NULL,
  reason     VARCHAR(255) NULL,
  created_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (host_id, guest_id),
  KEY ix_blocked_guest (guest_id),
  CONSTRAINT fk_blocked_host FOREIGN KEY (host_id) REFERENCES hosts (host_id),
  CONSTRAINT fk_blocked_guest FOREIGN KEY (guest_id) REFERENCES guests (guest_id)
) ENGINE=InnoDB;

-- Password reset links. Only a hash of the token is stored, the link is single use and expires.
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash   CHAR(64)           NOT NULL PRIMARY KEY,
  account_type ENUM('guest','host') NOT NULL,
  account_id   VARCHAR(40)        NOT NULL,
  expires_at   DATETIME(3)        NOT NULL,
  used_at      DATETIME(3)        NULL,
  created_at   DATETIME(3)        NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_reset_account (account_type, account_id, created_at)
) ENGINE=InnoDB;

-- A guest asking to move a confirmed stay to other dates. The host accepts or declines; only an
-- accepted change touches the booking and its nights, in one transaction.
CREATE TABLE IF NOT EXISTS reservation_changes (
  change_id       VARCHAR(40)  NOT NULL PRIMARY KEY,
  reservation_id  VARCHAR(40)  NOT NULL,
  requested_by    VARCHAR(40)  NOT NULL,
  old_check_in    DATE         NOT NULL,
  old_check_out   DATE         NOT NULL,
  new_check_in    DATE         NOT NULL,
  new_check_out   DATE         NOT NULL,
  price_breakdown JSON         NOT NULL,
  status          ENUM('PENDING','ACCEPTED','DECLINED','CANCELLED','REJECTED','EXPIRED','SUPERSEDED') NOT NULL,
  reason          VARCHAR(500) NULL,
  created_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  decided_at      DATETIME(3)  NULL,
  trace_id        CHAR(36)     NOT NULL,
  KEY ix_change_reservation (reservation_id, status, created_at),
  CONSTRAINT fk_change_reservation FOREIGN KEY (reservation_id) REFERENCES reservations (reservation_id) ON DELETE CASCADE,
  CONSTRAINT ck_change_dates CHECK (new_check_out > new_check_in)
) ENGINE=InnoDB;

-- Listing photos. The image bytes live next to the listing so a deleted listing takes its photos
-- with it. position 0 is the cover. Only JPEG, PNG and WebP are accepted (checked by the file's own
-- first bytes, not only by the name or the declared type).
CREATE TABLE IF NOT EXISTS property_photos (
  photo_id     VARCHAR(40)  NOT NULL PRIMARY KEY,
  property_id  VARCHAR(40)  NOT NULL,
  position     TINYINT      NOT NULL,
  content_type ENUM('image/jpeg','image/png','image/webp') NOT NULL,
  size_bytes   INT          NOT NULL,
  data         MEDIUMBLOB   NOT NULL,
  created_at   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_photos_property (property_id, position),
  CONSTRAINT fk_photo_property FOREIGN KEY (property_id) REFERENCES properties (property_id) ON DELETE CASCADE
) ENGINE=InnoDB;

