import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Creates a throwaway self-signed certificate (needs the openssl command). */
export function makeCertificate(name = 'amt-sim') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amt-sim-'));
  try {
    const key = path.join(dir, 'key.pem');
    const crt = path.join(dir, 'crt.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30',
      '-subj', `/CN=${name}`, '-keyout', key, '-out', crt], { stdio: 'ignore' });
    return { key: fs.readFileSync(key), cert: fs.readFileSync(crt) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
