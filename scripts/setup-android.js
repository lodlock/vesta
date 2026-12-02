#!/usr/bin/env node
// Android setup for a fresh clone: `node scripts/setup-android.js --help`.
// The implementation and its documentation are in
// apps/mobile/scripts/setup-android.js; see also README "Building".
"use strict";

const { main } = require("../apps/mobile/scripts/setup-android.js");

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  console.error(String((e && e.message) || e));
  process.exitCode = 1;
}
