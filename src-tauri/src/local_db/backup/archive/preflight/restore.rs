use super::{Result, Staged};
use crate::local_db::{LocalStore, lifecycle::MaintenanceError, new_id};
use std::fs::{self, File};

impl Staged {
    // Only inspect() constructs this type. Consume its private, validated database once.
    pub(in crate::local_db) fn write_candidate(
        mut self,
        candidate: &std::path::Path,
    ) -> Result<()> {
        let tx = self.db.transaction()?;
        // The v1 digest binds pending batches to their original device. Preserve
        // that provenance for re-export only, never as the local device identity.
        tx.execute(
            "INSERT INTO local_meta(key,value)
             SELECT 'restore_pending_device',value FROM local_meta WHERE key='device_id'
             AND EXISTS(SELECT 1 FROM local_meta WHERE key GLOB 'pending_upload:*')",
            [],
        )?;
        if tx.execute(
            "UPDATE local_meta SET value=?1 WHERE key='device_id' AND value=?2",
            (&new_id("device"), &self.preview.header.source_device_id),
        )? != 1
        {
            return Err("invalid source identity".into());
        }
        tx.execute(
            "INSERT INTO local_meta(key,value) VALUES('restore_offline','1')",
            [],
        )?;
        tx.commit()?;

        for f in &self.attachments{
            use sha2::{Digest,Sha256};
            let bytes=fs::read(&f.path)?;
            if format!("{:x}",Sha256::digest(&bytes))!=f.hash{return Err("staged attachment changed".into())}
            let path=crate::local_db::files::path(candidate,&f.workspace,&f.id)?;
            crate::local_db::files::install(&path,&bytes,&f.hash)?;
        }
        self.db.backup("main", candidate, None)?;
        self.db.close().map_err(|(_, e)| e)?;
        Ok(())
    }

    pub(crate) fn install(self, store: &LocalStore) -> Result<()> {
        let candidate = store
            .connection
            .path()
            .with_file_name(format!("{}.candidate", uuid::Uuid::new_v4()));
        drop(File::create_new(&candidate)?);
        let result = (|| -> Result<()> {
            self.write_candidate(&candidate)?;
            store.install_sealed(&candidate).map_err(
                |e| -> Box<dyn std::error::Error + Send + Sync> {
                    match e {
                        MaintenanceError::Busy => "database_busy".into(),
                        MaintenanceError::Offline => "database_offline".into(),
                        MaintenanceError::Operation(e) => e,
                        MaintenanceError::Checkpoint(e) | MaintenanceError::Close(e) => e.into(),
                        MaintenanceError::Reopen { source, .. } => source,
                    }
                },
            )
        })();
        if result.is_err() {
            let _ = fs::remove_file(candidate);
        }
        result
    }
}
