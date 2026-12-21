/**
 * TLS for the plugin's listener (GitHub #646, OpenSpec change add-plugin-tls, design D4 and D5): which files it reads, what
 * it refuses to serve, and how a replaced pair is picked up without a restart.
 *
 * No message here holds key material or the value of a variable (a variable set to a PEM by mistake would put the key in
 * the log): only the variable's name, a file system code and the certificate's public serial number and dates.
 */

import { createHash, createPrivateKey, KeyObject, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Server as HttpsServer } from 'node:https';
import { createSecureContext } from 'node:tls';
import { logEvent } from './server';

export const TLS_CERT_FILE_ENV = 'AGENTIC_TOOLS_TLS_CERT_FILE';
export const TLS_KEY_FILE_ENV = 'AGENTIC_TOOLS_TLS_KEY_FILE';

/** The files are read this often. Polling, not watching: the kubelet replaces a mounted Secret by swapping a symlink. */
export const TLS_RELOAD_INTERVAL_MS = 60_000;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Under this much validity left, a warning is written once a day. */
const EXPIRY_WARNING_DAYS = 14;

/** The TLS material cannot be used. The message is safe to log. */
export class TlsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TlsConfigError';
  }
}

export interface TlsFiles {
  certFile: string;
  keyFile: string;
}

export interface TlsMaterial {
  /** The leaf, then its intermediates. */
  cert: Buffer;
  key: Buffer;
  serialNumber: string;
  validTo: string;
}

/** The two files, or undefined when neither variable is set (plain HTTP). One without the other is an error. */
export function tlsFilesFromEnv(env: NodeJS.ProcessEnv): TlsFiles | undefined {
  const certFile = env[TLS_CERT_FILE_ENV];
  const keyFile = env[TLS_KEY_FILE_ENV];
  if (!certFile && !keyFile) return undefined;
  if (!certFile || !keyFile) {
    const [set, unset] = certFile ? [TLS_CERT_FILE_ENV, TLS_KEY_FILE_ENV] : [TLS_KEY_FILE_ENV, TLS_CERT_FILE_ENV];
    throw new TlsConfigError(`${set} is set and ${unset} is not: TLS needs both, and the plugin does not fall back to plaintext`);
  }
  return { certFile, keyFile };
}

function readOne(path: string, what: string, variable: string): Buffer {
  try {
    return readFileSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
    throw new TlsConfigError(`The TLS ${what} file cannot be read (${variable}, ${code})`);
  }
}

function readTlsFiles(files: TlsFiles): { cert: Buffer; key: Buffer } {
  return {
    cert: readOne(files.certFile, 'certificate', TLS_CERT_FILE_ENV),
    key: readOne(files.keyFile, 'key', TLS_KEY_FILE_ENV),
  };
}

/** Parses the pair and refuses one the plugin must not serve: a key of another certificate, an expired or not yet valid leaf. */
function checkTlsMaterial(cert: Buffer, key: Buffer): TlsMaterial {
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(cert);
  } catch {
    throw new TlsConfigError('The TLS certificate cannot be parsed');
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(key);
  } catch {
    throw new TlsConfigError('The TLS private key cannot be parsed');
  }
  if (!leaf.checkPrivateKey(privateKey)) {
    throw new TlsConfigError('The TLS private key does not match the certificate');
  }
  const { serialNumber, validFrom, validTo } = leaf;
  if (Date.parse(validTo) <= Date.now()) {
    throw new TlsConfigError(`The TLS certificate is expired (serial ${serialNumber}, valid to ${validTo})`);
  }
  if (Date.parse(validFrom) > Date.now()) {
    throw new TlsConfigError(`The TLS certificate is not yet valid (serial ${serialNumber}, valid from ${validFrom})`);
  }
  try {
    // Reads the whole chain, which the leaf checks above do not.
    createSecureContext({ cert, key });
  } catch {
    throw new TlsConfigError('The TLS certificate and key cannot be used: check the intermediate certificates');
  }
  return { cert, key, serialNumber, validTo };
}

/** The pair to start with; throws TlsConfigError. */
export function loadTlsMaterial(files: TlsFiles): TlsMaterial {
  const { cert, key } = readTlsFiles(files);
  return checkTlsMaterial(cert, key);
}

/**
 * Log what `server` serves and keep it current: every interval the files are read, and a changed pair that passes the
 * start-up checks is applied to new connections. One that fails them is not, and is logged once. Stops when the server closes.
 */
export function watchTlsMaterial(server: HttpsServer, files: TlsFiles, initial: TlsMaterial): void {
  let current = initial;
  let loggedFailure: string | undefined;
  let warnedAt: number | undefined;

  const logCertificate = () =>
    logEvent('info', 'plugin_tls_certificate', { serialNumber: current.serialNumber, validTo: current.validTo });

  const warnIfExpiring = () => {
    const now = Date.now();
    if (Date.parse(current.validTo) - now >= EXPIRY_WARNING_DAYS * DAY_MS) return;
    if (warnedAt !== undefined && now - warnedAt < DAY_MS) return;
    warnedAt = now;
    logEvent('warn', 'plugin_tls_certificate_expiring', {
      serialNumber: current.serialNumber,
      validTo: current.validTo,
      message: `The TLS certificate the plugin serves has fewer than ${EXPIRY_WARNING_DAYS} days left`,
    });
  };

  const reload = () => {
    let content = '';
    try {
      const { cert, key } = readTlsFiles(files);
      if (!cert.equals(current.cert) || !key.equals(current.key)) {
        content = createHash('sha256').update(cert).update(key).digest('hex');
        const next = checkTlsMaterial(cert, key);
        server.setSecureContext({ cert: next.cert, key: next.key });
        current = next;
        warnedAt = undefined;
        logCertificate();
      }
      loggedFailure = undefined;
    } catch (error) {
      const message = error instanceof TlsConfigError ? error.message : 'The replaced TLS pair could not be applied';
      if (loggedFailure !== `${content}${message}`) {
        loggedFailure = `${content}${message}`;
        logEvent('error', 'plugin_tls_reload_failed', { message: `${message}; the pair in use is kept` });
      }
    }
    warnIfExpiring();
  };

  logCertificate();
  warnIfExpiring();
  const timer = setInterval(reload, TLS_RELOAD_INTERVAL_MS);
  timer.unref();
  server.once('close', () => clearInterval(timer));
}
