; Axo Host per-user installer (Inno Setup 6).
; Built by windows/installer/build.ps1, which stages .payload and wraps this
; setup in the public axo-setup-<ver>-<sha12>-x86_64-pc-windows-gnu.exe launcher.

#ifndef AxoVersion
  #define AxoVersion "0.0"
#endif
#ifndef AxoAppVersion
  #define AxoAppVersion "0.0.0"
#endif
#ifndef AxoCommit
  #define AxoCommit "0000000000000000000000000000000000000000"
#endif
#ifndef AxoCommit12
  #define AxoCommit12 "000000000000"
#endif
#ifndef AxoAxodBuild
  #define AxoAxodBuild "1"
#endif
#ifndef AxoVersionInfo
  #define AxoVersionInfo "0.0.0.0"
#endif

[Setup]
AppId=dev.leostera.axo.windows.host
AppName=Axo Host
AppVersion={#AxoAppVersion}
AppVerName=Axo Host {#AxoAppVersion}
AppPublisher=Axo
AppPublisherURL=https://axo.leostera.dev
AppSupportURL=https://axo.leostera.dev
AppUpdatesURL=https://axo.leostera.dev
VersionInfoCompany=Axo
VersionInfoDescription=Axo Host installer
VersionInfoProductName=Axo Host
VersionInfoProductVersion={#AxoAppVersion}
VersionInfoVersion={#AxoVersionInfo}
DefaultDirName={localappdata}\Programs\Axo
DefaultGroupName=Axo Host
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=.inner
OutputBaseFilename=AxoHost-Setup
SetupIconFile=Axo.ico
UninstallDisplayIcon={app}\Axo.ico
UninstallDisplayName=Axo Host
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=no
RestartApplications=no

#ifdef AxoSign
SignTool=axo
SignedUninstaller=yes
#endif

[Files]
Source: ".payload\axod.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: ".payload\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: ".payload\licenses\*"; DestDir: "{app}\licenses"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "Axo.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "axo-host.ps1"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\Axo Host"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\axo-host.ps1"" status -Pause"; WorkingDir: "{app}"; IconFilename: "{app}\Axo.ico"; Comment: "Axo Host status and pairing"

[Registry]
Root: HKCU; Subkey: "Software\Axo\Host"; ValueType: string; ValueName: "InstallDir"; ValueData: "{app}"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Axo\Host"; ValueType: string; ValueName: "Version"; ValueData: "{#AxoVersion}"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Axo\Host"; ValueType: string; ValueName: "Commit"; ValueData: "{#AxoCommit}"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Axo\Host"; ValueType: string; ValueName: "AxodBuild"; ValueData: "{#AxoAxodBuild}"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Axo\Host"; ValueType: string; ValueName: "TaskName"; ValueData: "{code:GetTaskName}"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Axo\Host"; ValueType: string; ValueName: "ServerDir"; ValueData: "{code:GetServerDir}"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Axo\Host"; ValueType: string; ValueName: "Pipe"; ValueData: "{code:GetPipe}"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Axo\Host"; ValueType: string; ValueName: "Codex"; ValueData: "{code:GetCodex}"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Axo\Host"; ValueType: string; ValueName: "RelayUrl"; ValueData: "{code:GetRelayUrl}"; Flags: uninsdeletevalue

[UninstallRun]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\axo-host.ps1"" uninstall"; Flags: runhidden waituntilterminated; RunOnceId: "AxoHostUninstall"

[Code]
var
  PairPage: TInputQueryWizardPage;
  NeedPairPage: Boolean;
  PairCode: String;
  TaskNameValue: String;
  ServerDirValue: String;
  PipeValue: String;
  CodexValue: String;
  RelayUrlValue: String;
  PostInstallError: String;
  PostInstallExitCode: Integer;

function TrimText(const Value: String): String;
var
  S: String;
  First, Last: Integer;
begin
  S := Value;
  First := 1;
  Last := Length(S);
  while (First <= Last) and (S[First] <= ' ') do Inc(First);
  while (Last >= First) and (S[Last] <= ' ') do Dec(Last);
  Result := Copy(S, First, Last - First + 1);
end;

function StripQuotes(const Value: String): String;
var
  S: String;
begin
  S := TrimText(Value);
  if (Length(S) >= 2) and (S[1] = '"') and (S[Length(S)] = '"') then
    S := Copy(S, 2, Length(S) - 2);
  Result := TrimText(S);
end;

function ParamOr(const Name, Default: String): String;
var
  Value: String;
begin
  Value := StripQuotes(ExpandConstant('{param:' + Name + '|' + Default + '}'));
  if Value = '' then Value := Default;
  Result := Value;
end;

function ValidPairCode(const Code: String): Boolean;
var
  Alphabet, Up: String;
  I: Integer;
begin
  Alphabet := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  Result := False;
  Up := Uppercase(TrimText(Code));
  if Length(Up) <> 9 then Exit;
  if Up[5] <> '-' then Exit;
  for I := 1 to 9 do begin
    if I = 5 then Continue;
    if Pos(Up[I], Alphabet) = 0 then Exit;
  end;
  Result := True;
end;

function NextToken(const S: String; var Index: Integer; var Token: String): Boolean;
var
  C: Char;
  InQuote: Boolean;
begin
  Token := '';
  while (Index <= Length(S)) and (S[Index] <= ' ') do Inc(Index);
  if Index > Length(S) then begin
    Result := False;
    Exit;
  end;
  InQuote := False;
  while Index <= Length(S) do begin
    C := S[Index];
    if C = '"' then begin
      InQuote := not InQuote;
      Inc(Index);
    end else if (not InQuote) and (C <= ' ') then begin
      Break;
    end else begin
      Token := Token + C;
      Inc(Index);
    end;
  end;
  Result := Token <> '';
end;

procedure ParsePairArguments;
var
  Tail, Token, Value, Low: String;
  Index: Integer;
  PairRequested: Boolean;
begin
  PairRequested := False;
  Tail := GetCmdTail();
  Index := 1;
  while NextToken(Tail, Index, Token) do begin
    Low := Lowercase(Token);
    if (Low = '--pair-code') or (Low = '-pair-code') or (Low = '/pair-code') then begin
      if NextToken(Tail, Index, Value) then PairCode := TrimText(Value);
    end else if Copy(Low, 1, 12) = '--pair-code=' then begin
      PairCode := TrimText(Copy(Token, 13, Length(Token)));
    end else if Copy(Low, 1, 11) = '/pair-code=' then begin
      PairCode := TrimText(Copy(Token, 12, Length(Token)));
    end else if (Low = '--pair') or (Low = '-pair') or (Low = '/pair') then begin
      PairRequested := True;
    end else if Copy(Low, 1, 7) = '--pair=' then begin
      PairRequested := True;
      PairCode := TrimText(Copy(Token, 8, Length(Token)));
    end;
  end;
  if PairCode = '' then begin
    Value := StripQuotes(ExpandConstant('{param:PAIRCODE|}'));
    if Value <> '' then PairCode := Value;
  end;
  if PairCode <> '' then PairCode := Uppercase(PairCode);
  NeedPairPage := PairRequested and (PairCode = '');
end;

function GetTaskName(Param: String): String;
begin
  Result := TaskNameValue;
end;

function GetServerDir(Param: String): String;
begin
  Result := ServerDirValue;
end;

function GetPipe(Param: String): String;
begin
  Result := PipeValue;
end;

function GetCodex(Param: String): String;
begin
  Result := CodexValue;
end;

function GetRelayUrl(Param: String): String;
begin
  Result := RelayUrlValue;
end;

function InitializeSetup(): Boolean;
begin
  TaskNameValue := ParamOr('TASKNAME', 'Axo Host');
  ServerDirValue := ParamOr('SERVERDIR', '');
  PipeValue := ParamOr('PIPE', '');
  CodexValue := ParamOr('CODEX', 'codex');
  RelayUrlValue := ParamOr('RELAYURL', '');
  PairCode := '';
  NeedPairPage := False;
  ParsePairArguments();

  if (PairCode <> '') and (not ValidPairCode(PairCode)) then begin
    SuppressibleMsgBox('The pairing code is invalid. Use the XXXX-YYYY code from your Axo account.', mbError, MB_OK, MB_OK);
    Result := False;
    Exit;
  end;
  if NeedPairPage and WizardSilent() then begin
    SuppressibleMsgBox('--pair requires a code in silent mode. Use --pair-code XXXX-YYYY.', mbError, MB_OK, MB_OK);
    Result := False;
    Exit;
  end;
  Result := True;
end;

procedure InitializeWizard;
begin
  if NeedPairPage then begin
    PairPage := CreateInputQueryPage(wpSelectDir,
      'Pair this PC',
      'Link this PC to your Axo account',
      'Enter the one-time XXXX-YYYY pairing code from a signed-in Axo client. You can also pair later with axo-host.ps1 pair or by rerunning setup with --pair-code.');
    PairPage.Add('Pairing code:', False);
  end;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if NeedPairPage and (CurPageID = PairPage.ID) then begin
    PairCode := Uppercase(TrimText(PairPage.Values[0]));
    if not ValidPairCode(PairCode) then begin
      MsgBox('Enter the XXXX-YYYY pairing code from your Axo account.', mbError, MB_OK);
      Result := False;
    end;
  end;
end;

function RunHostHelperAt(const Dir, CommandLine: String; var ExitCode: Integer): Boolean;
var
  Params: String;
begin
  Params := '-NoProfile -ExecutionPolicy Bypass -File "' + Dir + '\axo-host.ps1" ' + CommandLine;
  Result := Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Params,
    Dir, SW_HIDE, ewWaitUntilTerminated, ExitCode);
  if Result then
    Log('axo-host.ps1 ' + CommandLine + ' -> ' + IntToStr(ExitCode))
  else
    Log('axo-host.ps1 ' + CommandLine + ' could not start: ' + SysErrorMessage(ExitCode));
end;

function RunHostHelper(const CommandLine: String; var ExitCode: Integer): Boolean;
begin
  Result := RunHostHelperAt(ExpandConstant('{app}'), CommandLine, ExitCode);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
  OldDir, LowRelay, HostPart: String;
begin
  Result := '';
  NeedsRestart := False;

  if TrimText(TaskNameValue) = '' then begin
    Result := 'The scheduled task name cannot be empty.';
    Exit;
  end;
  if (Pos(#13, TaskNameValue) > 0) or (Pos(#10, TaskNameValue) > 0) then begin
    Result := 'The scheduled task name cannot contain a line break.';
    Exit;
  end;
  if ServerDirValue <> '' then begin
    if (Copy(ServerDirValue, 1, 2) <> '\\') and
       not ((Length(ServerDirValue) >= 3) and (ServerDirValue[2] = ':') and
            ((ServerDirValue[3] = '\') or (ServerDirValue[3] = '/'))) then begin
      Result := 'The server directory must be an absolute path.';
      Exit;
    end;
  end;
  if (PipeValue <> '') and (Copy(Lowercase(PipeValue), 1, 9) <> '\\.\pipe\') then begin
    Result := 'The pipe must be a local Windows named pipe such as \\.\pipe\Axo-<SID>.';
    Exit;
  end;
  if RelayUrlValue <> '' then begin
    LowRelay := Lowercase(RelayUrlValue);
    if (Copy(LowRelay, 1, 8) = 'https://') or (Copy(LowRelay, 1, 6) = 'wss://') then begin
      // Remote relays require TLS.
    end else if Copy(LowRelay, 1, 7) = 'http://' then begin
      HostPart := Copy(LowRelay, 8, Length(LowRelay));
      if not ((Copy(HostPart, 1, 4) = '127.') or (Copy(HostPart, 1, 9) = 'localhost') or (Copy(HostPart, 1, 5) = '[::1]')) then begin
        Result := 'Plain HTTP relay URLs are allowed only for loopback relays.';
        Exit;
      end;
    end else if Copy(LowRelay, 1, 5) = 'ws://' then begin
      HostPart := Copy(LowRelay, 6, Length(LowRelay));
      if not ((Copy(HostPart, 1, 4) = '127.') or (Copy(HostPart, 1, 9) = 'localhost') or (Copy(HostPart, 1, 5) = '[::1]')) then begin
        Result := 'Plain WS relay URLs are allowed only for loopback relays.';
        Exit;
      end;
    end else begin
      Result := 'The relay URL must use https (plain http is allowed only for loopback).';
      Exit;
    end;
  end;

  OldDir := '';
  RegQueryStringValue(HKCU, 'Software\Axo\Host', 'InstallDir', OldDir);
  if (OldDir <> '') and (Uppercase(OldDir) <> Uppercase(ExpandConstant('{app}'))) then begin
    if FileExists(OldDir + '\axo-host.ps1') and FileExists(OldDir + '\axod.exe') then begin
      RunHostHelperAt(OldDir, 'uninstall', Code);
    end;
  end else if FileExists(ExpandConstant('{app}\axo-host.ps1')) and FileExists(ExpandConstant('{app}\axod.exe')) then begin
    RunHostHelperAt(ExpandConstant('{app}'), 'uninstall', Code);
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Code: Integer;
  AppDir: String;
begin
  if CurStep = ssPostInstall then begin
    AppDir := ExpandConstant('{app}');
    RegWriteStringValue(HKCU, 'Software\Axo\Host', 'InstallDir', AppDir);
    RegWriteStringValue(HKCU, 'Software\Axo\Host', 'TaskName', TaskNameValue);
    RegWriteStringValue(HKCU, 'Software\Axo\Host', 'ServerDir', ServerDirValue);
    RegWriteStringValue(HKCU, 'Software\Axo\Host', 'Pipe', PipeValue);
    RegWriteStringValue(HKCU, 'Software\Axo\Host', 'Codex', CodexValue);
    RegWriteStringValue(HKCU, 'Software\Axo\Host', 'RelayUrl', RelayUrlValue);

    if (not RunHostHelper('register', Code)) or (Code <> 0) then begin
      PostInstallError := 'Could not register Axo Host autostart.';
      PostInstallExitCode := 10;
    end else if (not RunHostHelper('start', Code)) or (Code <> 0) then begin
      PostInstallError := 'Axo Host was installed but axod did not start. Check the logs under the server directory.';
      PostInstallExitCode := 11;
    end else if PairCode <> '' then begin
      if (not RunHostHelper('pair -Code ' + PairCode, Code)) or (Code <> 0) then begin
        PostInstallError := 'Axo Host was installed but pairing failed. Run the Start menu shortcut or axo-host.ps1 pair to retry.';
        PostInstallExitCode := 12;
      end;
    end;

    if PostInstallError <> '' then begin
      Log(PostInstallError);
      SuppressibleMsgBox(PostInstallError, mbError, MB_OK, MB_OK);
    end;
  end;
end;

function GetCustomSetupExitCode: Integer;
begin
  Result := PostInstallExitCode;
end;
