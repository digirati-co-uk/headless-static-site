import { isAbsolute, relative, resolve, sep } from "node:path";
import micromatch from "micromatch";
import { readAllFiles } from "./read-all-files.ts";

export function readFilteredFiles(
  store: {
    path: string;
    pattern?: string;
    ignore?: string | string[];
  },
  allFiles = [...readAllFiles(store.path)].sort()
) {
  if (!store.pattern && !store.ignore) return allFiles;

  const compile = (pattern: string) => ({
    absolute: isAbsolute(pattern.replace(/^!+/, "")),
    matches: micromatch.matcher(pattern),
  });
  const pattern = compile(store.pattern || "**/*");
  const ignore = (typeof store.ignore === "string" ? [store.ignore] : store.ignore || []).filter(Boolean).map(compile);
  return allFiles.filter((file) => {
    const localPath = relative(store.path, file).split(sep).join("/");
    const absolutePath = resolve(file).split(sep).join("/");
    return (
      pattern.matches(pattern.absolute ? absolutePath : localPath) &&
      !ignore.some(({ absolute, matches }) => matches(absolute ? absolutePath : localPath))
    );
  });
}
