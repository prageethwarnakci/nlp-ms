/**
 * Certificates for the TLS tests (GitHub #646), made at run time with the `openssl` command: a committed key would trip
 * secret scanners and expire. `openssl ca` sets the start and end dates, which `openssl req` and `x509` cannot on 3.0 (the
 * CI runner's).
 *
 * The plugin's tests, the root client tests and the plugin-tls integration test share it.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** Gitignored (`tmp/`). Directories are removed by `removeCerts`. */
const TMP_ROOT = resolve(__dirname, '../../../tmp');
const made: string[] = [];

export interface TestCa {
  dir: string;
  certPath: string;
  keyPath: string;
  certPem: string;
}

export interface TestLeaf {
  certPath: string;
  keyPath: string;
  /** The leaf alone. */
  certPem: string;
  keyPem: string;
}

export interface LeafOptions {
  /** `subjectAltName` entries. */
  names?: string;
  notBefore?: Date;
  notAfter?: Date;
}

const openssl = (dir: string, args: string[]): void => {
  execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' }); // NOSONAR S4036: openssl is found through PATH by contract (test certificates only); there is no shell and no untrusted input
};

const EC_KEY = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
const DAY = 24 * 60 * 60 * 1000;
/** `YYYYMMDDHHMMSSZ`, what `-startdate` and `-enddate` read. */
const asn1Time = (date: Date): string => `${date.toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`;

function newDir(): string {
  mkdirSync(TMP_ROOT, { recursive: true });
  const dir = mkdtempSync(join(TMP_ROOT, 'tls-'));
  made.push(dir);
  return dir;
}

function config(dir: string, names: string): string {
  return [
    '[ca]',
    'default_ca = d',
    '[d]',
    `database = ${join(dir, 'index.txt')}`,
    `new_certs_dir = ${dir}`,
    'rand_serial = yes',
    'default_md = sha256',
    'policy = p',
    'unique_subject = no',
    '[p]',
    'commonName = supplied',
    '[req]',
    'distinguished_name = dn',
    'prompt = no',
    '[dn]',
    'CN = unused',
    '[ca_ext]',
    'basicConstraints = critical,CA:TRUE',
    'keyUsage = critical,keyCertSign,cRLSign',
    'subjectKeyIdentifier = hash',
    'authorityKeyIdentifier = keyid',
    '[leaf_ext]',
    'basicConstraints = critical,CA:FALSE',
    'keyUsage = critical,digitalSignature',
    'extendedKeyUsage = serverAuth',
    `subjectAltName = ${names}`,
    'authorityKeyIdentifier = keyid',
    '',
  ].join('\n');
}

/** Sign a new key's request with `signer`, using the extension section `extensions`. */
function sign(signer: TestCa, commonName: string, extensions: string, options: LeafOptions): TestLeaf {
  const dir = newDir();
  writeFileSync(join(dir, 'ca.cnf'), config(dir, options.names ?? 'DNS:localhost,IP:127.0.0.1'));
  writeFileSync(join(dir, 'index.txt'), '');
  openssl(dir, ['req', '-new', ...EC_KEY, '-config', 'ca.cnf', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', `/CN=${commonName}`]);
  openssl(dir, [
    'ca', '-batch', '-notext', '-config', 'ca.cnf', '-cert', signer.certPath, '-keyfile', signer.keyPath,
    '-in', 'leaf.csr', '-out', 'leaf.crt', '-extensions', extensions,
    '-startdate', asn1Time(options.notBefore ?? new Date(Date.now() - DAY)),
    '-enddate', asn1Time(options.notAfter ?? new Date(Date.now() + 90 * DAY)),
  ]);
  const certPath = join(dir, 'leaf.crt');
  const keyPath = join(dir, 'leaf.key');
  return { certPath, keyPath, certPem: readFileSync(certPath, 'utf8'), keyPem: readFileSync(keyPath, 'utf8') };
}

/** A self-signed CA, or with `signer` an intermediate CA signed by it. */
export function makeCa(commonName = 'test-ca', signer?: TestCa): TestCa {
  if (signer) {
    const { certPath, keyPath, certPem } = sign(signer, commonName, 'ca_ext', {});
    return { dir: dirname(certPath), certPath, keyPath, certPem };
  }
  const dir = newDir();
  writeFileSync(join(dir, 'ca.cnf'), config(dir, 'DNS:unused'));
  openssl(dir, [
    'req', '-x509', ...EC_KEY, '-config', 'ca.cnf', '-extensions', 'ca_ext', '-days', '3650',
    '-subj', `/CN=${commonName}`, '-keyout', 'ca.key', '-out', 'ca.crt',
  ]);
  const certPath = join(dir, 'ca.crt');
  return { dir, certPath, keyPath: join(dir, 'ca.key'), certPem: readFileSync(certPath, 'utf8') };
}

/** A server certificate for `localhost` that signs itself. */
export function selfSignedLeaf(): TestLeaf {
  const dir = newDir();
  writeFileSync(join(dir, 'ca.cnf'), config(dir, 'DNS:localhost,IP:127.0.0.1'));
  openssl(dir, [
    'req', '-x509', ...EC_KEY, '-config', 'ca.cnf', '-extensions', 'leaf_ext', '-days', '90',
    '-subj', '/CN=plugin', '-keyout', 'leaf.key', '-out', 'leaf.crt',
  ]);
  const certPath = join(dir, 'leaf.crt');
  const keyPath = join(dir, 'leaf.key');
  return { certPath, keyPath, certPem: readFileSync(certPath, 'utf8'), keyPem: readFileSync(keyPath, 'utf8') };
}

/** A server certificate signed by `ca`: by default for `localhost` and `127.0.0.1`, valid for 90 days. */
export function issueLeaf(ca: TestCa, options: LeafOptions = {}): TestLeaf {
  return sign(ca, 'plugin', 'leaf_ext', options);
}

/** `days` from now. */
export const inDays = (days: number): Date => new Date(Date.now() + days * DAY);

/** Remove every certificate directory this process made. */
export function removeCerts(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
}
