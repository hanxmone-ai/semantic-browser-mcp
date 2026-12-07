#!/usr/bin/env node
'use strict';

const { main } = require('../lib/mcp.js');

main(process.argv.slice(2)).catch((err) => {
  process.stderr.write(`[semantic-browser-mcp] FATAL: ${err && err.message ? err.message : err}\n`);
  if (process.env.SEMANTIC_BROWSER_MCP_DEBUG && err && err.stack) process.stderr.write(err.stack + '\n');
  process.exit(1);
});
