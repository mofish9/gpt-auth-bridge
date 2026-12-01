import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

// Opt-in background scheduling is the only feature retaining its management connection.
// Both files stay inside ignored runtime state; no account credentials are persisted.
export function createPoolStore(directory) {
  const keyFile = path.join(directory, 'pool-scheduler.key');
  const stateFile = path.join(directory, 'pool-scheduler.enc');
  const lockFile = path.join(directory, 'pool-scheduler.lock');
  let key, locked = false;
  return {
    async open({ create = true } = {}) {
      if (!create) {
        try { await fs.access(stateFile); }
        catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      }
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      try { await fs.writeFile(lockFile, String(process.pid), { flag: 'wx', mode: 0o600 }); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const pid = Number(await fs.readFile(lockFile, 'utf8'));
        if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('调度器锁文件无效');
        try { process.kill(pid, 0); throw new Error('同一运行目录已有调度器进程'); }
        catch (probe) { if (probe.code !== 'ESRCH') throw probe; }
        await fs.unlink(lockFile);
        await fs.writeFile(lockFile, String(process.pid), { flag: 'wx', mode: 0o600 });
      }
      locked = true;
      try { key = await fs.readFile(keyFile); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        key = randomBytes(32);
        await fs.writeFile(keyFile, key, { flag: 'wx', mode: 0o600 });
      }
      if (key.length !== 32) throw new Error('调度器加密密钥无效');
      try {
        const envelope = JSON.parse(await fs.readFile(stateFile, 'utf8'));
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
        decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
        return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]).toString('utf8'));
      } catch (error) { if (error.code === 'ENOENT') return null; throw new Error('调度状态无法解密，已停止启动；请保留运行目录排查'); }
    },
    async save(state) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(JSON.stringify(state), 'utf8'), cipher.final()]);
      const temporary = `${stateFile}.${process.pid}.tmp`;
      const handle = await fs.open(temporary, 'w', 0o600);
      try { await handle.writeFile(JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') })); await handle.sync(); }
      finally { await handle.close(); }
      await fs.rename(temporary, stateFile);
    },
    async close() { if (locked) { await fs.unlink(lockFile); locked = false; } },
  };
}
