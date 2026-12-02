import {
  createConnection,
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net";

/**
 * Controllable local TCP proxy forwarding to a real Docker service (Postgres
 * or Redis).
 *
 * Used by fault-injection integration tests to trigger socket errors
 * (`ECONNRESET` on active connections, `ECONNREFUSED` during an outage)
 * without mocking drivers or restarting shared containers.
 */
export interface TcpProxy {
  /** Local ephemeral port on `127.0.0.1`. */
  readonly port: number;
  /** Rewrite a connection URL (`postgres://` or `redis://`) to route through this proxy. */
  urlFor: (baseUrl: string) => string;
  /** Number of currently active proxied TCP connections. */
  activeConnections: () => number;
  /** Abruptly destroy all active sockets (`ECONNRESET`) while keeping the port open. */
  dropConnections: () => void;
  /** Destroy active sockets and stop accepting connections (`ECONNREFUSED` outage). */
  pause: () => Promise<void>;
  /** Start accepting connections again on the same port after `pause()`. */
  resume: () => Promise<void>;
  /** Permanently shut down the proxy and destroy all sockets. */
  close: () => Promise<void>;
}

interface SocketPair {
  client: Socket;
  upstream: Socket;
}

function attachForwarding(
  server: Server,
  targetHost: string,
  targetPort: number,
  pairs: Set<SocketPair>,
): void {
  server.on("connection", (client) => {
    const upstream = createConnection({ host: targetHost, port: targetPort });
    const pair: SocketPair = { client, upstream };
    pairs.add(pair);

    const teardown = (): void => {
      pairs.delete(pair);
      if (!client.destroyed) client.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    client.on("error", teardown);
    upstream.on("error", teardown);
    client.on("close", teardown);
    upstream.on("close", teardown);

    client.pipe(upstream);
    upstream.pipe(client);
  });
}

function listenOn(server: Server, port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve((server.address() as AddressInfo).port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ host: "127.0.0.1", port });
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

/**
 * Start a real TCP proxy targeting `targetUrl` (any URL with hostname + port).
 *
 * @param targetUrl - Real service URL such as Postgres or Redis.
 */
export async function startTcpProxy(targetUrl: string): Promise<TcpProxy> {
  const parsed = new URL(targetUrl);
  const targetHost = parsed.hostname;
  const targetPort = Number(parsed.port);
  if (!Number.isInteger(targetPort) || targetPort <= 0) {
    throw new Error(`Target URL must include an explicit port: ${targetUrl}`);
  }

  const pairs = new Set<SocketPair>();
  let server = createServer();
  attachForwarding(server, targetHost, targetPort, pairs);
  const port = await listenOn(server, 0);

  const dropConnections = (): void => {
    for (const pair of [...pairs]) {
      pair.client.destroy();
      pair.upstream.destroy();
      pairs.delete(pair);
    }
  };

  return {
    port,
    urlFor(baseUrl: string): string {
      const rewritten = new URL(baseUrl);
      rewritten.hostname = "127.0.0.1";
      rewritten.port = String(port);
      return rewritten.toString();
    },
    activeConnections: () => pairs.size,
    dropConnections,
    async pause(): Promise<void> {
      dropConnections();
      await closeServer(server);
    },
    async resume(): Promise<void> {
      if (server.listening) return;
      server = createServer();
      attachForwarding(server, targetHost, targetPort, pairs);
      await listenOn(server, port);
    },
    async close(): Promise<void> {
      dropConnections();
      await closeServer(server);
    },
  };
}
