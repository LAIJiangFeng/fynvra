import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';

/** 历史查询只读完整的普通文件；即使读取期间文件增长，也不突破预算或投影半条分支。 */
export async function readBoundedText(
  root: string,
  relative: string,
  maxBytes: number
): Promise<string> {
  const path = join(await realpath(root), relative);
  const stat = await lstat(path, { bigint: true });
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    stat.size > maxBytes ||
    (await realpath(path)) !== path
  )
    throw new Error('history file unavailable');
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  );
  try {
    const info = await file.stat({ bigint: true });
    if (
      !info.isFile() ||
      info.nlink !== 1n ||
      info.ino !== stat.ino ||
      // Windows 上按路径 lstat 得到的 dev 为 0，而文件句柄 stat 返回卷号。
      (stat.dev !== 0n && info.dev !== stat.dev) ||
      info.size !== stat.size ||
      (await realpath(path)) !== path
    )
      throw new Error('history file changed');
    const buffer = Buffer.alloc(Number(info.size));
    let at = 0;
    while (at < buffer.length) {
      const { bytesRead } = await file.read(buffer, at, buffer.length - at, at);
      if (!bytesRead) throw new Error('history file changed');
      at += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (after.size !== info.size || after.mtimeNs !== info.mtimeNs)
      throw new Error('history file changed');
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } finally {
    await file.close();
  }
}
