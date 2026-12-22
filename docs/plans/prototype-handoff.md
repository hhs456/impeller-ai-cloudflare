 > 歷史交接紀錄。現行開發以 [Roadmap v3](local-first-roadmap.md) 為準。

# Impeller AI 原型交接｜2026-12-23

## 接手後先做什麼

**先和使用者重新規劃，暫停沿用舊 Roadmap 自動往下做。** 這是自用筆記軟體。使用者已多次要求加速交付，先讓自己能實際使用，再依使用經驗微調。上一輪把內部實作與驗證拆成太多關卡，拖慢了可見成果。

- **不要過度驗證。** 沿用已有證據。只針對本次變更做必要檢查，優先排除資料遺失、損毀和跨庫誤寫。一般邊界情境、介面微調及完整平台驗收留到原型可用後。記錄缺口即可，別把每個缺口都變成開工前提。
- **不要無限擴張。** 先說清楚這一版要讓使用者完成哪件事、做到哪裡就停。沒有明確需求，不加新功能、額外架構、通用工具或無關重構。
- **不要一直切片。** 用使用者能操作的完整流程安排工作。內部步驟自行整合，不再新增多層 checkpoint、逐項要求確認或為每個測試提議提交。
- **下一輪先交一份短版取捨建議。** 從 Windows／Android 交替使用、離線筆記與資料保全出發，列出首版必需、可延後、可刪除的工作，以及最快能交付的使用流程。讓使用者決定優先順序，再開始實作。

## 接手現況

專案位於 D:\User\Documents\GitHub\impeller-ai-cloudflare。交接時 main 的 HEAD 是 97b1a28，領先 origin/main 27 個提交，未推送、未部署。**工作樹有未提交的 Windows 還原原型，請保留。** 先看 git status -sb，單看 HEAD 會漏掉這輪成果。使用者尚未授權提交這批變更。

- Phase 1 已完成。Phase 2 已有 SQLite 一致快照、完整備份格式、原生選檔與預檢、置換前自動建立回復點、啟動復原、還原後離線隔離，以及草稿與執行中工作保護。
- **Windows 已串接可操作流程。** 右上角頭像 → 預覽備份檔 → 還原全部資料 → Windows 原生確認 → 完成後退出 → 手動重開。Release EXE 位於 src-tauri/target/release/impeller-ai.exe。還原會取代所有工作區，勿拿正式資料試跑。尚未手動走完產品介面的選檔與確認。
- **Android 仍只有備份與預覽入口。** 已有原生確認視窗程式碼，未註冊置換 IPC。自動核准審查拒絕在 Android 還原實測前直接開放該命令。後續預覽版建置因缺少 WRY_ANDROID_PACKAGE 停止，未產出新版 APK。舊版 APK 在隔離模擬器強制停止後能冷啟動，不能據此宣稱還原成功。隔離模擬器已關閉並清理。
- **自動回復點已有，手動選取與回復介面尚缺。** 簡化增量同步尚未開始。先前提出的「下一步做回復點」只是舊建議，並未決定優先於 Android 或同步。

## 未提交工作在哪裡

| 入口 | 內容 |
|---|---|
| src/App.tsx、src/views/BackupPreview.tsx、src/lib/useBackupRestore.ts、src/lib/useRestorePreparation.ts | 預覽、草稿與工作檢查、還原按鈕及狀態 |
| **src/lib/restore-backup.ts**、src/lib/useBackupRestore.test.ts | 結果判斷與模擬 IPC。前者是未追蹤新檔，保存變更時別漏掉 |
| src-tauri/src/lib.rs、backup_preview.rs 及其 confirmation.rs、windows.rs | Windows 專用命令、原生確認、一次取用、置換與退出 |
| src-tauri/src/local_db/backup/archive/preflight/tests/process_restart.rs | 隔離 Tauri 程序退出與重開 |
| docs/plans/local-first-roadmap.md、docs/architecture/frontend.md、docs/architecture/sync-backup.md | 已更新的進度與實作導引 |

已有證據包括 Windows 隔離 Tauri 隱藏視窗退出與重開、原生確認核心、兩項前端結果處理測試、前端建置與 Windows Release 建置。雙平台互還、實機操作與實際斷電、低空間等缺口留在原有文件，交接後無須重跑整套驗證。

## 不能省略的資料安全與授權界線

本機 SQLite 是正本，基本功能離線可用，同步只能手動觸發。置換由原生端確認並建立回復點，WebView 不得核准。置換成功或結果不明時保持封鎖，重新載入頁面不能解除 RestartRequired。還原後保持離線，不擅自接入外部服務。

沿用 AGENTS.md，繁體中文簡短回報。只用隔離或合成資料。未經明確授權，不安裝或下載相依、不呼叫真實外部服務、不執行破壞性操作、不提交、不推送、不部署。若獲准提交，沿用 Conventional Commits。

[舊 Roadmap](local-first-roadmap-v2.md) 供查閱歷史決策與證據。[架構索引](../architecture/index.md) 供按需查找實作。重新規劃時不必把舊清單逐項搬進新計畫。