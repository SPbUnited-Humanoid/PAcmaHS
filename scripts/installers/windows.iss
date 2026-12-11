[Setup]
AppId=local.pacmahs.desktop
AppName=PAcmaHS
AppVersion={#Version}
AppPublisher=SPbUnited-Humanoid
AppPublisherURL=https://github.com/SPbUnited-Humanoid/PAcmaHS
DefaultDirName={userpf}\PAcmaHS
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableWelcomePage=no
PrivilegesRequired=lowest
MinVersion=10.0
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
WizardStyle=modern dynamic windows11
SetupIconFile=..\..\src-tauri\icons\icon.ico
UninstallDisplayIcon={app}\pacmahs.exe
OutputDir={#OutputDir}
OutputBaseFilename=PAcmaHS_{#Version}_x64-setup
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"

[CustomMessages]
english.RuntimeFailed=Microsoft Edge WebView2 Runtime could not be installed. Connect to the internet and run Setup again. If Windows has a restart pending, restart first.
russian.RuntimeFailed=Не удалось установить Microsoft Edge WebView2 Runtime. Подключитесь к интернету и запустите установщик снова. Если Windows ожидает перезагрузки, сначала перезагрузите компьютер.
english.LegacyConflict=Remove the previous PAcmaHS installation from Installed apps before continuing. Keep the application data when uninstalling.
russian.LegacyConflict=Удалите предыдущую версию PAcmaHS через список установленных приложений. При удалении сохраните данные приложения.
english.LegacyFailed=The new version is installed. The previous PAcmaHS installation could not be removed. Close the previous version and run Setup again.
russian.LegacyFailed=Новая версия установлена. Не удалось удалить предыдущую версию PAcmaHS. Закройте её и запустите установщик снова.

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked

[Files]
Source: "{#Payload}\pacmahs.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Payload}\pacmahs-k1-sdk-reader.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Payload}\licenses\*"; DestDir: "{app}\licenses"
Source: "{#Resources}\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion
Source: "{#WebViewInstaller}"; DestName: "MicrosoftEdgeWebview2Setup.exe"; Flags: dontcopy noencryption

[Icons]
Name: "{userprograms}\PAcmaHS"; Filename: "{app}\pacmahs.exe"
Name: "{userdesktop}\PAcmaHS"; Filename: "{app}\pacmahs.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\pacmahs.exe"; Description: "{cm:LaunchProgram,PAcmaHS}"; Flags: nowait postinstall skipifsilent; Check: CanLaunchApp

[Code]
const
  WebViewKey = 'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  LegacyKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\PAcmaHS';

var
  LegacyUninstaller: String;
  LegacyRemovalFailed: Boolean;

function CanLaunchApp: Boolean;
begin
  Result := not LegacyRemovalFailed;
end;

function GetCustomSetupExitCode: Integer;
begin
  { Inno treats ssPostInstall exceptions as nonfatal. }
  if LegacyRemovalFailed then Result := 100
  else Result := 0;
end;

function RuntimeVersionExists(Root: Integer): Boolean;
var
  VersionString: String;
begin
  Result := RegQueryStringValue(Root, WebViewKey, 'pv', VersionString) and
    (VersionString <> '') and (VersionString <> '0.0.0.0');
end;

function HasWebView2: Boolean;
begin
  Result := RuntimeVersionExists(HKLM32) or RuntimeVersionExists(HKCU);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  InstallLocation, AppDir, OldDir: String;
  ExitCode: Integer;
begin
  Result := '';
  LegacyUninstaller := '';
  if RegKeyExists(HKCU, LegacyKey) then begin
    if not RegQueryStringValue(HKCU, LegacyKey, 'InstallLocation', InstallLocation) then begin
      Result := CustomMessage('LegacyConflict');
      Exit;
    end;
    OldDir := AddBackslash(ExpandFileName(RemoveQuotes(InstallLocation)));
    AppDir := AddBackslash(ExpandFileName(ExpandConstant('{app}')));
    { Keep the new payload out of the directory the old uninstaller deletes. }
    if (Pos(Lowercase(OldDir), Lowercase(AppDir)) = 1) or
       (Pos(Lowercase(AppDir), Lowercase(OldDir)) = 1) or
       not FileExists(OldDir + 'pacmahs.exe') or
       not FileExists(OldDir + 'uninstall.exe') then begin
      Result := CustomMessage('LegacyConflict');
      Exit;
    end;
    LegacyUninstaller := OldDir + 'uninstall.exe';
  end;

  if HasWebView2 then begin
    Log('WebView2 Runtime is already installed; skipping bootstrapper.');
    Exit;
  end;
  Log('WebView2 Runtime is missing; starting the Microsoft bootstrapper.');
  ExtractTemporaryFile('MicrosoftEdgeWebview2Setup.exe');
  if not Exec(ExpandConstant('{tmp}\MicrosoftEdgeWebview2Setup.exe'),
    '/silent /install', '', SW_HIDE, ewWaitUntilTerminated, ExitCode) or
    not HasWebView2 then begin
    Log(Format('WebView2 installation exit code: %d', [ExitCode]));
    Result := CustomMessage('RuntimeFailed');
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ExitCode: Integer;
  LegacyDir, TemporaryUninstaller, Failure: String;
begin
  if (CurStep <> ssPostInstall) or (LegacyUninstaller = '') then Exit;
  LegacyDir := ExtractFileDir(LegacyUninstaller);
  TemporaryUninstaller := ExpandConstant('{tmp}\pacmahs-legacy-uninstall.exe');
  { NSIS normally forks a temporary copy. Run our own copy so Exec waits for
    the actual uninstall. The final _?= path is unquoted, even with spaces.
    Without /DELETEAPPDATA the WebView profile survives. }
  Failure := '';
  if not CopyFile(LegacyUninstaller, TemporaryUninstaller, True) then
    Failure := 'Could not copy the legacy uninstaller.'
  else if not Exec(TemporaryUninstaller, '/S _?=' + LegacyDir, '', SW_HIDE, ewWaitUntilTerminated, ExitCode) then
    Failure := 'Could not start the legacy uninstaller: ' + SysErrorMessage(ExitCode)
  else if ExitCode <> 0 then
    Failure := Format('Legacy uninstaller exited with code %d.', [ExitCode])
  else if RegKeyExists(HKCU, LegacyKey) or FileExists(LegacyUninstaller) or
    FileExists(AddBackslash(LegacyDir) + 'pacmahs.exe') then
    Failure := 'The legacy installation still has files or an uninstall entry.';

  if Failure <> '' then begin
    LegacyRemovalFailed := True;
    Log(Failure);
    SuppressibleMsgBox(CustomMessage('LegacyFailed'), mbError, MB_OK, IDOK);
  end;
end;

procedure RegisterExtraCloseApplicationsResources;
begin
  if LegacyUninstaller <> '' then
    RegisterExtraCloseApplicationsResource(False, ExtractFileDir(LegacyUninstaller) + '\pacmahs.exe');
end;
