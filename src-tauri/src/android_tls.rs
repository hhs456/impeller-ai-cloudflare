use jni::{EnvUnowned, errors::ThrowRuntimeExAndDefault, jni_mangle, objects::JObject};

// Use the application context so activity recreation does not retain an old window.
#[jni_mangle("com.impellerai.localfirst.MainActivity")]
pub fn init_tls<'local>(
    mut env: EnvUnowned<'local>,
    _activity: JObject<'local>,
    context: JObject<'local>,
) {
    env.with_env(|env| rustls_platform_verifier::android::init_with_env(env, context))
        .resolve::<ThrowRuntimeExAndDefault>();
}
