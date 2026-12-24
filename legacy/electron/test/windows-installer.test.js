'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs/promises');const path=require('node:path');const os=require('node:os');const {execFileSync}=require('node:child_process');
const tool=name=>{try{execFileSync(name,['--help'],{stdio:'ignore'});return true;}catch(error){return error.code!=='ENOENT';}};
test('Windows MSI has first-install options, directory recovery, and post-install shortcut selection',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sonac-msi-options-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));const source=path.join(dir,'source'),tables=path.join(dir,'tables');await fs.mkdir(path.join(source,'resources'),{recursive:true});await fs.mkdir(tables);
 await fs.writeFile(path.join(source,'sonac launcher.exe'),'fixture');await fs.copyFile(require.resolve('../../../src/ui/assets/app.ico'),path.join(source,'SonacLauncher.ico'));await fs.copyFile(require.resolve('../scripts/windows-shortcut.ps1'),path.join(source,'resources/windows-shortcut.ps1'));
 const {writeMsiSource,writeUninstallAction,writeShortcutProperties}=await import('../scripts/windows-msi.mjs');const {writeInstallerUI,firstInstall}=await import('../scripts/windows-installer-ui.mjs');
 const wxs=path.join(dir,'fixture.wxs');await writeMsiSource(source,wxs,{name:'sonac launcher',version:'0.4.12'});const imports=await writeInstallerUI(tables);const action=path.join(tables,'CustomAction.idt');await writeUninstallAction(action);const shortcutProperties=path.join(tables,'MsiShortcutProperty.idt');await writeShortcutProperties(shortcutProperties,'kr.sonac.launcher');
 const rows=name=>fs.readFile(path.join(tables,name+'.idt'),'utf8');
 assert.match(firstInstall,/UILevel = 5/u);for(const condition of ['NOT Installed','NOT SONAC_OLD_VERSION','NOT SONAC_UPDATE','NOT REMOVE'])assert(firstInstall.includes(condition));
 assert.match(await rows('Control'),/SonacFinished\tDesktop\tCheckBox/u);assert.match(await rows('ControlEvent'),/DoAction\tCreateDesktopShortcut/u);
 assert.match(await rows('InstallUISequence'),/SonacFinished\t[^\r\n]+\t-1/u);assert.match(await rows('CustomAction'),/-Mode Create/u);
 const xml=await fs.readFile(wxs,'utf8');assert.match(xml,/Name="InstallLocation" Value="\[INSTALLFOLDER\]"/u);assert.match(xml,/RestoreInstallLocation" Sequence="750"/u);
 if(!['wixl','msibuild','msiinfo'].every(tool)){t.diagnostic('MSI compiler unavailable; generated source and tables validated.');return;}
 const msi=path.join(dir,'fixture.msi');execFileSync('wixl',['-a','x64','-o',msi,wxs],{cwd:source});execFileSync('msibuild',[msi,...imports.flatMap(f=>['-i',f]),'-i',action,'-i',shortcutProperties]);
 const readTable=name=>execFileSync('msiinfo',['export',msi,name],{encoding:'utf8'});
 const properties=readTable('Property');
 assert.match(properties,/ProductVersion\t0\.4\.12/u);
 for(const name of ['ProductCode','UpgradeCode','ProductName','Manufacturer','ARPPRODUCTICON','SonacUninstallScript'])assert(properties.includes(name+'\t'),name+' retained');
 assert.match(properties,/DefaultUIFont\tSonacNormal/u);assert.match(properties,/SONAC_DESKTOP_SHORTCUT\t1/u);
 assert.match(readTable('Dialog'),/소낙 런처 설치 완료/u);assert.match(readTable('RegLocator'),/InstallLocation/u);
 assert.match(readTable('InstallExecuteSequence'),/RestoreInstallLocation\t[^\r\n]+\t750/u);
 assert.match(readTable('MsiShortcutProperty'),/System\.AppUserModel\.RelaunchIconResource/u);assert(readTable('MsiShortcutProperty').includes('[LocalAppDataFolder]SonacLauncher\\Assets\\launcher.ico,0'));
 assert.match(readTable('CustomAction'),/MaintainDesktopShortcut/u);assert.match(readTable('ControlEvent'),/SetTargetPath\tINSTALLFOLDER/u);
});
test('Windows update helper keeps the running install directory and skips setup dialogs',async()=>{
 const source=await fs.readFile(require.resolve('../src/updates/updater'),'utf8');
 assert.match(source,/\[string\]\$InstalledExecutable/u);assert.match(source,/\$installed = \$InstalledExecutable/u);
 assert.match(source,/SONAC_UPDATE=1 INSTALLFOLDER=/u);assert.match(source,/record\.version, executable\]/u);
 assert(source.indexOf('Set-Content -LiteralPath $ready')<source.indexOf('$parent.WaitForExit'));
 assert.match(source,/resources\\\\sonac-release\.txt/u);assert.match(source,/Start-Process -FilePath \$installed/u);
 const shortcut=await fs.readFile(require.resolve('../scripts/windows-shortcut.ps1'),'utf8');assert.match(shortcut,/'DesktopDirectory'/u);assert.match(shortcut,/\$shortcut.TargetPath -ieq \$Executable/u);
});

test('update helper passes a canonical install folder without a dot component and escapes a root trailing slash', async () => {
 const source=await fs.readFile(require.resolve('../src/updates/updater'),'utf8');
 assert(source.includes('$installed = [IO.Path]::GetFullPath($installed)'));
 assert(source.includes('$installDirectory = [IO.Path]::GetDirectoryName($installed)'));
 assert(!source.includes('Join-Path (Split-Path -Parent $installed) "."'));
 const start=source.indexOf('const windowsInstaller = [');const end=source.indexOf("].join('\\r\\n');",start)+16;
 const script=require('node:vm').runInNewContext(source.slice(start,end)+';windowsInstaller');
 assert(script.includes("if ($installDirectory.EndsWith('\\')) { $installDirectory += '\\' }"));
 assert(script.includes('SONAC_UPDATE=1 INSTALLFOLDER="{2}"'));
 for(const executable of ['C:\\Users\\name\\Apps\\Sonac\\sonac launcher.exe','D:\\앱 폴더\\소낙\\sonac launcher.exe','D:\\sonac launcher.exe']){
  const directory=path.win32.dirname(path.win32.normalize(executable));
  assert(!directory.endsWith('\\.'));assert(path.win32.isAbsolute(directory));
 }
});
