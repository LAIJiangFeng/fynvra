import { lstat, open } from 'node:fs/promises';

/** 历史查询只读完整的普通文件；即使读取期间文件增长，也不突破预算或投影半条分支。 */
export async function readBoundedText(path: string, maxBytes: number): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > maxBytes) throw new Error('history file unavailable');
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    if (info.ino !== stat.ino || info.size !== stat.size) throw new Error('history file changed');
    const buffer = Buffer.alloc(info.size);
    let at = 0;
    while (at < buffer.length) {
      const { bytesRead } = await file.read(buffer, at, buffer.length - at, at);
      if (!bytesRead) throw new Error('history file changed');
      at += bytesRead;
    }
    if ((await file.stat()).size !== info.size) throw new Error('history file changed');
    return buffer.toString('utf8');
  } finally {
    await file.close();
  }
}
