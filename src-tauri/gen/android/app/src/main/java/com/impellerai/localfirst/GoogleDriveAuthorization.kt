package com.impellerai.localfirst

import android.app.Activity
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import app.tauri.plugin.Invoke
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.Scope

internal class GoogleDriveAuthorization(private val host: MainActivity) : DefaultLifecycleObserver {
  private var pending: Invoke? = null
  private val client by lazy { Identity.getAuthorizationClient(host) }
  private val launcher = host.registerForActivityResult(
    ActivityResultContracts.StartIntentSenderForResult()
  ) { result ->
    if (pending == null) return@registerForActivityResult
    if (result.resultCode != Activity.RESULT_OK) {
      finish("cancelled")
    } else {
      try {
        complete(client.getAuthorizationResultFromIntent(result.data))
      } catch (_: Exception) {
        finish("failed")
      }
    }
  }

  init { host.lifecycle.addObserver(this) }

  override fun onDestroy(owner: LifecycleOwner) = finish("cancelled")

  private fun finish(value: String) {
    val invoke = pending ?: return
    pending = null
    invoke.resolveObject(value)
  }

  private fun complete(result: AuthorizationResult) {
    val token = result.accessToken
    finish(if (token.isNullOrBlank()) "failed" else "access:$token")
  }

  fun start(invoke: Invoke) {
    if (pending != null || host.isDestroyed || host.isFinishing) {
      invoke.resolveObject("failed")
      return
    }
    pending = invoke
    try {
      val request = AuthorizationRequest.builder()
        .setRequestedScopes(listOf(Scope("https://www.googleapis.com/auth/drive.appdata")))
        .setPrompt(AuthorizationRequest.Prompt.SELECT_ACCOUNT)
        .build()
      client.authorize(request).addOnCompleteListener { task ->
        if (pending !== invoke) return@addOnCompleteListener
        try {
          if (task.isCanceled) finish("cancelled")
          else if (!task.isSuccessful) finish("failed")
          else {
            val result = task.result
            if (result.hasResolution()) {
              launcher.launch(IntentSenderRequest.Builder(requireNotNull(result.pendingIntent)).build())
            } else complete(result)
          }
        } catch (_: Exception) {
          finish("failed")
        }
      }
    } catch (_: Exception) {
      finish("failed")
    }
  }
}
