import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";


export interface HttpServerHandle {
  /** Base URL, without a trailing slash. */
  url: string;
  /** Close the listener and wait for open connections to drain. */
  close: () => Promise<void>;
}

/**
 * Start a localhost HTTP fixture for URL-fetching tests.
 *
 * The handler runs for every request; a rejection becomes a 500 if headers are
 * still unsent. The server only binds to `127.0.0.1`, so tests never touch an
 * external network.
 */
export async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<HttpServerHandle> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(500).end(String(err));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
