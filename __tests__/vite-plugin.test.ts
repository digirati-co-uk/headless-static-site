import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const cachedBuildMock = vi.fn(async (_options: { dev?: boolean; cache?: boolean; emit?: boolean }) => ({
  buildConfig: {
    buildDir: ".iiif/build",
  },
}));
const requestMock = vi.fn(async (_path: string) => new Response(null));
const emitterListeners = new Map<string, Set<(payload: any) => void>>();
const emitterMock = {
  emit(event: string, payload?: any) {
    const listeners = emitterListeners.get(event);
    if (!listeners) {
      return;
    }
    for (const listener of listeners) {
      listener(payload);
    }
  },
  on: vi.fn((event: string, listener: (payload: any) => void) => {
    if (!emitterListeners.has(event)) {
      emitterListeners.set(event, new Set());
    }
    emitterListeners.get(event)?.add(listener);
  }),
};
const createServerMock = vi.fn(async (_config: any, serverOptions: any = {}) => {
  let buildNumber = 0;
  return {
    _extra: {
      cachedBuild: async (options: any) => {
        const context = options.dev ? "development" : "production";
        const currentBuild = ++buildNumber;
        await serverOptions.onBuild?.({ type: "start", context, buildNumber: currentBuild });
        try {
          const output = await cachedBuildMock(options);
          await serverOptions.onBuild?.({
            type: "success",
            context,
            buildNumber: currentBuild,
            buildDir: output.buildConfig.buildDir,
            durationMs: 0,
          });
          return output;
        } catch (error) {
          await serverOptions.onBuild?.({ type: "error", context, buildNumber: currentBuild, error, durationMs: 0 });
          throw error;
        }
      },
      app: { fetch: vi.fn() },
      emitter: emitterMock,
    },
    request: requestMock,
  };
});

vi.mock("../src/create-server", () => ({
  createServer: (...args: Parameters<typeof createServerMock>) => createServerMock(...args),
}));

// Vite supports both function hooks and hooks with ordering metadata.
function hookHandler<T>(hook: T | { handler: T } | undefined): T | undefined {
  return typeof hook === "object" && hook !== null && "handler" in hook ? hook.handler : hook;
}

describe("vite plugin lifecycle", () => {
  let runtimeRoot = "";
  let testDir = "";

  beforeEach(async () => {
    runtimeRoot = await mkdtemp(join(tmpdir(), "iiif-hss-vite-runtime-"));
    process.env.VITEST = "";
    cachedBuildMock.mockClear();
    requestMock.mockClear();
    createServerMock.mockClear();
    emitterMock.on.mockClear();
    emitterListeners.clear();
  });

  afterEach(async () => {
    await rm(runtimeRoot, { recursive: true, force: true });
    if (testDir) {
      await rm(testDir, { recursive: true, force: true });
      testDir = "";
    }
  });

  test("runs build hook safely in build mode without starting watch", async () => {
    const { iiifPlugin } = await import("../src/vite-plugin");
    const outgoingFetch = vi.fn();
    const plugin = iiifPlugin({
      fetch: outgoingFetch,
      enabled: true,
      config: {
        stores: {
          local: {
            type: "iiif-remote",
            url: "https://example.org/iiif/collection.json",
          },
        },
      },
    });

    await hookHandler(plugin.configResolved)?.({
      command: "build",
      mode: "production",
    } as any);

    await hookHandler(plugin.buildStart)?.call({} as any, {} as any);

    expect(createServerMock).toHaveBeenCalledTimes(1);
    expect(createServerMock.mock.calls[0]?.[1]).toMatchObject({ fetch: outgoingFetch });
    expect(cachedBuildMock).toHaveBeenCalledTimes(1);
    expect(cachedBuildMock).toHaveBeenCalledWith({ cache: false, emit: true });
    expect(requestMock).not.toHaveBeenCalledWith("/watch");
  });

  test("emits production success and no-store skipped lifecycle events", async () => {
    testDir = await mkdtemp(join(tmpdir(), "iiif-hss-vite-lifecycle-"));
    const events: any[] = [];
    const { iiifPlugin } = await import("../src/vite-plugin");
    const successPlugin = iiifPlugin({
      enabled: true,
      onBuild: async (event) => {
        events.push(event);
      },
      config: {
        stores: {
          remote: { type: "iiif-remote", url: "https://example.org/manifest.json" },
        },
      },
    });
    await hookHandler(successPlugin.configResolved)?.({ command: "build", mode: "production", root: testDir } as any);
    await hookHandler(successPlugin.buildStart)?.call({} as any, {} as any);
    expect(events.map((event) => event.type)).toEqual(["start", "success"]);

    events.length = 0;
    await writeFile(join(testDir, "missing.yml"), "stores:\n  local:\n    type: iiif-json\n    path: missing\n");
    const skippedPlugin = iiifPlugin({
      enabled: true,
      onBuild: (event) => {
        events.push(event);
      },
      configFile: "missing.yml",
    });
    await hookHandler(skippedPlugin.configResolved)?.({ command: "build", mode: "production", root: testDir } as any);
    await hookHandler(skippedPlugin.buildStart)?.call({} as any, {} as any);
    expect(events.map((event) => event.type)).toEqual(["skipped"]);
    expect(events[0].reason).toBe("no-buildable-stores");
  });

  test("uses explicit serverUrl option for build-time emitted IDs", async () => {
    const { iiifPlugin } = await import("../src/vite-plugin");
    const plugin = iiifPlugin({
      enabled: true,
      serverUrl: "https://iiif.example.org",
      config: {
        stores: {
          local: {
            type: "iiif-remote",
            url: "https://example.org/iiif/collection.json",
          },
        },
      },
    });

    await hookHandler(plugin.configResolved)?.({
      command: "build",
      mode: "production",
      root: runtimeRoot,
      build: {
        outDir: "dist",
      },
    } as any);

    await hookHandler(plugin.buildStart)?.call({} as any, {} as any);

    const configured = createServerMock.mock.calls.at(-1)?.[0] as any;
    expect(configured.server?.url).toBe("https://iiif.example.org/iiif");
  });

  test("uses deployment env URL defaults in build mode", async () => {
    const originalServerUrl = process.env.SERVER_URL;
    const originalVercelUrl = process.env.VERCEL_URL;
    try {
      delete process.env.SERVER_URL;
      process.env.VERCEL_URL = "my-site.vercel.app";

      const { iiifPlugin } = await import("../src/vite-plugin");
      const plugin = iiifPlugin({
        enabled: true,
        config: {
          server: {
            // Clear server URL so env-based build URL fallback can be asserted.
            url: "",
          },
          stores: {
            local: {
              type: "iiif-remote",
              url: "https://example.org/iiif/collection.json",
            },
          },
        },
      });

      await hookHandler(plugin.configResolved)?.({
        command: "build",
        mode: "production",
        root: runtimeRoot,
        build: {
          outDir: "dist",
        },
      } as any);

      await hookHandler(plugin.buildStart)?.call({} as any, {} as any);

      const configured = createServerMock.mock.calls.at(-1)?.[0] as any;
      expect(configured.server?.url).toBe("https://my-site.vercel.app/iiif");
    } finally {
      if (typeof originalServerUrl === "string") {
        process.env.SERVER_URL = originalServerUrl;
      } else {
        delete process.env.SERVER_URL;
      }
      if (typeof originalVercelUrl === "string") {
        process.env.VERCEL_URL = originalVercelUrl;
      } else {
        delete process.env.VERCEL_URL;
      }
    }
  });

  test("skips build work when vite command is serve", async () => {
    const { iiifPlugin } = await import("../src/vite-plugin");
    const plugin = iiifPlugin({
      enabled: true,
      config: {
        stores: {
          local: {
            type: "iiif-remote",
            url: "https://example.org/iiif/collection.json",
          },
        },
      },
    });

    await hookHandler(plugin.configResolved)?.({
      command: "serve",
      mode: "development",
    } as any);

    await hookHandler(plugin.buildStart)?.call({} as any, {} as any);

    expect(createServerMock).not.toHaveBeenCalled();
    expect(cachedBuildMock).not.toHaveBeenCalled();
  });

  test("is disabled by default in vitest environment", async () => {
    process.env.VITEST = "true";
    const { iiifPlugin } = await import("../src/vite-plugin");
    const plugin = iiifPlugin({
      config: {
        stores: {
          local: {
            type: "iiif-remote",
            url: "https://example.org/iiif/collection.json",
          },
        },
      },
    });

    await hookHandler(plugin.configResolved)?.({
      command: "build",
      mode: "test",
    } as any);

    await hookHandler(plugin.buildStart)?.call({} as any, {} as any);

    expect(createServerMock).not.toHaveBeenCalled();
    expect(cachedBuildMock).not.toHaveBeenCalled();
  });

  test("mounts middleware in preview mode", async () => {
    const { iiifPlugin } = await import("../src/vite-plugin");
    const plugin = iiifPlugin({
      enabled: true,
      config: {
        stores: {
          local: {
            type: "iiif-remote",
            url: "https://example.org/iiif/collection.json",
          },
        },
      },
    });

    await hookHandler(plugin.configResolved)?.({
      command: "serve",
      mode: "production",
      root: runtimeRoot,
      build: {
        outDir: "dist",
      },
    } as any);

    const use = vi.fn();
    await hookHandler(plugin.configurePreviewServer)?.({
      config: {
        preview: {
          host: "127.0.0.1",
          port: 4173,
        },
      },
      middlewares: {
        use,
      },
    } as any);

    expect(createServerMock).toHaveBeenCalledTimes(1);
    expect(use).toHaveBeenCalledTimes(1);
    expect(use.mock.calls[0][0]).toBe("/iiif");
    expect(typeof use.mock.calls[0][1]).toBe("function");
  });

  test("prints IIIF debug URL after Vite local URL", async () => {
    const { iiifPlugin } = await import("../src/vite-plugin");
    const plugin = iiifPlugin({
      enabled: true,
      basePath: "/iiif",
      config: {
        stores: {
          local: {
            type: "iiif-remote",
            url: "https://example.org/iiif/collection.json",
          },
        },
      },
    });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => void 0);
    const printUrls = vi.fn(() => {
      console.log("  ➜  Local:   http://localhost:5173/");
    });
    const use = vi.fn();
    const devServer = {
      config: {
        server: {
          host: "localhost",
          port: 5173,
        },
      },
      httpServer: {
        listening: false,
      },
      resolvedUrls: {
        local: ["http://localhost:5173/"],
        network: [],
      },
      printUrls,
      middlewares: {
        use,
      },
    } as any;

    try {
      await hookHandler(plugin.configureServer)?.(devServer);
      await vi.waitFor(() => expect(cachedBuildMock).toHaveBeenCalledTimes(1));
      devServer.printUrls();
      expect(logSpy).toHaveBeenCalledWith("  ➜  Local:   http://localhost:5173/");
      expect(
        logSpy.mock.calls.find(([line]) => String(line).includes("IIIF:") && String(line).includes("/iiif/_debug"))
      ).toBeTruthy();
      expect(logSpy.mock.calls.find(([line]) => String(line).includes("IIIF server started at /iiif"))).toBeUndefined();
    } finally {
      logSpy.mockRestore();
    }
  });

  test("triggers Vite full-reload when IIIF resources refresh", async () => {
    const { iiifPlugin } = await import("../src/vite-plugin");
    const plugin = iiifPlugin({
      enabled: true,
      config: {
        stores: {
          local: {
            type: "iiif-remote",
            url: "https://example.org/iiif/collection.json",
          },
        },
      },
    });

    await hookHandler(plugin.configResolved)?.({
      command: "serve",
      mode: "development",
      root: runtimeRoot,
      build: {
        outDir: "dist",
      },
    } as any);

    const wsSend = vi.fn();
    await hookHandler(plugin.configureServer)?.({
      config: {
        server: {
          host: "localhost",
          port: 5173,
        },
      },
      middlewares: {
        use: vi.fn(),
      },
      httpServer: {
        listening: false,
      },
      ws: {
        send: wsSend,
      },
    } as any);

    await vi.waitFor(() => expect(cachedBuildMock).toHaveBeenCalledTimes(1));

    emitterMock.emit("file-refresh", { path: "content/demo.json" });

    await vi.waitFor(() => {
      expect(wsSend).toHaveBeenCalledWith({ type: "full-reload", path: "*" });
    });
  });

  test("rebuilds IIIF output when actual Vite listen port differs", async () => {
    const { iiifPlugin } = await import("../src/vite-plugin");
    const plugin = iiifPlugin({
      enabled: true,
      config: {
        stores: {
          local: {
            type: "iiif-remote",
            url: "https://example.org/iiif/collection.json",
          },
        },
      },
    });

    await hookHandler(plugin.configResolved)?.({
      command: "serve",
      mode: "development",
      root: runtimeRoot,
      build: {
        outDir: "dist",
      },
    } as any);

    const callbacks = new Map<string, () => void>();
    const httpServer = {
      listening: false,
      address: vi.fn(() => ({
        address: "::",
        port: 5199,
      })),
      once: vi.fn((event: string, callback: () => void) => {
        callbacks.set(event, callback);
      }),
    };

    await hookHandler(plugin.configureServer)?.({
      config: {
        server: {
          host: "localhost",
          port: 5173,
        },
      },
      middlewares: {
        use: vi.fn(),
      },
      httpServer,
      ws: {
        send: vi.fn(),
      },
    } as any);

    await vi.waitFor(() => {
      expect(cachedBuildMock).toHaveBeenCalledTimes(1);
    });
    const listening = callbacks.get("listening");
    expect(listening).toBeDefined();

    httpServer.listening = true;
    listening?.();

    await vi.waitFor(() => {
      expect(cachedBuildMock).toHaveBeenCalledTimes(2);
    });
  });

  test("copies iiif artifacts into vite outDir on closeBundle", async () => {
    testDir = await mkdtemp(join(tmpdir(), "iiif-hss-vite-plugin-"));
    const source = join(testDir, ".iiif", "build");
    const sourceMeta = join(source, "meta");
    const outDir = join(testDir, "dist");
    await mkdir(sourceMeta, { recursive: true });
    await writeFile(join(source, "collection.json"), JSON.stringify({ type: "Collection" }));
    await writeFile(join(sourceMeta, "sitemap.json"), JSON.stringify({ test: true }));

    const { iiifPlugin } = await import("../src/vite-plugin");
    const plugin = iiifPlugin({
      enabled: true,
      iiifBuildDir: source,
      outSubDir: "iiif",
      config: {
        stores: {
          local: {
            type: "iiif-remote",
            url: "https://example.org/iiif/collection.json",
          },
        },
      },
    });

    await hookHandler(plugin.configResolved)?.({
      command: "build",
      mode: "production",
      root: testDir,
      build: {
        outDir,
      },
    } as any);

    await hookHandler(plugin.closeBundle)?.call({} as any);

    const copiedCollection = join(outDir, "iiif", "collection.json");
    const copiedSitemap = join(outDir, "iiif", "meta", "sitemap.json");
    expect(existsSync(copiedCollection)).toBe(true);
    expect(existsSync(copiedSitemap)).toBe(true);
    const loaded = JSON.parse(await readFile(copiedCollection, "utf-8"));
    expect(loaded.type).toBe("Collection");
  });

  test("copies iiif artifacts into vite outDir/iiif by default", async () => {
    testDir = await mkdtemp(join(tmpdir(), "iiif-hss-vite-plugin-default-subdir-"));
    const source = join(testDir, ".iiif", "build");
    const outDir = join(testDir, "dist");
    await mkdir(source, { recursive: true });
    await mkdir(outDir, { recursive: true });
    await writeFile(join(source, "collection.json"), JSON.stringify({ type: "Collection" }));

    const { iiifPlugin } = await import("../src/vite-plugin");
    const plugin = iiifPlugin({
      enabled: true,
      iiifBuildDir: source,
      config: {
        stores: {
          local: {
            type: "iiif-remote",
            url: "https://example.org/iiif/collection.json",
          },
        },
      },
    });

    await hookHandler(plugin.configResolved)?.({
      command: "build",
      mode: "production",
      root: testDir,
      build: {
        outDir,
      },
    } as any);

    await hookHandler(plugin.closeBundle)?.call({} as any);

    const copiedCollection = join(outDir, "iiif", "collection.json");
    expect(existsSync(copiedCollection)).toBe(true);
    const loaded = JSON.parse(await readFile(copiedCollection, "utf-8"));
    expect(loaded.type).toBe("Collection");
  });

  test("builds remote content store from shorthand options", async () => {
    const { iiifPlugin } = await import("../src/vite-plugin");
    const plugin = iiifPlugin({
      enabled: true,
      collection: "https://example.org/iiif/collection.json",
      save: true,
      folder: "./overrides",
    });

    await hookHandler(plugin.configResolved)?.({
      command: "serve",
      mode: "development",
      root: runtimeRoot,
      build: {
        outDir: "dist",
      },
    } as any);

    const use = vi.fn();
    await hookHandler(plugin.configureServer)?.({
      config: {
        server: {
          host: "localhost",
          port: 5173,
        },
      },
      middlewares: {
        use,
      },
      httpServer: {
        listening: false,
      },
    } as any);

    const configured = createServerMock.mock.calls.at(-1)?.[0] as any;
    expect(configured.stores.content.type).toBe("iiif-remote");
    expect(configured.stores.content.url).toBe("https://example.org/iiif/collection.json");
    expect(configured.stores.content.saveManifests).toBe(true);
    expect(configured.stores.content.overrides).toBe("./overrides");
    expect(configured.stores.default).toBeUndefined();
  });

  test("discovers config and content from Vite root when process cwd differs", async () => {
    testDir = await mkdtemp(join(tmpdir(), "iiif-hss-vite-root-"));
    await mkdir(join(testDir, "content"), { recursive: true });
    await writeFile(join(testDir, "custom.yml"), "stores:\n  local:\n    type: iiif-json\n    path: ./content\n");
    await writeFile(join(testDir, "content", "demo.json"), JSON.stringify({ type: "Manifest", id: "demo" }));

    const { iiifPlugin } = await import("../src/vite-plugin");
    const plugin = iiifPlugin({ enabled: true, configFile: "custom.yml" });
    await hookHandler(plugin.configResolved)?.({ command: "build", mode: "production", root: testDir } as any);
    await hookHandler(plugin.buildStart)?.call({} as any, {} as any);

    expect(createServerMock.mock.calls.at(-1)?.[0].stores.local.path).toBe("./content");
    expect(createServerMock.mock.calls.at(-1)?.[1].projectRoot).toBe(testDir);
    expect(cachedBuildMock).toHaveBeenCalledWith({ cache: false, emit: true });
  });

  test("merges inline config with iiif-config folder config", async () => {
    testDir = await mkdtemp(join(tmpdir(), "iiif-hss-vite-merge-"));
    await mkdir(join(testDir, "iiif-config", "stores"), { recursive: true });
    await mkdir(join(testDir, "iiif-config", "config"), { recursive: true });
    await writeFile(join(testDir, "iiif-config", "config.yml"), "");
    await writeFile(
      join(testDir, "iiif-config", "stores", "local.json"),
      JSON.stringify({ type: "iiif-json", path: "./content" })
    );
    await writeFile(
      join(testDir, "iiif-config", "config", "extract-topics.json"),
      JSON.stringify({
        topicTypes: {
          date: ["Year"],
        },
      })
    );

    const { iiifPlugin } = await import("../src/vite-plugin");
    const plugin = iiifPlugin({
      enabled: true,
      config: {
        config: {
          "extract-topics": {
            topicTypes: {
              contributor: ["Contributor"],
            },
          },
        },
      },
    });

    await hookHandler(plugin.configResolved)?.({
      command: "serve",
      mode: "development",
      root: testDir,
      build: {
        outDir: "dist",
      },
    } as any);

    await hookHandler(plugin.configureServer)?.({
      config: {
        server: {
          host: "localhost",
          port: 5173,
        },
      },
      middlewares: {
        use: vi.fn(),
      },
      httpServer: {
        listening: false,
      },
    } as any);

    const configured = createServerMock.mock.calls.at(-1)?.[0] as any;
    expect(configured.stores.local).toEqual({
      type: "iiif-json",
      path: "./content",
    });
    expect(configured.config["extract-topics"].topicTypes).toEqual({
      date: ["Year"],
      contributor: ["Contributor"],
    });
  });

  test("rejects shorthand-only options without manifest or collection URLs", async () => {
    const { iiifPlugin } = await import("../src/vite-plugin");
    const plugin = iiifPlugin({
      enabled: true,
      save: true,
    });

    await hookHandler(plugin.configResolved)?.({
      command: "serve",
      mode: "development",
      root: runtimeRoot,
      build: {
        outDir: "dist",
      },
    } as any);

    await expect(
      hookHandler(plugin.configureServer)?.({
        config: {
          server: {
            host: "localhost",
            port: 5173,
          },
        },
        middlewares: {
          use: vi.fn(),
        },
      } as any)
    ).rejects.toThrow("`save` can only be used");
  });

  test("resets dev cache on config hash change and preserves request cache", async () => {
    testDir = await mkdtemp(join(tmpdir(), "iiif-hss-vite-config-hash-"));
    const cacheDir = join(testDir, ".iiif", "dev", "cache");
    const requestsDir = join(testDir, ".iiif", "cache", "_requests");
    const staleDir = join(cacheDir, "stale");
    const requestFile = join(requestsDir, "request.json");
    const staleFile = join(staleDir, "old.json");

    await mkdir(requestsDir, { recursive: true });
    await mkdir(staleDir, { recursive: true });
    await writeFile(requestFile, JSON.stringify({ ok: true }));
    await writeFile(staleFile, JSON.stringify({ stale: true }));

    const configure = async (collection: string) => {
      const { iiifPlugin } = await import("../src/vite-plugin");
      const plugin = iiifPlugin({
        enabled: true,
        collection,
      });

      await hookHandler(plugin.configResolved)?.({
        command: "serve",
        mode: "development",
        root: testDir,
        build: {
          outDir: "dist",
        },
      } as any);

      await hookHandler(plugin.configureServer)?.({
        config: {
          server: {
            host: "localhost",
            port: 5173,
          },
        },
        middlewares: {
          use: vi.fn(),
        },
        httpServer: {
          listening: false,
        },
      } as any);
    };

    await configure("https://example.org/iiif/a/collection.json");
    await vi.waitFor(() => {
      expect(existsSync(join(testDir, ".iiif", "dev", ".config-hash"))).toBe(true);
    });

    await writeFile(staleFile, JSON.stringify({ stale: "again" }));

    await configure("https://example.org/iiif/b/collection.json");
    await vi.waitFor(() => {
      expect(existsSync(staleFile)).toBe(false);
    });
    expect(existsSync(requestFile)).toBe(true);
  });
});
