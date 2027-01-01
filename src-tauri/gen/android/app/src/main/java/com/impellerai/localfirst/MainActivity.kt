package com.impellerai.localfirst

import android.os.Bundle
import android.view.View
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  internal val googleDrive = GoogleDriveAuthorization(this)
  private external fun initTls(context: android.content.Context)

  private external fun authResumed()
  private external fun authPaused()

  override fun onResume() {
    super.onResume()
    authResumed()
  }

  override fun onPause() {
    authPaused()
    super.onPause()
  }

  override fun onNewIntent(intent: android.content.Intent) {
    if (intent.data?.scheme == "msauth") {
      BackupPlugin.receiveDrive(intent.data, packageName)
      return
    }
    super.onNewIntent(intent)
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    // Load the same library as Wry before its startup callbacks can issue HTTPS requests.
    System.loadLibrary("impeller_ai_lib")
    initTls(applicationContext)
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      insets.inset(bars.left, bars.top, bars.right, bars.bottom)
    }
    ViewCompat.requestApplyInsets(content)
  }
}
