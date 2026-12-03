// Test-only ESM loader: stub Feishu sends and dotenv so the real send entry
// runs without installed dependencies, credentials, or external network access.
import fs from 'node:fs';

const MESSAGE_STUB = new URL('./card-entry-message-stub.mjs', import.meta.url);
const DOTENV_STUB = `export default { config() {} };`;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'dotenv') {
    return { url: 'data:text/javascript,export default { config() {} };', shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.endsWith('/src/lib/message.js')) {
    return { format: 'module', shortCircuit: true, source: fs.readFileSync(MESSAGE_STUB, 'utf8') };
  }
  if (url.includes('/node_modules/dotenv/')) {
    return { format: 'module', shortCircuit: true, source: DOTENV_STUB };
  }
  return nextLoad(url, context);
}
