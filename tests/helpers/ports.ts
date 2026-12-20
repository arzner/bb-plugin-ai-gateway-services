import net from "node:net";

import { portInUse, touchesLivePorts } from "../../tools/livecheck/throwaway-bb.js";

/** A port the OS considers free right now (it may hand out any number, 38886 included). */
export function osFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/**
 * A free server port whose successor (the host daemon) is free too. A pair
 * that touches the working bb's ports (38885-38887) is skipped before
 * anything is sent to it, so tests never probe that bb.
 */
export async function freePortPair(
  next: () => Promise<number> = osFreePort,
  probe: (port: number) => Promise<boolean> = portInUse,
): Promise<number> {
  for (;;) {
    const port = await next();
    if (port > 65000 || touchesLivePorts(port)) continue;
    if (!(await probe(port + 1))) return port;
  }
}
