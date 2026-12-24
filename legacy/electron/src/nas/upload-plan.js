'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

// Keep directories in preorder so empty directories and all parents are created.
async function uploadPlan(paths, { signal, validateName = () => {} } = {}) {
  const entries = [];
  const visited = new Set();
  async function visit(filename, parent = []) {
    signal?.throwIfAborted();
    filename = path.resolve(filename);
    if (visited.has(filename)) return;
    visited.add(filename);
    const name = path.basename(filename);
    validateName(name);
    const parts = [...parent, name];
    const info = await fs.lstat(filename);
    if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
      entries.push({ filename, parts, name: parts.join('/'), size: 0, error: '심볼릭 링크와 특수 파일은 업로드할 수 없습니다.' });
      return;
    }
    entries.push({ filename, parts, name: parts.join('/'), directory: info.isDirectory(), size: info.isFile() ? info.size : 0 });
    if (info.isDirectory()) {
      for (const child of (await fs.readdir(filename)).sort()) await visit(path.join(filename, child), parts);
    }
  }
  // Selecting a parent and its child must not upload the child a second time.
  const roots = [...new Set(paths.map(filename => path.resolve(filename)))];
  for (const filename of roots) {
    if (roots.some(root => root !== filename && !path.relative(root, filename).startsWith('..' + path.sep) && path.relative(root, filename) !== '..' && !path.isAbsolute(path.relative(root, filename)))) continue;
    await visit(filename);
  }
  return entries;
}
module.exports = { uploadPlan };
