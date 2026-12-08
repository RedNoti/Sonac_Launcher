import * as fs from 'node:fs/promises';
import path from 'node:path';

export function iconResourceFork(icon) {
  if (icon.length<8||icon.toString('ascii',0,4)!=='icns'||icon.readUInt32BE(4)!==icon.length) throw new Error('앱 아이콘 파일을 확인하세요.');
  const dataOffset=256, dataLength=icon.length+4, mapOffset=dataOffset+dataLength;
  const fork=Buffer.alloc(mapOffset+50);
  fork.writeUInt32BE(dataOffset,0);fork.writeUInt32BE(mapOffset,4);
  fork.writeUInt32BE(dataLength,8);fork.writeUInt32BE(50,12);
  fork.writeUInt32BE(icon.length,dataOffset);icon.copy(fork,dataOffset+4);
  fork.copy(fork,mapOffset,0,16);
  fork.writeUInt16BE(28,mapOffset+24);fork.writeUInt16BE(50,mapOffset+26);
  fork.write('icns',mapOffset+30,'ascii');fork.writeUInt16BE(10,mapOffset+36);
  fork.writeInt16BE(-16455,mapOffset+38);fork.writeInt16BE(-1,mapOffset+40);
  return fork;
}

// Display the supplied artwork at 2× in Finder, preserving its aspect ratio.
// Configure the mounted image itself so its background alias remains valid.
export async function createMacImage({ stage, work, output, appName, background, icon, command }) {
  const png = await fs.readFile(background);
  if (!png.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {
    throw new Error('DMG 배경은 PNG 파일이어야 합니다.');
  }
  const width = png.readUInt32BE(16) / 2;
  const height = png.readUInt32BE(20) / 2;
  // Finder's title and tab bars occupy about 68 points on current macOS.
  // Leave space for them instead of cropping the bottom of the artwork.
  const bounds = [160, 80, 160 + width, 80 + height + 68];
  const artwork = path.join(stage, '.background');
  await fs.mkdir(artwork, { recursive: true });
  const standard = path.join(work, 'dmg-background.png');
  const retina = path.join(work, 'dmg-background@2x.png');
  command('/usr/bin/sips', ['-z', String(height), String(width), '-s', 'dpiWidth', '72', '-s', 'dpiHeight', '72', background, '--out', standard]);
  command('/usr/bin/sips', ['-s', 'dpiWidth', '144', '-s', 'dpiHeight', '144', background, '--out', retina]);
  command('/usr/bin/tiffutil', ['-cathidpicheck', standard, retina,
    '-out', path.join(artwork, 'background.tiff')]);
  const writable = path.join(work, 'layout.dmg');
  const mount = path.join(work, 'mounted-image');
  await fs.mkdir(mount);
  command('/usr/bin/hdiutil', ['create', '-ov', '-volname', appName, '-srcfolder', stage,
    '-fs', 'HFS+', '-format', 'UDRW', writable]);
  command('/usr/bin/hdiutil', ['attach', '-nobrowse', '-noautoopen', '-mountpoint', mount, writable]);
  try {
    const script = path.join(work, 'dmg-layout.applescript');
    await fs.writeFile(script, `tell application "Finder"
  set imageFolder to POSIX file ${JSON.stringify(mount)} as alias
  open imageFolder
  set imageWindow to container window of imageFolder
  set current view of imageWindow to icon view
  set toolbar visible of imageWindow to false
  set statusbar visible of imageWindow to false
  set bounds of imageWindow to {${bounds.join(', ')}}
  set viewOptions to icon view options of imageWindow
  set arrangement of viewOptions to not arranged
  set icon size of viewOptions to 96
  set text size of viewOptions to 13
  set background picture of viewOptions to file ".background:background.tiff" of imageFolder
  set position of item ${JSON.stringify(appName + '.app')} of imageFolder to {${Math.round(width * .28125)}, ${Math.round(height / 2)}}
  set position of item "Applications" of imageFolder to {${Math.round(width * .71875)}, ${Math.round(height / 2)}}
  update imageFolder without registering applications
  delay 2
  close imageWindow
end tell
`);
    command('/usr/bin/osascript', [script]);
    // hdiutil may omit special volume metadata from -srcfolder. Write it to
    // the mounted filesystem after Finder has saved its window settings.
    await fs.copyFile(icon, path.join(mount, '.VolumeIcon.icns'));
    command('/usr/bin/SetFile', ['-a', 'C', mount]);
    command('/bin/sync', []);
  } finally {
    command('/usr/bin/hdiutil', ['detach', mount]);
  }
  command('/usr/bin/hdiutil', ['convert', writable, '-format', 'UDZO', '-ov', '-o', output]);
  // A file's custom icon lives in its macOS resource fork. The optional ZIP
  // created by package.mjs preserves this metadata when downloaded elsewhere.
  await fs.writeFile(output+'/..namedfork/rsrc',iconResourceFork(await fs.readFile(icon)));
  command('/usr/bin/SetFile', ['-a', 'C', output]);
}
