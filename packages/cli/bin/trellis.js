#!/usr/bin/env node

import { requireNodeRuntime } from "../dist/utils/node-runtime.js";

try {
  requireNodeRuntime();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
import("../dist/cli/index.js");
