use super::{new_id, sync_outbox::portable_message};
use rusqlite::{Connection, OptionalExtension, params};

pub(super) fn supported_version(connection: &Connection) -> Result<i64, rusqlite::Error> {
    let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version > 12 {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(version)
}

pub(super) fn migrate(connection: &Connection) -> Result<(), rusqlite::Error> {
    let version = supported_version(connection)?;
    if version == 12 {
        let tx=connection.unchecked_transaction()?;
        if !tx.table_exists(None,"history_meta")? {
            tx.execute_batch("DROP TRIGGER IF EXISTS note_history_update; DROP TRIGGER IF EXISTS note_history_delete;")?;
        }
        tx.execute_batch(include_str!("note_history.sql"))?;
        if !tx.table_exists(None, "orphan_files")? {
            tx.execute_batch(include_str!("files_v1.sql"))?;
        }
        if !tx.table_exists(None, "shared_files")? {
            tx.execute_batch(include_str!("sharing.sql"))?;
            tx.execute_batch(include_str!("restrict_legacy_sources.sql"))?;
        }
        super::sync_settings::migrate_connections(&tx)?;
        tx.commit()?;
        return Ok(());
    }
    if version < 11 {
        migrate_to_v11(connection)?;
    }
    let tx = connection.unchecked_transaction()?;
    tx.execute_batch(include_str!("../sync_store.sql"))?;
    tx.execute_batch(include_str!("note_history.sql"))?;
    tx.execute_batch(include_str!("files_v1.sql"))?;
    tx.execute_batch(include_str!("sharing.sql"))?;
    super::sync_settings::migrate_connections(&tx)?;
    tx.commit()
}

// Backup staging can populate v11 before the endpoint tables are introduced.
pub(super) fn migrate_to_v11(connection: &Connection) -> Result<(), rusqlite::Error> {
    let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version == 11 {
        return Ok(());
    }
    if version > 11 {
        return Err(rusqlite::Error::InvalidQuery);
    }
    if version == 10 {
        let tx = connection.unchecked_transaction()?;
        tx.execute_batch(include_str!("../sync_history.sql"))?;
        // Never silently skip a settlement with a dangling or cross-conversation link.
        if tx.query_row("SELECT count(*) != (SELECT count(*) FROM sync_usage) FROM ai_calls",
            [], |row| row.get::<_, bool>(0))? {
            return Err(rusqlite::Error::InvalidQuery);
        }
        // Preserve each historical body and revision. Finish each read before updating its row.
        {
            let mut next = tx.prepare("SELECT rowid,resource_id,payload_json FROM sync_outbox
                WHERE rowid>?1 AND resource_type='message'
                AND json_extract(payload_json,'$.deleted') IS NULL ORDER BY rowid LIMIT 1")?;
            let mut last = 0_i64;
            while let Some((seq, id, raw)) = next.query_row([last], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
            }).optional()? {
                let payload = portable_message(&tx, &id, raw)?;
                tx.execute("UPDATE sync_outbox SET payload_json=?1 WHERE rowid=?2", params![payload, seq])?;
                last = seq;
            }
        }
        tx.commit()?;
        return migrate_to_v11(connection);
    }
    if version == 9 {
        let tx = connection.unchecked_transaction()?;
        tx.execute_batch(
            "ALTER TABLE messages ADD COLUMN revision_id TEXT;
             ALTER TABLE sync_outbox ADD COLUMN group_id TEXT;
             CREATE VIEW sync_message_values AS
             SELECT id, conversation_id, revision_id,
                 json_object('id',id,'conversation_id',conversation_id,'role',role,
                     'content',content,'created_at',created_at,'sources',json(sources),
                     'reply_to_message_id',reply_to_message_id,'selected_reply_id',selected_reply_id) AS payload
             FROM messages WHERE is_control=0;
             UPDATE messages SET revision_id='rev_' || lower(hex(randomblob(16))) WHERE is_control=0;
             INSERT INTO sync_outbox(op_id,resource_type,resource_id,scope_id,new_revision_id,payload_json,group_id)
             SELECT 'op_' || lower(hex(randomblob(16))), 'message', id, conversation_id,
                    revision_id, payload, 'initial_messages_' || conversation_id FROM sync_message_values;
             PRAGMA user_version = 10;",
        )?;
        tx.commit()?;
        return migrate_to_v11(connection);
    }
    if version == 8 {
        let tx = connection.unchecked_transaction()?;
        // Before sync, the append-only outbox contains all explicit tag edits in rowid order.
        tx.execute_batch(
            "ALTER TABLE tag_pages ADD COLUMN revision_id TEXT;
             CREATE TEMP TABLE tag_history AS
             SELECT rowid AS seq, scope_id, resource_id, new_revision_id,
                    lag(new_revision_id) OVER (PARTITION BY scope_id, resource_id ORDER BY rowid) AS base
             FROM sync_outbox WHERE resource_type = 'tag';
             CREATE INDEX tag_history_latest ON tag_history(scope_id, resource_id, seq);
             UPDATE sync_outbox SET base_revision_id = h.base,
                 payload_json = json_remove(payload_json, '$.use_count',
                     CASE WHEN json_extract(payload_json, '$.status') = 'deleted' THEN '$.name' ELSE '$.use_count' END)
             FROM tag_history h WHERE sync_outbox.rowid = h.seq;
             UPDATE tag_pages SET revision_id = (
                 SELECT new_revision_id FROM tag_history WHERE scope_id = tag_pages.workspace_id
                 AND resource_id = tag_pages.id ORDER BY seq DESC LIMIT 1);

             -- Indexing could create persistent tag identities without any outbox entry.
             UPDATE tag_pages SET revision_id = 'rev_' || lower(hex(randomblob(16)))
               WHERE revision_id IS NULL AND status = 'active';
             INSERT INTO sync_outbox(op_id, resource_type, resource_id, scope_id, new_revision_id, payload_json)
             SELECT 'op_' || lower(hex(randomblob(16))), 'tag', p.id, p.workspace_id, p.revision_id,
                 json_object('id', p.id, 'name', p.name, 'description_md', p.description_md,
                     'version', p.version, 'aliases', json_array())
             FROM tag_pages p WHERE p.status = 'active' AND NOT EXISTS (
                 SELECT 1 FROM tag_history o WHERE o.scope_id = p.workspace_id AND o.resource_id = p.id);
             DROP TABLE temp.tag_history;
             PRAGMA user_version = 9;",
        )?;
        tx.commit()?;
        return migrate_to_v11(connection);
    }
    if version == 7 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "ALTER TABLE ai_calls RENAME TO ai_calls_v7;
            DROP INDEX ai_calls_conversation;
            CREATE TABLE ai_calls (
                id TEXT PRIMARY KEY,
                conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
                message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
                call_type TEXT NOT NULL CHECK(call_type IN ('chat', 'proposal', 'embedding')),
                provider TEXT NOT NULL,
                model TEXT NOT NULL,
                input_tokens INTEGER,
                output_tokens INTEGER,
                cached_tokens INTEGER,
                cost_usd REAL,
                input_price_per_million REAL,
                output_price_per_million REAL,
                usage_status TEXT NOT NULL CHECK(usage_status IN ('actual', 'estimated', 'unavailable')),
                cost_source TEXT NOT NULL DEFAULT 'unavailable' CHECK(cost_source IN ('actual', 'estimated', 'unavailable')),
                created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            );
            INSERT INTO ai_calls SELECT * FROM ai_calls_v7;
            DROP TABLE ai_calls_v7;
            CREATE INDEX ai_calls_conversation ON ai_calls(conversation_id, created_at, id);
            CREATE TABLE semantic_preferences (
                id INTEGER PRIMARY KEY CHECK(id = 1),
                enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
                provider TEXT NOT NULL DEFAULT 'openrouter' CHECK(provider = 'openrouter'),
                model_id TEXT NOT NULL DEFAULT 'openai/text-embedding-3-small',
                dimensions INTEGER NOT NULL DEFAULT 1536 CHECK(dimensions BETWEEN 1 AND 4096),
                chunker_version INTEGER NOT NULL DEFAULT 1,
                updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            );
            INSERT INTO semantic_preferences(id) VALUES(1);
            CREATE TABLE note_embedding_chunks (
                id TEXT PRIMARY KEY,
                workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
                note_version INTEGER NOT NULL,
                revision_id TEXT NOT NULL,
                provider TEXT NOT NULL,
                model_id TEXT NOT NULL,
                dimensions INTEGER NOT NULL CHECK(dimensions BETWEEN 1 AND 4096),
                chunker_version INTEGER NOT NULL,
                chunk_index INTEGER NOT NULL CHECK(chunk_index >= 0),
                chunk_text TEXT NOT NULL,
                vector BLOB NOT NULL,
                created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
                UNIQUE(note_id, revision_id, provider, model_id, chunk_index)
            );
            CREATE INDEX note_embedding_workspace_model ON note_embedding_chunks(workspace_id, model_id, dimensions);
            PRAGMA user_version = 8;",
        )?;
        transaction.commit()?;
        return migrate_to_v11(connection);
    }
    if version == 6 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE native_agent_runs (
                conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                request_id TEXT NOT NULL,
                message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
                state TEXT NOT NULL DEFAULT 'processing' CHECK(state IN ('processing', 'waiting', 'complete', 'cancelled')),
                tool_count INTEGER NOT NULL DEFAULT 0 CHECK(tool_count >= 0 AND tool_count <= 10),
                continuation_json TEXT NOT NULL,
                updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
                PRIMARY KEY(conversation_id, request_id)
            );
            CREATE INDEX native_agent_runs_updated ON native_agent_runs(updated_at);
            CREATE TABLE native_agent_approvals (
                token TEXT PRIMARY KEY,
                conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
                request_id TEXT NOT NULL,
                tool_call_id TEXT NOT NULL CHECK(length(tool_call_id) <= 100),
                approval_type TEXT NOT NULL CHECK(approval_type IN ('capability', 'action')),
                capability TEXT CHECK(capability IN ('notes', 'web')),
                tool_name TEXT NOT NULL CHECK(length(tool_name) <= 100),
                arguments_hash TEXT NOT NULL CHECK(length(arguments_hash) = 64),
                payload_json TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'denied', 'consumed', 'expired')),
                expires_at INTEGER NOT NULL,
                created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
                UNIQUE(conversation_id, request_id, tool_call_id, approval_type)
            );
            CREATE INDEX native_agent_approvals_expiry ON native_agent_approvals(expires_at);
            PRAGMA user_version = 7;",
        )?;
        transaction.commit()?;
        return migrate_to_v11(connection);
    }
    if version == 5 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE ai_preferences (
                id INTEGER PRIMARY KEY CHECK(id = 1),
                default_model TEXT NOT NULL DEFAULT 'openai/gpt-4o-mini',
                notes_enabled INTEGER NOT NULL DEFAULT 0 CHECK(notes_enabled IN (0, 1)),
                web_enabled INTEGER NOT NULL DEFAULT 0 CHECK(web_enabled IN (0, 1)),
                temperature REAL NOT NULL DEFAULT 0.4 CHECK(temperature >= 0 AND temperature <= 2),
                max_tokens INTEGER NOT NULL DEFAULT 2048 CHECK(max_tokens >= 1 AND max_tokens <= 8192),
                max_tool_calls INTEGER NOT NULL DEFAULT 7 CHECK(max_tool_calls >= 1 AND max_tool_calls <= 10),
                system_instructions TEXT NOT NULL DEFAULT '' CHECK(length(system_instructions) <= 4000),
                updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            );
            PRAGMA user_version = 6;",
        )?;
        transaction.commit()?;
        return migrate_to_v11(connection);
    }
    if version == 4 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE messages (
                id TEXT PRIMARY KEY,
                conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
                content TEXT NOT NULL,
                sources TEXT NOT NULL DEFAULT '[]',
                proposal_json TEXT,
                context_json TEXT,
                tool_events_json TEXT,
                timeline_json TEXT,
                reasoning TEXT,
                reply_to_message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
                selected_reply_id TEXT,
                is_control INTEGER NOT NULL DEFAULT 0 CHECK(is_control IN (0, 1)),
                created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            );
            CREATE INDEX messages_user_cursor ON messages(conversation_id, created_at, id)
                WHERE role = 'user' AND is_control = 0;
            CREATE INDEX messages_reply_parent ON messages(conversation_id, reply_to_message_id, created_at, id)
                WHERE role = 'assistant' AND is_control = 0;
            CREATE TABLE ai_calls (
                id TEXT PRIMARY KEY,
                conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
                call_type TEXT NOT NULL CHECK(call_type IN ('chat', 'proposal')),
                provider TEXT NOT NULL,
                model TEXT NOT NULL,
                input_tokens INTEGER,
                output_tokens INTEGER,
                cached_tokens INTEGER,
                cost_usd REAL,
                input_price_per_million REAL,
                output_price_per_million REAL,
                usage_status TEXT NOT NULL CHECK(usage_status IN ('actual', 'estimated', 'unavailable')),
                cost_source TEXT NOT NULL DEFAULT 'unavailable' CHECK(cost_source IN ('actual', 'estimated', 'unavailable')),
                created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            );
            CREATE INDEX ai_calls_conversation ON ai_calls(conversation_id, created_at, id);
            PRAGMA user_version = 5;",
        )?;
        transaction.commit()?;
        return migrate_to_v11(connection);
    }
    if version == 3 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE tag_page_tag_index (
                workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                source_tag_id TEXT NOT NULL REFERENCES tag_pages(id) ON DELETE CASCADE,
                indexed_version INTEGER NOT NULL,
                PRIMARY KEY(workspace_id, source_tag_id)
            );
            CREATE TABLE tag_page_tag_tokens (
                workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                source_tag_id TEXT NOT NULL REFERENCES tag_pages(id) ON DELETE CASCADE,
                target_tag_id TEXT NOT NULL REFERENCES tag_pages(id) ON DELETE CASCADE,
                key TEXT NOT NULL,
                label TEXT NOT NULL,
                occurrences INTEGER NOT NULL CHECK(occurrences > 0),
                PRIMARY KEY(workspace_id, source_tag_id, target_tag_id, key)
            );
            CREATE INDEX tag_page_tag_tokens_target ON tag_page_tag_tokens(workspace_id, target_tag_id, source_tag_id);
            PRAGMA user_version = 4;",
        )?;
        transaction.commit()?;
        return migrate_to_v11(connection);
    }
    if version == 2 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
            "CREATE TABLE note_tag_names (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
            key TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY(workspace_id, note_id, key)
        ); CREATE INDEX note_tag_names_key ON note_tag_names(workspace_id, key, note_id);
        PRAGMA user_version = 3;",
        )?;
        transaction.commit()?;
        return migrate_to_v11(connection);
    }

    if version == 0 {
        let transaction = connection.unchecked_transaction()?;
        transaction.execute_batch(
        "CREATE TABLE local_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE workspaces (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 80),
            description TEXT NOT NULL DEFAULT '',
            revision_id TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        CREATE TABLE notes (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            path TEXT NOT NULL,
            title TEXT NOT NULL,
            body TEXT NOT NULL,
            version INTEGER NOT NULL CHECK(version > 0),
            embedding_status TEXT NOT NULL DEFAULT 'pending',
            revision_id TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            UNIQUE(workspace_id, path COLLATE NOCASE)
        );
        CREATE TABLE conversations (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
            title TEXT NOT NULL DEFAULT '新對話',
            subtitle TEXT NOT NULL DEFAULT '',
            model TEXT NOT NULL,
            notes_enabled INTEGER NOT NULL DEFAULT 0,
            web_enabled INTEGER NOT NULL DEFAULT 0,
            source_workspace_ids TEXT NOT NULL DEFAULT '[]',
            revision_id TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        CREATE TABLE sync_outbox (
            op_id TEXT PRIMARY KEY,
            resource_type TEXT NOT NULL,
            resource_id TEXT NOT NULL,
            scope_id TEXT NOT NULL,
            base_revision_id TEXT,
            new_revision_id TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        CREATE INDEX notes_workspace_path ON notes(workspace_id, path COLLATE NOCASE);
        CREATE INDEX conversations_workspace_updated ON conversations(workspace_id, updated_at DESC);
        CREATE UNIQUE INDEX conversations_note ON conversations(note_id) WHERE note_id IS NOT NULL;
        PRAGMA user_version = 1;",
        )?;
        transaction.execute(
            "INSERT INTO local_meta(key, value) VALUES('dataset_id', ?1)",
            [new_id("ds")],
        )?;
        transaction.execute(
            "INSERT INTO local_meta(key, value) VALUES('device_id', ?1)",
            [new_id("device")],
        )?;
        transaction.commit()?;
    }

    let transaction = connection.unchecked_transaction()?;
    transaction.execute_batch(
        "CREATE TABLE tag_pages (
            id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            description_md TEXT NOT NULL DEFAULT '',
            version INTEGER NOT NULL DEFAULT 1 CHECK(version > 0),
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'merged', 'deleted')),
            merged_into TEXT,
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        CREATE TABLE tag_names (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            key TEXT NOT NULL,
            tag_id TEXT NOT NULL REFERENCES tag_pages(id) ON DELETE CASCADE,
            label TEXT NOT NULL,
            is_primary INTEGER NOT NULL CHECK(is_primary IN (0, 1)),
            PRIMARY KEY(workspace_id, key),
            UNIQUE(workspace_id, tag_id, key)
        );
        CREATE TABLE note_tag_index (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
            indexed_version INTEGER NOT NULL,
            PRIMARY KEY(workspace_id, note_id)
        );
        CREATE TABLE note_tag_names (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
            key TEXT NOT NULL,
            label TEXT NOT NULL,
            PRIMARY KEY(workspace_id, note_id, key)
        );
        CREATE INDEX note_tag_names_key ON note_tag_names(workspace_id, key, note_id);
        CREATE TABLE note_tag_tokens (
            workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
            key TEXT NOT NULL,
            label TEXT NOT NULL,
            occurrences INTEGER NOT NULL CHECK(occurrences > 0),
            PRIMARY KEY(workspace_id, note_id, key)
        );
        CREATE INDEX note_tag_tokens_key ON note_tag_tokens(workspace_id, key, note_id);
        PRAGMA user_version = 3;",
    )?;
    transaction.commit()?;
    migrate_to_v11(connection)
}
