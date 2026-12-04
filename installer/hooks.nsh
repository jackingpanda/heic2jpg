; Preserve explicit user opt-out across upgrades while enabling Explorer verbs by default on fresh installs.
; Keep electron-builder's standard installer/uninstaller generation. Only the
; checked installation section is resolved from our generated include directory.
!macro customHeader
  !addincludedir "${PROJECT_DIR}\node_modules\app-builder-lib\templates\nsis"
  !cd "${PROJECT_DIR}\installer\generated"
  ShowInstDetails show
!macroend

!macro customInit
  Push $0
  Push $1
  DeleteRegValue HKCU "Software\HEIC2JPG" "RestoreContextMenu"
  ReadRegDWORD $0 HKCU "Software\HEIC2JPG" "ContextMenuDisabled"
  ${If} $0 != 1
    ${If} ${FileExists} "$INSTDIR\HEIC2JPG.exe"
      ReadRegStr $1 HKCU "Software\Classes\SystemFileAssociations\.heic\shell\HEIC2JPG\command" ""
      ${If} $1 == ""
        WriteRegDWORD HKCU "Software\HEIC2JPG" "ContextMenuDisabled" 1
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!define HEIC2JPG_DROP_TARGET_CLSID "{8D7E4A62-5F3C-4B9E-9A1D-3C8F7E2B6104}"

!macro HEIC2JPGQuickVerb key title arguments
  WriteRegStr HKCU "${key}" "" "${title}"
  WriteRegStr HKCU "${key}" "Icon" '"$INSTDIR\HEIC2JPG.exe",0'
  WriteRegStr HKCU "${key}" "MultiSelectModel" "Player"
  WriteRegStr HKCU "${key}\command" "" '"$INSTDIR\HEIC2JPG.exe" ${arguments}'
  WriteRegStr HKCU "${key}\DropTarget" "Clsid" "${HEIC2JPG_DROP_TARGET_CLSID}"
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
  ReadRegDWORD $0 HKCU "Software\HEIC2JPG" "ContextMenuDisabled"
  ${If} $0 != 1
    DetailPrint "Registering Windows Explorer conversion commands..."
    !insertmacro MUI_HEADER_TEXT "Configuring Explorer integration" "Adding right-click conversion commands and finalizing installation."
    !insertmacro HEIC2JPGQuickVerb "Software\Classes\SystemFileAssociations\.heic\shell\HEIC2JPG" "Convert to JPG" '--convert "%1"'
    !insertmacro HEIC2JPGFolderVerb "Software\Classes\SystemFileAssociations\.heic\shell\HEIC2JPG.Folder" "Convert all HEIC in this folder" '--convert-folder-of "%1"'
    !insertmacro HEIC2JPGQuickVerb "Software\Classes\SystemFileAssociations\.heif\shell\HEIC2JPG" "Convert to JPG" '--convert "%1"'
    !insertmacro HEIC2JPGFolderVerb "Software\Classes\SystemFileAssociations\.heif\shell\HEIC2JPG.Folder" "Convert all HEIC in this folder" '--convert-folder-of "%1"'
    !insertmacro HEIC2JPGFolderVerb "Software\Classes\Directory\shell\HEIC2JPG" "Convert all HEIC in this folder" '--convert-folder "%V"'
    !insertmacro HEIC2JPGFolderVerb "Software\Classes\Directory\Background\shell\HEIC2JPG" "Convert all HEIC in this folder" '--convert-folder "%V"'
    !insertmacro HEIC2JPGFolderVerb "Software\Classes\Folder\shell\HEIC2JPG" "Convert all HEIC in this folder" '--convert-folder "%1"'
    WriteRegStr HKCU "Software\Classes\CLSID\${HEIC2JPG_DROP_TARGET_CLSID}" "" "HEIC2JPG DropTarget"
    WriteRegStr HKCU "Software\Classes\CLSID\${HEIC2JPG_DROP_TARGET_CLSID}\LocalServer32" "" '"$INSTDIR\resources\HEIC2JPG-Shell.exe"'
  ${Else}
    DetailPrint "Preserving disabled Windows Explorer integration preference..."
    !insertmacro MUI_HEADER_TEXT "Configuring Explorer integration" "Preserving your right-click preferences and finalizing installation."
  ${EndIf}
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
  DeleteRegKey HKCU "Software\Classes\CLSID\${HEIC2JPG_DROP_TARGET_CLSID}"
  DeleteRegKey HKCU "Software\HEIC2JPG"
  ${EndIf}
!macroend
