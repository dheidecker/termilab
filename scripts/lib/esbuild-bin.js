/** The esbuild program execFileSync can run. On Windows node_modules/.bin holds only .cmd shims. */
const path = require('path');

module.exports = (ROOT) => (process.platform === 'win32'
  ? path.join(ROOT, 'node_modules', '@esbuild', `win32-${process.arch}`, 'esbuild.exe')
  : path.join(ROOT, 'node_modules', '.bin', 'esbuild'));
