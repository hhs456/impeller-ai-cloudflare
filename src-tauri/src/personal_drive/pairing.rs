use super::*;

// Reserve once on the creating device. Persist this descriptor before creating
// the marker. Joining clients must receive the same binding, not reserve again.
#[derive(Clone)]
pub(super) struct Binding {
    pub(super) marker: String,
    pub(super) first: String,
    account_hash: String,
}

impl Binding {
    pub(super) fn reserve(backend: Backend, t: &impl Transport) -> Result<Self> {
        if t.account().is_empty() {
            return Err(Error::Authorization);
        }
        let marker = backend.reserve(t)?;
        let first = backend.reserve(t)?;
        if marker == first {
            return Err(Error::Invalid);
        }
        Ok(Self {
            marker,
            first,
            account_hash: format!("{:x}", Sha256::digest(t.account())),
        })
    }
}
impl<T: Transport> Drive<T> {
    pub(super) fn marker_bytes(&self) -> Result<Vec<u8>> {
        let b = &self.binding;
        if !valid_id(&b.marker)
            || !valid_id(&b.first)
            || b.first == b.marker
            || !valid_id(&self.dataset)
        {
            return Err(Error::Invalid);
        }
        if self.transport.account().is_empty()
            || b.account_hash != format!("{:x}", Sha256::digest(self.transport.account()))
        {
            return Err(Error::Authorization);
        }
        let service = match self.backend {
            Backend::Google => "google",
            Backend::OneDrive => "onedrive",
        };
        Ok(serde_json::json!([
            "impeller-drive",
            1,
            service,
            self.dataset,
            b.marker,
            b.first,
            b.account_hash
        ])
        .to_string()
        .into_bytes())
    }
    pub(super) fn initialize(&self) -> Result<()> {
        let bytes = self.marker_bytes()?;
        match self.backend.create_named(
            &self.transport,
            &self.binding.marker,
            &bytes,
            &self.label()?,
        ) {
            Ok(()) | Err(Error::Conflict) => self.verify_binding(),
            Err(e) => Err(e),
        }
    }
    fn label(&self) -> Result<String> {
        Ok(format!(
            "root-{}",
            site_id(self.backend, &self.transport, &self.dataset)?
        ))
    }
    pub(super) fn verify_binding(&self) -> Result<()> {
        let expected = self.marker_bytes()?;
        if self.backend == Backend::Google
            && api::discover(&self.transport, &self.label()?)?.as_ref()
                != Some(&self.binding.marker)
        {
            return Err(Error::Invalid);
        }
        if self.backend.read(&self.transport, &self.binding.marker)? != Some(expected) {
            return Err(Error::Invalid);
        }
        Ok(())
    }
}

impl<T: Transport> Drive<T> {
    // Explicit creation only. Google requires a single designated creator.
    pub(super) fn connect(
        backend: Backend,
        t: T,
        ds: &str,
        create: bool,
        pin: Continuity,
    ) -> Result<Self> {
        Self::open_root(backend, t, ds, create, None, pin)
    }
    pub(super) fn open_root(
        backend: Backend,
        t: T,
        ds: &str,
        create: bool,
        paired: Option<&str>,
        pin: Continuity,
    ) -> Result<Self> {
        if paired.is_some_and(|id| backend != Backend::Google || !valid_id(id)) {
            return Err(Error::Invalid);
        }
        let label = format!("root-{}", site_id(backend, &t, ds)?);
        let marker = match backend {
            Backend::Google => api::discover(&t, &label)?,
            Backend::OneDrive => Some(label.clone()),
        };
        if let (Some(expected), Some(actual)) = (paired, marker.as_deref()) {
            if expected != actual {
                return Err(Error::Conflict);
            }
        }
        let mut content = match &marker {
            Some(id) => Some(backend.read(&t, id)?),
            None => None,
        };
        if content == Some(None) && backend == Backend::Google {
            return Err(Error::Invalid);
        }
        let id = marker.unwrap_or_default();
        if content.as_ref().and_then(Option::as_ref).is_none() {
            if !create || pin.known(&site_id(backend, &t, ds)?)? {
                return Err(Error::Invalid);
            }
            let mut binding = if backend == Backend::Google {
                let marker = paired.ok_or(Error::Conflict)?;
                Binding {
                    marker: marker.into(),
                    first: backend.reserve(&t)?,
                    account_hash: format!("{:x}", Sha256::digest(t.account())),
                }
            } else {
                Binding::reserve(backend, &t)?
            };
            if backend == Backend::OneDrive {
                binding.marker = label.clone()
            }
            let id = binding.marker.clone();
            let candidate = Self {
                backend,
                transport: t,
                binding,
                dataset: ds.into(),
                pin,
                index: Mutex::default(),
                staged: Mutex::default(),
            };
            let bytes = candidate.marker_bytes()?;
            match backend.create_named(&candidate.transport, &id, &bytes, &label) {
                Ok(()) | Err(Error::Conflict) => {}
                Err(e) => return Err(e),
            }
            return Self::open_root(
                backend,
                candidate.transport,
                ds,
                false,
                paired,
                candidate.pin,
            );
        }
        let bytes = content.take().flatten().ok_or(Error::Invalid)?;
        let v: Value = serde_json::from_slice(&bytes).map_err(|_| Error::Invalid)?;
        let binding = Binding {
            marker: id,
            first: v[5].as_str().ok_or(Error::Invalid)?.into(),
            account_hash: format!("{:x}", Sha256::digest(t.account())),
        };
        let drive = Self {
            backend,
            transport: t,
            binding,
            dataset: ds.into(),
            pin,
            index: Mutex::default(),
            staged: Mutex::default(),
        };
        if drive.marker_bytes()? != bytes {
            return Err(Error::Invalid);
        }
        drive.head(ds)?;
        Ok(drive)
    }
}
