-- Cursors are opaque chain positions. NULL means no progress on this endpoint.
CREATE TABLE sync_progress (
    dataset_id TEXT NOT NULL,
    endpoint_id TEXT NOT NULL,
    cursor TEXT CHECK(cursor IS NULL OR length(cursor)>0),
    uploaded_at TEXT,
    downloaded_at TEXT,
    PRIMARY KEY(dataset_id, endpoint_id)
) WITHOUT ROWID;

-- Extends the existing local_meta manifest without rewriting v1/v2 retries.
CREATE TABLE sync_pending (
    dataset_id TEXT NOT NULL,
    endpoint_id TEXT NOT NULL,
    bundle_id TEXT NOT NULL,
    parent_cursor TEXT,
    op_ids TEXT NOT NULL CHECK(json_type(op_ids)='array' AND json_array_length(op_ids)>0),
    PRIMARY KEY(dataset_id, endpoint_id)
) WITHOUT ROWID;

CREATE TABLE sync_processed (
    dataset_id TEXT NOT NULL,
    endpoint_id TEXT NOT NULL,
    op_id TEXT NOT NULL,
    digest BLOB NOT NULL CHECK(length(digest)=32),
    PRIMARY KEY(dataset_id, endpoint_id, op_id)
) WITHOUT ROWID;

PRAGMA user_version=12;
