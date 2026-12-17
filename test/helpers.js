const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const FIXTURE_DIR = path.join(os.tmpdir(), 'pwnscript-test-fixtures');

const VULN_C = `#include <stdio.h>
#include <string.h>

int main(void) {
  char buf[128];
  setvbuf(stdout, NULL, _IONBF, 0);
  printf("> ");
  if (fgets(buf, sizeof(buf), stdin) != NULL) {
    printf("got:%s", buf);
  }
  return 0;
}
`;

function ensureFixture(name, extraArgs = []) {
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  const srcPath = path.join(FIXTURE_DIR, 'vuln.c');
  const binPath = path.join(FIXTURE_DIR, name);
  if (!fs.existsSync(srcPath) || fs.readFileSync(srcPath, 'utf8') !== VULN_C) {
    fs.writeFileSync(srcPath, VULN_C);
  }
  if (fs.existsSync(binPath)) return binPath;
  try {
    execFileSync('gcc', [...extraArgs, '-o', binPath, srcPath], {
      stdio: 'ignore',
    });
    return binPath;
  } catch {
    return null;
  }
}

function getVuln64() {
  return ensureFixture('vuln64', ['-pie', '-fPIE', '-O0', '-g']);
}

function getVuln64Stripped() {
  return ensureFixture('vuln64_stripped', ['-pie', '-fPIE', '-O0', '-s']);
}

function getVuln32() {
  return ensureFixture('vuln32', ['-m32', '-O0', '-g']);
}

function hasCommand(cmd) {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

module.exports = { getVuln64, getVuln64Stripped, getVuln32, hasCommand };
