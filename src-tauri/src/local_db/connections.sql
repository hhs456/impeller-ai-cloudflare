CREATE TABLE IF NOT EXISTS sync_connections (
    connection_id TEXT PRIMARY KEY NOT NULL,
    dataset TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    provider TEXT NOT NULL,
    name TEXT NOT NULL,
    is_primary INTEGER NOT NULL CHECK(is_primary IN (0,1)),
    selected INTEGER CHECK(selected IN (0,1)),
    UNIQUE(dataset,endpoint)
);
CREATE UNIQUE INDEX IF NOT EXISTS sync_one_primary
    ON sync_connections(dataset) WHERE is_primary=1;
CREATE INDEX IF NOT EXISTS sync_processed_identity ON sync_processed(dataset_id,op_id);
-- Ordered operations for replay across enrolled endpoints.
CREATE TABLE IF NOT EXISTS sync_replay (
    seq INTEGER PRIMARY KEY,
    dataset TEXT NOT NULL,
    op_id TEXT NOT NULL,
    chunk TEXT NOT NULL,
    operation TEXT NOT NULL,
    UNIQUE(dataset,op_id)
);

CREATE TABLE IF NOT EXISTS sync_bindings (
    connection_id TEXT PRIMARY KEY REFERENCES sync_connections(connection_id) ON DELETE CASCADE,
    account TEXT NOT NULL,
    authorized INTEGER NOT NULL CHECK(authorized IN (0,1))
);

-- Device preferences are deliberately absent from the portable archive.
CREATE TABLE IF NOT EXISTS sync_vector_sites (
    connection_id TEXT PRIMARY KEY REFERENCES sync_connections(connection_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS sync_cloud (
    connection_id TEXT PRIMARY KEY REFERENCES sync_connections(connection_id) ON DELETE CASCADE,
    config TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_cloud_locations (
    connection_id TEXT PRIMARY KEY REFERENCES sync_connections(connection_id) ON DELETE CASCADE,
    location TEXT NOT NULL UNIQUE
);
