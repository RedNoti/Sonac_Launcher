import fs from 'node:fs/promises';
const pkg=JSON.parse(await fs.readFile('package.json'));
const config=JSON.parse(await fs.readFile('tauri-preview/tauri.upgrade.conf.json'));
config.version=pkg.version;
if(process.argv[2]==='linux-x64')config.mainBinaryName='sonac-launcher';
await fs.mkdir('tauri-preview/resources',{recursive:true});
await fs.writeFile('tauri-preview/resources/sonac-release.txt','a'+pkg.releaseVersion+'\n');
await fs.writeFile('tauri-preview/tauri.upgrade.build.json',JSON.stringify(config,null,2)+'\n');
