/**
 * A fake Postgres server that accepts a connection, lets the client log in, and then never answers (GitHub #662, cross-agent review
 * CR-001): a `net` server on 127.0.0.1, on a port the system picks.
 *
 * It answers the client's first message, the StartupMessage (`pg` sends no SSLRequest unless ssl is configured), with AuthenticationOk
 * and ReadyForQuery, which is all `pg` needs to treat the connection as ready. After that it reads and ignores everything, so the
 * client's `Q` message (a query) is never answered: the situation a connection pool's connect timeout does not bound.
 *
 * It counts the connections opened and closed. A client that ends its connection (`Terminate` and a half-close) makes the server close
 * its side too (`allowHalfOpen` is off), so `closed` catches up with `opened` once every client has been destroyed.
 */

import * as net from 'node:net';

/** `R`, length 8, authentication code 0: the server accepts the login. */
const AUTHENTICATION_OK = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
/** `Z`, length 5, transaction status `I` (idle): the server is ready for a query. */
const READY_FOR_QUERY = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);

export interface HungPostgresServer {
  /** The port the server listens on, on 127.0.0.1. */
  readonly port: number;
  /** Connections accepted so far. */
  readonly opened: number;
  /** Connections that have closed so far. */
  readonly closed: number;
  /** Destroys every open connection and stops listening. Safe to call twice. */
  stop(): Promise<void>;
}

export async function startHungPostgresServer(): Promise<HungPostgresServer> {
  const sockets = new Set<net.Socket>();
  const counts = { opened: 0, closed: 0 };

  const server = net.createServer((socket) => {
    counts.opened++;
    sockets.add(socket);
    let loggedIn = false;
    socket.on('data', () => {
      if (loggedIn) return; // the query is read and never answered
      loggedIn = true;
      socket.write(Buffer.concat([AUTHENTICATION_OK, READY_FOR_QUERY]));
    });
    socket.on('error', () => undefined); // a client that is destroyed resets the connection: not a failure of the fake
    socket.on('close', () => {
      counts.closed++;
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as net.AddressInfo;

  return {
    port,
    get opened() {
      return counts.opened;
    },
    get closed() {
      return counts.closed;
    },
    async stop() {
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
