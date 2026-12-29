// Bundles tests/run-tests.ts into tests/.out/tests.cjs. app/shopify.server is swapped for
// tests/mock-shopify.server.ts, so the tests never talk to Shopify or need any secrets.
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));

await esbuild.build({
  entryPoints: [path.join(here, "run-tests.ts")],
  outfile: path.join(here, ".out", "tests.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  logLevel: "warning",
  plugins: [
    {
      name: "mock-shopify-server",
      setup(build) {
        build.onResolve({ filter: /shopify\.server$/ }, () => ({
          path: path.join(here, "mock-shopify.server.ts"),
        }));
      },
    },
  ],
});
