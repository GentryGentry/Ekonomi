#!/usr/bin/env node
import { runCli } from './main.js';

const code = await runCli(process.argv.slice(2), { out: s => console.log(s), err: s => console.error(s) }, process.env);
process.exit(code);
