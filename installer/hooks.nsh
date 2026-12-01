; Capture the previous preference before the v1.0 uninstaller removes its verbs.
; Keep electron-builder's standard installer/uninstaller generation. Only the
; checked installation section is resolved from our generated include directory.
!macro customHeader
  !addincludedir "${PROJECT_DIR}\node_modules\app-builder-lib\templates\nsis"
  !cd "${PROJECT_DIR}\installer\generated"
  ShowInstDetails show
!macroend

!macro customInit
  Push $0
  DeleteRegValue HKCU "Software\HEIC2JPG" "RestoreContextMenu"
  ReadRegStr $0 HKCU "Software\Classes\SystemFileAssociations\.heic\shell\HEIC2JPG\command" ""
  ${If} $0 != ""
    WriteRegDWORD HKCU "Software\HEIC2JPG" "RestoreContextMenu" 1
  ${EndIf}
  Pop $0
!macroend

!macro HEIC2JPGQuickVerb key title arguments
  WriteRegStr HKCU "${key}" "" "${title}"
  WriteRegStr HKCU "${key}" "Icon" '"$INSTDIR\HEIC2JPG.exe",0'
  WriteRegStr HKCU "${key}" "MultiSelectModel" "Player"
  WriteRegStr HKCU "${key}\command" "" '"$INSTDIR\HEIC2JPG.exe" ${arguments}'
!macroend

!macro HEIC2JPGFolderVerb key title arguments
  WriteRegStr HKCU "${key}" "" "${title}"
  WriteRegStr HKCU "${key}" "Icon" '"$INSTDIR\HEIC2JPG.exe",0'
  DeleteRegValue HKCU "${key}" "MultiSelectModel"
  WriteRegStr HKCU "${key}\command" "" '"$INSTDIR\HEIC2JPG.exe" ${arguments}'
!macroend

!macro customInstall
  Push $0
  SetDetailsPrint both
  DetailPrint "Restoring Windows Explorer conversion commands..."
  !insertmacro MUI_HEADER_TEXT "Configuring Explorer integration" "Restoring your right-click preferences and finalizing installation."
  ReadRegDWORD $0 HKCU "Software\HEIC2JPG" "RestoreContextMenu"
  ${If} $0 == 1
    !insertmacro HEIC2JPGQuickVerb "Software\Classes\SystemFileAssociations\.heic\shell\HEIC2JPG" "Convert to JPG" '--convert "%1"'
    !insertmacro HEIC2JPGFolderVerb "Software\Classes\SystemFileAssociations\.heic\shell\HEIC2JPG.Folder" "Convert all HEIC in this folder" '--convert-folder-of "%1"'
    !insertmacro HEIC2JPGQuickVerb "Software\Classes\SystemFileAssociations\.heif\shell\HEIC2JPG" "Convert to JPG" '--convert "%1"'
    !insertmacro HEIC2JPGFolderVerb "Software\Classes\SystemFileAssociations\.heif\shell\HEIC2JPG.Folder" "Convert all HEIC in this folder" '--convert-folder-of "%1"'
    !insertmacro HEIC2JPGFolderVerb "Software\Classes\Directory\shell\HEIC2JPG" "Convert all HEIC in this folder" '--convert-folder "%V"'
    !insertmacro HEIC2JPGFolderVerb "Software\Classes\Directory\Background\shell\HEIC2JPG" "Convert all HEIC in this folder" '--convert-folder "%V"'
    !insertmacro HEIC2JPGFolderVerb "Software\Classes\Folder\shell\HEIC2JPG" "Convert all HEIC in this folder" '--convert-folder "%1"'
    WriteRegStr HKCU "Software\Classes\CLSID\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}\InprocServer32" "" ""
    WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer" "MultipleInvokePromptMinimum" 500
  ${EndIf}
  DeleteRegValue HKCU "Software\HEIC2JPG" "RestoreContextMenu"
  DeleteRegKey /ifempty HKCU "Software\HEIC2JPG"
  DetailPrint "HEIC2JPG installation completed successfully."
  Pop $0
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.heic\shell\HEIC2JPG"
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.heic\shell\HEIC2JPG.Folder"
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.heif\shell\HEIC2JPG"
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.heif\shell\HEIC2JPG.Folder"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\HEIC2JPG"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\HEIC2JPG"
  DeleteRegKey HKCU "Software\Classes\Folder\shell\HEIC2JPG"
  DeleteRegKey HKCU "Software\Classes\CLSID\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}"
  DeleteRegKey /ifempty HKCU "Software\HEIC2JPG"
  ${EndIf}
!macroend
