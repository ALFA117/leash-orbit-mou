import type { Server } from "node:http";
import type express from "express";
import { checkPort } from "./config.ts";

/** Listen on 127.0.0.1 only, on a port between 9100 and 9199. */
export function listen(app: express.Express, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(checkPort(port), "127.0.0.1", (err?: Error) => (err ? reject(err) : resolve(server)));
  });
}

export function close(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}
