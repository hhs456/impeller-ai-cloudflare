; Only change the current-user default. Preserve explicit /D and custom paths.
!define MUI_CUSTOMFUNCTION_GUIINIT ImpellerDefaultDirectory

!macro NSIS_HOOK_PREFINISHPAGE
  Function ImpellerDefaultDirectory
    ${If} $CmdLineInstallDir == ""
    ${AndIf} $INSTDIR == "$LOCALAPPDATA\Impeller Pages"
      StrCpy $INSTDIR "$LOCALAPPDATA\ImpellerPages"
    ${EndIf}
  FunctionEnd
!macroend

; Silent installs skip .onGUIInit.
!macro NSIS_HOOK_PREINSTALL
  ${If} ${Silent}
    Call ImpellerDefaultDirectory
    SetOutPath $INSTDIR
  ${EndIf}
!macroend