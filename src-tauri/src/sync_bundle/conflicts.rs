//! Resolve only independent edits of the same note. Group changes remain atomic.
use super::*;
use rusqlite::Transaction;

pub(super) struct Edits {
    originals: Vec<Value>,
    token: String,
}
impl Edits {
    pub(super) fn prepare(
        tx: &Transaction<'_>,
        ops: &[Operation],
        choice: Option<(&str, bool)>,
    ) -> Result<Self, Error> {
        let mut originals = Vec::new();
        let mut ids = HashSet::new();
        for op in ops.iter().filter(|op| op.resource_type == "note") {
            let id = &op.resource_id;
            if !ids.insert(id) {
                continue;
            }
            let first: Option<Option<String>> = tx
                .query_row(
                    "SELECT base_revision_id FROM sync_outbox
                 WHERE resource_type='note' AND resource_id=?1 ORDER BY rowid LIMIT 1",
                    [id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(base) = first else { continue };
            let grouped = "SELECT 1 FROM sync_outbox
                WHERE resource_type='note' AND resource_id=?1 AND group_id IS NOT NULL";
            if base.is_none() || base != op.base_revision_id || tx.prepare(grouped)?.exists([id])? {
                return Err(Error::Conflict);
            }
            let row = tx.query_row(
                "SELECT path,title,body,version,revision_id FROM notes WHERE id=?1 AND workspace_id=?2",
                params![id,op.scope_id], |r| Ok(json!({
                    "id":id, "workspace_id":op.scope_id, "path":r.get::<_,String>(0)?,
                    "title":r.get::<_,String>(1)?, "body":r.get::<_,String>(2)?,
                    "version":r.get::<_,i64>(3)?, "revision":r.get::<_,String>(4)?
                })),
            ).optional()?.ok_or(Error::Conflict)?;
            for change in ops
                .iter()
                .filter(|o| o.resource_type == "note" && o.resource_id == *id)
            {
                if change.group_id.is_some()
                    || !matches!(&change.change,Change::Upsert(v) if v["path"]==row["path"] && v["workspaceId"]==row["workspace_id"])
                {
                    return Err(Error::Conflict);
                }
            }
            originals.push(row);
        }
        let mut hash = Sha256::new();
        serde_json::to_writer(&mut hash, ops).map_err(|_| Error::Invalid)?;
        serde_json::to_writer(&mut hash, &originals).map_err(|_| Error::Invalid)?;
        let token = format!("{:x}", hash.finalize());
        if !originals.is_empty() && choice.map(|x| x.0) != Some(token.as_str()) {
            return Err(Error::NoteConflict(
                token,
                originals
                    .iter()
                    .map(|v| v["path"].as_str().unwrap().to_owned())
                    .collect(),
            ));
        }
        if originals.is_empty() && choice.is_some() {
            return Err(Error::Conflict);
        }
        for row in &originals {
            let id = row["id"].as_str().ok_or(Error::Invalid)?;
            tx.execute("UPDATE notes SET revision_id=(SELECT base_revision_id FROM sync_outbox WHERE resource_type='note' AND resource_id=?1 ORDER BY rowid LIMIT 1) WHERE id=?1",[id])?;
            tx.execute(
                "DELETE FROM sync_outbox WHERE resource_type='note' AND resource_id=?1",
                [id],
            )?;
        }
        Ok(Self { originals, token })
    }

    pub(super) fn finish(self, tx: &Transaction<'_>, local: bool) -> Result<(), Error> {
        for mut row in self.originals {
            let id = row["id"].as_str().ok_or(Error::Invalid)?.to_owned();
            let (body, version, base): (String, i64, String) = tx.query_row(
                "SELECT body,version,revision_id FROM notes WHERE id=?1",
                [&id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            // Private, never projected into a bundle. Retain both bodies atomically with the decision.
            tx.execute(
                "INSERT INTO local_meta(key,value) VALUES(?1,?2)",
                params![
                    format!("sync_conflict:{}:{}", self.token, id),
                    json!({"local":row,"remoteBody":body,"remoteRevision":base}).to_string()
                ],
            )?;
            if local {
                let rev = new_id("rev");
                let next = version
                    .max(row["version"].as_i64().ok_or(Error::Invalid)?)
                    .checked_add(1)
                    .ok_or(Error::Limit)?;
                row["version"] = json!(next);
                row.as_object_mut().unwrap().remove("revision");
                let scope = row["workspace_id"].as_str().ok_or(Error::Invalid)?;
                crate::local_db::wiki::validate_wiki_change(tx, scope, &row, false)
                    .map_err(|_| Error::Conflict)?;
                tx.execute(
                    "UPDATE notes SET body=?1,version=?2,revision_id=?3 WHERE id=?4",
                    params![row["body"].as_str().ok_or(Error::Invalid)?, next, rev, id],
                )?;
                crate::local_db::sync_outbox::record_operation(
                    tx,
                    "note",
                    &id,
                    scope,
                    Some(&base),
                    &rev,
                    &row,
                    None,
                )
                .map_err(|_| Error::Invalid)?;
            }
        }
        Ok(())
    }
}
