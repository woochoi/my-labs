import fs from 'node:fs/promises';

/** 파일의 새로 쓰인 완성된 줄만 돌려준다. 덜 써진 끝 줄은 보관한다. */
export class FileTail {
  constructor(file) {
    this.file = file;
    this.pos = 0;
    this.rest = Buffer.alloc(0);
  }

  /** @returns {Promise<string[]>} */
  async read() {
    let fh;
    try {
      fh = await fs.open(this.file, 'r');
    } catch {
      return [];
    }
    try {
      const { size } = await fh.stat();
      if (size < this.pos) {
        this.pos = 0;
        this.rest = Buffer.alloc(0);
      }
      const len = size - this.pos;
      if (len <= 0) return [];
      const buf = Buffer.alloc(len);
      let got = 0;
      while (got < len) {
        const { bytesRead } = await fh.read(buf, got, len - got, this.pos + got);
        if (bytesRead === 0) break;
        got += bytesRead;
      }
      this.pos += got;
      let data = Buffer.concat([this.rest, buf.subarray(0, got)]);
      const last = data.lastIndexOf(0x0a);
      if (last === -1) {
        this.rest = data;
        return [];
      }
      this.rest = Buffer.from(data.subarray(last + 1));
      data = data.subarray(0, last);
      return data.toString('utf8').split('\n').map(l => l.replace(/\r$/, '')).filter(l => l.length > 0);
    } finally {
      await fh.close();
    }
  }
}
