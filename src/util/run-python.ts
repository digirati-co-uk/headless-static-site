import { spawn } from "node:child_process";
import PyDetect from "detect-python-interpreter";

export function runPython<Output, Input>(
  scriptPath: string,
  args: string[],
  stdInput?: Input,
  timeout = 30_000
): Promise<Output> {
  return new Promise((resolve, reject) => {
    const py = spawn(PyDetect.detect(), [scriptPath, ...args]);
    let stdout = "";
    let stderr = "";

    const timer = setTimeout(() => {
      py.kill();
      reject(new Error(`Python timed out after ${timeout}ms`));
    }, timeout);
    py.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
    py.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
    py.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    py.stdin.on("error", reject);
    py.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(stderr.trim() || `Python exited with ${signal || code}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim() || "{}"));
      } catch (error) {
        reject(error);
      }
    });
    py.stdin.end(stdInput === undefined ? undefined : JSON.stringify(stdInput));
  });
}
