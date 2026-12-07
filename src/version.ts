import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** This tool's version, from package.json (src/ and dist/ both sit one level below it). */
export const TOOL_VERSION = (require('../package.json') as { version: string }).version;
