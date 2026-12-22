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
        val sync = invoke.getArgs().optBoolean("sync", false)
        val dialog = AlertDialog.Builder(host)
          .setTitle(if (sync) "Impeller AI — 手動同步" else "Impeller AI — 確認還原")
          .setMessage(message)
          .setNegativeButton("取消", null)
          .setPositiveButton(if (sync) "確認同步" else "還原全部資料") { _, _ -> confirmed = true }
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

  private external fun writeArchive(fd: Int): Int
  private external fun receiveBackup(fd: Int): Int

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
      putExtra(Intent.EXTRA_TITLE, "Impeller-${UUID.randomUUID()}.jsonl")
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
        writeDocument(uri)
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

  private fun writeDocument(uri: Uri): String {
    val output = host.contentResolver.openFileDescriptor(uri, "wt") ?: return "backup_failed"
    output.use {
      val fd = it.fileDescriptor
      val status = when (writeArchive(ParcelFileDescriptor.dup(fd).detachFd())) {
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
