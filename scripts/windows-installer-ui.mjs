import { writeFile } from 'node:fs/promises';
import path from 'node:path';

export const firstInstall = 'UILevel = 5 AND NOT Installed AND NOT SONAC_OLD_VERSION AND NOT SONAC_UPDATE AND NOT REMOVE';
export async function writeInstallerUI(directory) {
  const files=[];
  async function table(name,columns,types,keys,rows){const filename=path.join(directory,name+'.idt');await writeFile(filename,[columns.join('\t'),types.join('\t'),[name,...keys].join('\t'),...rows.map(row=>row.map(value=>value??'').join('\t')),''].join('\r\n'));files.push(filename);}
  // MSI uses one ANSI string pool; set Korean codepage before importing localized UI.
  const codepage=path.join(directory,'_ForceCodepage.idt');await writeFile(codepage,'\r\n\r\n949\t_ForceCodepage\r\n');files.push(codepage);
  await table('TextStyle',['TextStyle','FaceName','Size','Color','StyleBits'],['s72','l32','i2','I4','I2'],['TextStyle'],[
    ['SonacNormal','Malgun Gothic',9,0,0],['SonacTitle','Malgun Gothic',14,0,1]
  ]);
  // Defaults belong in the WiX source. Importing a partial Property table here
  // would replace ProductCode, ProductVersion, UpgradeCode and uninstall data.
  await table('Dialog',['Dialog','HCentering','VCentering','Width','Height','Attributes','Title','Control_First','Control_Default','Control_Cancel'],['s72','i2','i2','i2','i2','i4','l128','s50','S50','S50'],['Dialog'],[
    ['SonacInstallDir',50,50,390,235,3,'소낙 런처 설치','InstallPath','Install','Cancel'],
    ['SonacBrowse',50,50,390,270,3,'설치 폴더 선택','Folders','OK','Cancel'],
    ['SonacProgress',50,50,390,235,1,'소낙 런처 설치 중','Cancel','','Cancel'],
    ['SonacFinished',50,50,390,235,3,'소낙 런처 설치 완료','Desktop','Finish','Finish']
  ]);
  const controls=[];
  const add=(dialog,id,type,x,y,width,height,property,text,next,attributes=3)=>controls.push([dialog,id,type,x,y,width,height,attributes,property,text,next,'']);
  add('SonacInstallDir','Title','Text',20,18,350,24,'','{\\SonacTitle}설치 위치 선택');
  add('SonacInstallDir','Description','Text',20,54,350,34,'','소낙 런처를 설치할 폴더를 선택하세요.');
  add('SonacInstallDir','InstallPath','PathEdit',20,100,280,22,'INSTALLFOLDER','','Browse');
  add('SonacInstallDir','Browse','PushButton',307,100,63,22,'','찾아보기','Install');
  add('SonacInstallDir','Install','PushButton',222,192,70,24,'','설치','Cancel');
  add('SonacInstallDir','Cancel','PushButton',300,192,70,24,'','취소','InstallPath');
  add('SonacBrowse','Title','Text',20,14,350,24,'','{\\SonacTitle}설치 폴더 선택');
  // These controls share a Directory property; DirectoryList updates the path directly.
  add('SonacBrowse','Drives','DirectoryCombo',20,48,350,65,'INSTALLFOLDER','','Folders',3|131072|524288);
  add('SonacBrowse','Folders','DirectoryList',20,77,350,105,'INSTALLFOLDER','','Path');
  add('SonacBrowse','Path','PathEdit',20,190,350,22,'INSTALLFOLDER','','OK');
  add('SonacBrowse','OK','PushButton',222,228,70,24,'','선택','Cancel');
  add('SonacBrowse','Cancel','PushButton',300,228,70,24,'','취소','Drives');
  add('SonacProgress','Title','Text',20,18,350,24,'','{\\SonacTitle}설치 중입니다');
  add('SonacProgress','Status','Text',20,66,350,40,'','파일을 설치하고 있습니다. 잠시 기다려 주세요.');
  add('SonacProgress','Progress','ProgressBar',20,120,350,16,'','','');
  add('SonacProgress','Cancel','PushButton',300,192,70,24,'','취소','Cancel');
  add('SonacFinished','Title','Text',20,18,350,24,'','{\\SonacTitle}설치가 완료되었습니다');
  add('SonacFinished','Description','Text',20,57,350,40,'','시작 메뉴에서 소낙 런처를 열 수 있습니다.\n원하면 바탕화면에도 바로가기를 만들 수 있습니다.'.replace('\n',' '));
  add('SonacFinished','Desktop','CheckBox',20,112,350,24,'SONAC_DESKTOP_SHORTCUT','바탕화면에 바로가기 만들기','Finish');
  add('SonacFinished','Finish','PushButton',300,192,70,24,'','완료','Desktop');
  await table('Control',['Dialog_','Control','Type','X','Y','Width','Height','Attributes','Property','Text','Control_Next','Help'],['s72','s50','s20','i2','i2','i2','i2','i4','S72','L0','S50','L50'],['Dialog_','Control'],controls);
  await table('EventMapping',['Dialog_','Control_','Event','Attribute'],['s72','s50','s50','s50'],['Dialog_','Control_','Event'],[['SonacProgress','Progress','SetProgress','Progress'],['SonacProgress','Status','ActionText','Text']]);
  await table('CheckBox',['Property','Value'],['s72','l64'],['Property'],[['SONAC_DESKTOP_SHORTCUT','1']]);
  await table('ControlEvent',['Dialog_','Control_','Event','Argument','Condition','Ordering'],['s72','s50','s50','l255','S255','I2'],['Dialog_','Control_','Event','Argument','Condition'],[
    ['SonacInstallDir','Install','SetTargetPath','INSTALLFOLDER','1',1],
    ['SonacInstallDir','Install','EndDialog','Return','1',2],
    ['SonacInstallDir','Browse','[SONAC_BROWSE_ORIGINAL]','[INSTALLFOLDER]','1',1],
    ['SonacInstallDir','Browse','SpawnDialog','SonacBrowse','1',2],
    ['SonacInstallDir','Cancel','EndDialog','Exit','1',1],
    ['SonacProgress','Cancel','EndDialog','Exit','1',1],
    ['SonacBrowse','OK','SetTargetPath','INSTALLFOLDER','1',1],
    ['SonacBrowse','OK','EndDialog','Return','1',2],
    ['SonacBrowse','Cancel','[INSTALLFOLDER]','[SONAC_BROWSE_ORIGINAL]','1',1],
    ['SonacBrowse','Cancel','SetTargetPath','INSTALLFOLDER','1',2],
    ['SonacBrowse','Cancel','EndDialog','Return','1',3],
    ['SonacFinished','Finish','DoAction','CreateDesktopShortcut','SONAC_DESKTOP_SHORTCUT = "1"',1],
    ['SonacFinished','Finish','EndDialog','Return','1',2]
  ]);
  await table('InstallUISequence',['Action','Condition','Sequence'],['s72','S255','I2'],['Action'],[
    ['FindRelatedProducts','',25],['AppSearch','',50],['LaunchConditions','',100],
    ['RestoreInstallLocation','SONAC_INSTALL_LOCATION AND NOT INSTALLFOLDER',700],
    ['CostInitialize','',800],['FileCost','',900],['CostFinalize','',1000],
    ['SonacInstallDir',firstInstall,1230],['SonacProgress',firstInstall,1250],['ExecuteAction','',1300],['SonacFinished',firstInstall,-1]
  ]);
  return files;
}
