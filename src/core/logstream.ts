import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';

export interface LogChunk {
  offset: number;
  chunk: string;
}

/** Where a page should start reading so a huge log does not flood the browser. */
export function initialOffset(path: string, maxBytes = 512 * 1024): number {
  if (!existsSync(path)) return 0;
  const size = statSync(path).size;
  if (size <= maxBytes) return 0;
  const start = size - maxBytes;
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    readSync(fd, buffer, 0, buffer.length, start);
    const newline = buffer.indexOf(0x0a);
    return newline === -1 ? start : start + newline + 1;
  } finally {
    closeSync(fd);
  }
}

/** Read everything after `offset`, stopping at the last complete line. */
export function readChunk(path: string, offset: number, maxBytes = 4 * 1024 * 1024): LogChunk {
  if (!existsSync(path)) return { offset, chunk: '' };
  const size = statSync(path).size;
  if (size <= offset) return { offset, chunk: '' };
  const length = Math.min(size - offset, maxBytes);
  const fd = openSync(path, 'r');
  let text: string;
  try {
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, offset);
    text = buffer.subarray(0, read).toString('utf8');
  } finally {
    closeSync(fd);
  }
  const lastNewline = text.lastIndexOf('\n');
  if (lastNewline === -1) return { offset, chunk: '' };
  const complete = text.slice(0, lastNewline + 1);
  return { offset: offset + Buffer.byteLength(complete, 'utf8'), chunk: complete };
}
