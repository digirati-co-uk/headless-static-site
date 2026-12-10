import { createServer } from "./create-server";
import { resolveConfigSource } from "./util/get-config";

export async function createProjectServer(configPath?: string, projectRoot = process.cwd(), scripts?: string, port?: number) {
  const { config, ...configSource } = await resolveConfigSource(configPath, projectRoot);
  return createServer(config, { configSource, projectRoot, scripts, port });
}
