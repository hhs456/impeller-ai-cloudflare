// One provider instance per endpoint. Cursors identify immutable chain entries.
pub(crate) enum Commit {
    Accepted { cursor: String },
    StaleHead,
}
pub(crate) enum Receipt {
    Committed { cursor: String },
    Unconfirmed,
}
pub(crate) trait Provider {
    type Error;
    fn head(&self, dataset: &str) -> Result<Option<String>, Self::Error>;
    fn fetch(&self, dataset: &str, cursor: &str) -> Result<Vec<u8>, Self::Error>;
    // Atomically compare head and publish. A transport error requires receipt lookup.
    fn commit(
        &self,
        dataset: &str,
        expected_cursor: Option<&str>,
        bundle_id: &str,
        sealed: &[u8],
    ) -> Result<Commit, Self::Error>;
    // Only committed chain membership counts, even after head advances.
    fn receipt(&self, dataset: &str, bundle_id: &str) -> Result<Receipt, Self::Error>;
}
