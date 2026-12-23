import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { isAbsolute } from "node:path";

const limit = 64 * 1024 * 1024;

// One outstanding frame per build. Keep stderr out of the wire protocol,
// and never propagate OS error codes to the external-cache retry handler.
export class RustSession {
  private child: ChildProcessWithoutNullStreams;
  private closed: Promise<void>;
  private failed?: Error;
  private pending?: { resolve: (value: unknown) => void; reject: (error: Error) => void };
  private chunks: Buffer[] = [];
  private length = 0;
  readonly stats = { calls: 0, sentBytes: 0, receivedBytes: 0, requestMs: 0 };

  constructor(
    binary: string,
    private timeoutMs = 60_000
  ) {
    if (!isAbsolute(binary)) throw new Error("Pass an absolute path to the trusted hss-engine executable");
    const { HSS_CACHE_KEY: _secret, ...env } = process.env;
    const child = (this.child = spawn(binary, ["serve"], { shell: false, stdio: "pipe", env }));
    this.closed = new Promise((resolve) => {
      child.once("close", (code) => {
        this.fail("helper exited (" + code + ")");
        resolve();
      });
    });
    child.on("error", (error) => this.fail(error.message));
    child.stdin.on("error", (error) => this.fail(error.message));
    child.stdout.on("error", (error) => this.fail(error.message));
    child.stderr.resume();
    child.stdout.on("data", (chunk: Buffer) => {
      this.length += chunk.length;
      this.stats.receivedBytes += chunk.length;
      if (!this.pending || this.length > limit) return this.fail("invalid response size or unexpected frame");
      const end = chunk.indexOf(10);
      if (end !== -1 && end !== chunk.length - 1) return this.fail("unexpected response framing");
      this.chunks.push(chunk);
      if (end === -1) return;
      const data = Buffer.concat(this.chunks, this.length);
      this.length = 0;
      this.chunks = [];
      try {
        const reply = JSON.parse(data.toString("utf8"));
        if (reply.version !== 1) return this.fail("incompatible protocol");
        if (typeof reply.error === "string") this.pending.reject(new Error("HSS Rust engine: " + reply.error));
        else if ("value" in reply) this.pending.resolve(reply.value);
        else return this.fail("missing response value");
        this.pending = undefined;
      } catch {
        this.fail("malformed response");
      }
    });
  }

  private fail(message: string) {
    this.failed ??= new Error("HSS Rust engine: " + message);
    this.pending?.reject(this.failed);
    this.pending = undefined;
    if (this.child.exitCode === null && !this.child.killed) this.child.kill("SIGKILL");
  }

  async call(operation: Record<string, unknown>): Promise<unknown> {
    if (this.failed) throw this.failed;
    if (this.pending) throw new Error("Concurrent HSS engine request");
    const start = performance.now();
    const frame = JSON.stringify({ version: 1, ...operation }) + "\n";
    const bytes = Buffer.byteLength(frame);
    if (bytes > limit) throw new Error("HSS Rust request exceeds 64 MiB");
    this.stats.sentBytes += bytes;
    this.stats.calls++;
    const timer = setTimeout(() => this.fail("request timed out"), this.timeoutMs);
    try {
      return await new Promise((resolve, reject) => {
        this.pending = { resolve, reject };
        this.child.stdin.write(frame);
      });
    } finally {
      clearTimeout(timer);
      this.stats.requestMs += performance.now() - start;
    }
  }

  async close() {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 1500);
    await this.closed;
    clearTimeout(timer);
  }
}
