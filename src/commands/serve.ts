import { resolveHostUrl } from "../util/resolve-host-url";

type ServeOptions = {
  build?: boolean;
  watch?: boolean;
  config?: string;
  scripts?: string;
};

export async function serveCommand(options: ServeOptions) {
  const [{ serve }, { createProjectServer }] = await Promise.all([import("@hono/node-server"), import("../server")]);
  const app = await createProjectServer(options.config, undefined, options.scripts);
  console.log("Building initial assets...");

  if (options.build) {
    await app.request("/build?cache=true&emit=true&ui=true");
  }
  if (options.watch) {
    await app.request("/watch");
  }

  console.log(`Server running: ${resolveHostUrl(`http://localhost:${app.port}`)}`);
  const server = serve(app);
  server.on("close", app._extra.close);
}
