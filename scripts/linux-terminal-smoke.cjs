'use strict';
const { app } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
app.whenReady().then(() => {
  const directory = path.resolve(process.argv[2], 'opt/sonac-launcher');
  if (!fs.existsSync(path.join(directory,'resources/app.asar'))) throw Error('Linux app missing');
  const pty = require(path.join(directory,'resources/node_modules/node-pty'));
  const terminal = pty.spawn('/bin/sh', ['-c', 'printf SONAC_LINUX_TERMINAL_OK'], { cols:80, rows:24, env:process.env });
  let output='';
  terminal.onData(data=>{ output+=data; });
  terminal.onExit(({exitCode})=>{
    if(exitCode!==0 || !output.includes('SONAC_LINUX_TERMINAL_OK')) { console.error(output); app.exit(1); }
    else { console.log('Linux Electron and packaged terminal module verified'); app.exit(0); }
  });
  setTimeout(()=>app.exit(1),15000).unref();
}).catch(error=>{console.error(error);app.exit(1);});
