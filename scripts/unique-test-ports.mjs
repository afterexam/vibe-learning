import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const FIRST = 20000;
const COUNT = 10000;
const claims = path.join(os.tmpdir(), `vl-test-ports-${process.ppid}`);
fs.mkdirSync(claims, { recursive: true });

function claimPort() {
  for (let i = 0; i < COUNT; i++) {
    const port = FIRST + Math.floor(Math.random() * COUNT);
    try {
      fs.closeSync(fs.openSync(path.join(claims, String(port)), 'wx'));
      return port;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  throw new Error('测试用的端口都占满了');
}

const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  if (args[0] === 0) args[0] = claimPort();
  return listen.apply(this, args);
};
