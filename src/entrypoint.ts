#!/usr/bin/env node
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import { Command, InvalidArgumentError } from "commander";
import { createProjectServer } from "./server";
import { resolveHostUrl } from "./util/resolve-host-url";

const program = new Command();

program
  //
  .option("--no-cache", "Disable caching")
  .option("--no-network-cache", "Disable network request caching")
  .option("--debug", "Debug building")
  .option("-c, --config <path>", "Path to config file")
  .option("-s, --scripts <path>", "Build scripts")
  .option("-p, --port <port>", "HTTP port", (value) => {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new InvalidArgumentError("Expected an HTTP port");
    return port;
  })
  .parse(process.argv);

const options = program.opts();

const server = await createProjectServer(options.config, undefined, options.scripts, options.port);
const { app, emitter } = server._extra;

const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app: app });

app.get(
  "/ws",
  upgradeWebSocket(() => {
    let listener: ((event: string) => void) | undefined;
    return {
      onOpen: (_event, ws) => {
        listener = (event) => ws.send(event);
        emitter.on("*", listener);
      },
      onClose: () => {
        if (listener) emitter.off("*", listener);
      },
      onError: (evt) => {
        if (listener) emitter.off("*", listener);
        console.log("WebSocket error", evt);
      },
    };
  })
);

console.log(`Server running: ${resolveHostUrl(`http://localhost:${server.port}`)}`);
const runningServer = serve(server);
runningServer.on("close", server._extra.close);
injectWebSocket(runningServer);

try {
  // @todo make this optional?
  await server.request(
    `/build?cache=${options.cache ? "true" : "false"}&networkCache=${options.networkCache ? "true" : "false"}&emit=true&debug=${Boolean(options.debug)}`
  );
  await server.request("/watch");
} catch (error) {
  console.error(error);
}
