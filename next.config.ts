import type { NextConfig } from "next";

// Note: do not add @pump-fun/pump-sdk to `serverExternalPackages`. Loaded as a
// native ES module it fails (a dependency imports a named export from a
// CommonJS build of anchor); bundled, it works.
const config: NextConfig = {};

export default config;
