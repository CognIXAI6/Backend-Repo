import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildZip, crc32 } from './zip-writer';
import { readZip } from './zip-reader.test-util';

describe('buildZip', () => {
  it('matches the standard CRC-32 check value', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });

  it('round-trips deflated, stored, empty and UTF-8 named entries', () => {
    const big = JSON.stringify({ text: 'transcript '.repeat(2000) });
    const zip = buildZip([
      { name: 'README.txt', data: 'hello' },
      { name: 'conversations/a.json', data: big },
      { name: 'empty.json', data: '' },
      { name: 'voice/café.json', data: Buffer.from([0, 1, 2, 3]) },
    ]);
    const files = readZip(zip);
    expect([...files.keys()]).toEqual(['README.txt', 'conversations/a.json', 'empty.json', 'voice/café.json']);
    expect(files.get('conversations/a.json')!.toString()).toBe(big);
    expect(files.get('empty.json')!.length).toBe(0);
    expect(zip.length).toBeLessThan(big.length);
  });

  it('refuses names that could escape the extraction folder, and duplicates', () => {
    for (const name of ['/abs.json', '../up.json', 'a/../../b', 'a\\b', 'a//b', '']) {
      expect(() => buildZip([{ name, data: 'x' }])).toThrow();
    }
    expect(() => buildZip([{ name: 'a', data: 'x' }, { name: 'a', data: 'y' }])).toThrow('Duplicate');
  });

  it('is accepted by an independent unzip implementation when one is installed', () => {
    let python: string | null = null;
    try {
      execFileSync('python3', ['-c', 'import zipfile'], { stdio: 'ignore' });
      python = 'python3';
    } catch {
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'zip-spec-'));
    try {
      const file = join(dir, 'x.zip');
      writeFileSync(file, buildZip([{ name: 'a/b.json', data: '{"ok":true}' }, { name: 'c.txt', data: 'x'.repeat(5000) }]));
      const out = execFileSync(python, ['-I', '-c', 'import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);print(z.testzip());print(z.read("a/b.json").decode())', file]).toString();
      expect(out.trim().split('\n')).toEqual(['None', '{"ok":true}']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
