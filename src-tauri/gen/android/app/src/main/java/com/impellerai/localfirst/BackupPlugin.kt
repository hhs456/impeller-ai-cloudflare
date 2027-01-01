package com.impellerai.localfirst

import android.app.Activity
import android.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import android.content.Intent
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.util.UUID
import kotlin.concurrent.thread

@TauriPlugin
class BackupPlugin(private val host: Activity) : Plugin(host) {
  @Command
  fun chargingState(invoke: Invoke) {
    val battery = host.getSystemService(android.os.BatteryManager::class.java)
    invoke.resolveObject(if (battery?.isCharging == true) "charging" else "battery")
  }

  @Command
  fun openWebUrl(invoke: Invoke) {
    host.runOnUiThread {
      try {
        val uri = Uri.parse(invoke.getArgs().getString("url"))
        require(uri.scheme in listOf("https", "http") && !uri.host.isNullOrBlank())
        host.startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        invoke.resolveObject("opened")
      } catch (_: Exception) {
        invoke.resolveObject("failed")
      }
    }
  }

  companion object {
    private var pendingDrive: Invoke? = null
    private var expectedState: String? = null

    fun receiveDrive(uri: Uri?, packageName: String) {
      val invoke = pendingDrive ?: return
      if (uri == null || uri.host != packageName ||
          uri.getQueryParameter("state") != expectedState) return
      pendingDrive = null
      expectedState = null
      invoke.resolveObject(uri.toString())
    }
  }

  @Command
  fun driveLogin(invoke: Invoke) {
    host.runOnUiThread {
      try {
        val url = Uri.parse(invoke.getArgs().getString("url"))
        require(url.scheme == "https" && url.host == "login.microsoftonline.com" && pendingDrive == null)
        expectedState = requireNotNull(url.getQueryParameter("state"))
        pendingDrive = invoke
        host.startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE))
        android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
          if (pendingDrive === invoke) {
            pendingDrive = null
            expectedState = null
            invoke.resolveObject("timeout")
          }
        }, 300000L)
      } catch (_: Exception) {
        if (pendingDrive === invoke) pendingDrive = null
        invoke.resolveObject("failed")
      }
    }
  }

  @Command
  fun googleDriveAccess(invoke: Invoke) {
    host.runOnUiThread {
      (host as? MainActivity)?.googleDrive?.start(invoke) ?: invoke.resolveObject("failed")
    }
  }

  private var restoreDialog: AlertDialog? = null

  override fun onPause(activity: AppCompatActivity) {
    restoreDialog?.dismiss()
  }

  @Command
  fun confirmRestore(invoke: Invoke) {
    host.runOnUiThread {
      if (host.isFinishing || host.isDestroyed || restoreDialog != null) {
        invoke.resolveObject("dialog")
        return@runOnUiThread
      }
      var confirmed = false
      try {
        val message = invoke.getArgs().getString("message")
        val embedding = invoke.getArgs().optBoolean("embedding", false)
        val sync = invoke.getArgs().optBoolean("sync", false)
        val operation = invoke.getArgs().optBoolean("operation", false)
        val dialog = AlertDialog.Builder(host)
          .setTitle(if (operation) "Impeller Pages — 確認操作" else if (embedding) "Impeller Pages — 向量索引" else if (sync) "Impeller Pages — 手動同步" else "Impeller Pages — 確認還原")
          .setMessage(message)
          .setNegativeButton("取消", null)
          .setPositiveButton(if (operation) "確認" else if (embedding) "確認建立向量" else if (sync) "確認同步" else "還原全部資料") { _, _ -> confirmed = true }
          .create()
        dialog.setOnDismissListener {
          if (restoreDialog === dialog) {
            restoreDialog = null
            invoke.resolveObject(if (confirmed) "confirmed" else "cancelled")
          }
        }
        restoreDialog = dialog
        dialog.show()
        dialog.getButton(AlertDialog.BUTTON_NEGATIVE).requestFocus()
      } catch (_: Exception) {
        val failed = restoreDialog
        restoreDialog = null
        failed?.dismiss()
        invoke.resolveObject("dialog")
      }
    }
  }

  private external fun writeAttachment(fd: Int): Int
  private external fun writeArchive(fd: Int): Int
  private external fun receiveBackup(fd: Int): Int

  @Command
  fun pickAttachments(invoke: Invoke) {
    val avatar = invoke.getArgs().optBoolean("avatar", false)
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
      addCategory(Intent.CATEGORY_OPENABLE)
      type = if (avatar) "image/*" else "*/*"
      putExtra(Intent.EXTRA_ALLOW_MULTIPLE, !avatar)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    try {
      startActivityForResult(invoke, intent, "attachmentsChosen")
    } catch (_: Exception) {
      invoke.reject("無法開啟選檔器")
    }
  }

  @ActivityCallback
  fun attachmentsChosen(invoke: Invoke, result: ActivityResult) {
    if (result.resultCode != Activity.RESULT_OK) {
      invoke.resolveObject("[]")
      return
    }
    val clip = result.data?.clipData
    val count = clip?.itemCount ?: 1
    val args = invoke.getArgs()
    if (count > args.getInt("count").coerceIn(1, 50)) {
      invoke.reject("超過匯入數量上限")
      return
    }
    thread(name = "attachment-import") {
      val records = org.json.JSONArray()
      val resolver = host.contentResolver
      for (i in 0 until count) {
        val record = org.json.JSONObject()
        val file = java.io.File(host.cacheDir, "impeller-" + UUID.randomUUID() + ".import")
        try {
          val uri = requireNotNull(clip?.getItemAt(i)?.uri ?: result.data?.data)
          require(uri.scheme == "content" && uri.authority != host.packageName + ".fileprovider")
          val name = resolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
            if (it.moveToFirst()) it.getString(0) else null
          } ?: error("missing name")
          record.put("name", name)
          val image = name.substringAfterLast('.').lowercase() in setOf("jpg","jpeg","webp","png")
          val max = args.getInt(if (image) "image" else "document").coerceIn(1, 30) * 1000000
          require(file.createNewFile())
          requireNotNull(resolver.openInputStream(uri)).use { input ->
            file.outputStream().use { out ->
              val buffer = ByteArray(65536)
              var copied = 0
              while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                copied += n
                require(copied <= max)
                out.write(buffer, 0, n)
              }
            }
          }
          record.put("path", file.absolutePath)
        } catch (_: Exception) {
          file.delete()
          record.put("error", "讀取失敗或超過單檔上限")
        }
        records.put(record)
      }
      invoke.resolveObject(records.toString())
    }
  }

  @Command
  fun openBackup(invoke: Invoke) {
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
      addCategory(Intent.CATEGORY_OPENABLE)
      type = "*/*"
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    try {
      startActivityForResult(invoke, intent, "backupChosen")
    } catch (_: Exception) {
      invoke.resolveObject("picker")
    }
  }

  @ActivityCallback
  fun backupChosen(invoke: Invoke, result: ActivityResult) {
    if (result.resultCode == Activity.RESULT_CANCELED) {
      invoke.resolveObject("cancelled")
      return
    }
    val uri = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || uri == null ||
        uri.scheme != "content" || uri.authority == "${host.packageName}.fileprovider") {
      invoke.resolveObject("permission")
      return
    }
    thread(name = "backup-open") {
      val status = try {
        if (!DocumentsContract.isDocumentUri(host, uri)) {
          "permission"
        } else {
          host.contentResolver.openFileDescriptor(uri, "r")?.use {
            if (receiveBackup(it.fd) == 0) "opened" else "read_failed"
          } ?: "read_failed"
        }
      } catch (_: SecurityException) {
        "permission"
      } catch (_: Exception) {
        "read_failed"
      }
      invoke.resolveObject(status)
    }
  }

  @Command
  fun saveBackup(invoke: Invoke) {
    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
      addCategory(Intent.CATEGORY_OPENABLE)
      type = "application/octet-stream"
      putExtra(Intent.EXTRA_TITLE, invoke.getArgs().optString("attachment", "Impeller-${UUID.randomUUID()}.jsonl"))
    }
    try {
      startActivityForResult(invoke, intent, "documentChosen")
    } catch (_: Exception) {
      invoke.resolveObject("picker")
    }
  }

  @ActivityCallback
  fun documentChosen(invoke: Invoke, result: ActivityResult) {
    if (result.resultCode == Activity.RESULT_CANCELED) {
      invoke.resolveObject("cancelled")
      return
    }
    val uri = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || uri == null ||
        uri.scheme != "content" || uri.authority == "${host.packageName}.fileprovider" ||
        !DocumentsContract.isDocumentUri(host, uri)) {
      invoke.resolveObject("permission")
      return
    }
    thread(name = "backup-export") {
      val status = try {
        writeDocument(uri, invoke.getArgs().has("attachment"))
      } catch (_: SecurityException) {
        "permission"
      } catch (e: ErrnoException) {
        if (e.errno == OsConstants.ENOSPC) "space" else "backup_failed"
      } catch (_: Exception) {
        "backup_failed"
      }
      if (status != "saved") {
        // Only the new document returned by ACTION_CREATE_DOCUMENT is eligible.
        val removed = runCatching {
          DocumentsContract.deleteDocument(host.contentResolver, uri)
        }.getOrDefault(false)
        if (!removed) {
          invoke.resolveObject("partial_file")
          return@thread
        }
      }
      invoke.resolveObject(status)
    }
  }

  private fun writeDocument(uri: Uri, attachment: Boolean): String {
    val output = host.contentResolver.openFileDescriptor(uri, "wt") ?: return "backup_failed"
    output.use {
      val fd = it.fileDescriptor
      val duplicate = ParcelFileDescriptor.dup(fd).detachFd()
      val status = when (if (attachment) writeAttachment(duplicate) else writeArchive(duplicate)) {
        0 -> "saved"
        2 -> "space"
        3 -> "permission"
        else -> "backup_failed"
      }
      if (status != "saved") {
        it.closeWithError("Incomplete backup")
      } else if (OsConstants.S_ISREG(Os.fstat(fd).st_mode)) {
        Os.fsync(fd)
      }
      return status
    }
  }
}
