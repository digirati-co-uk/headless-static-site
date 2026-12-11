import type { FileHandler } from "./file-handler.ts";

export function isYamlFile(path: string) {
  return /\.ya?ml$/i.test(path);
}

export function readIiifFile(files: FileHandler, path: string, fresh = false) {
  return isYamlFile(path) ? files.readYaml(path) : files.loadJson(path, fresh);
}
