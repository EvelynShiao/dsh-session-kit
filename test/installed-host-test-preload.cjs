// Optional preload for legacy fixtures with old absolute installed-package paths.
// Run under the installed runtime with ELECTRON_RUN_AS_NODE=1 on Desktop.
const { createRequire, registerHooks } = require('node:module');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const host = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
const lib = pathToFileURL(join(__dirname, '..', 'lib') + '/').href;
const exciseFixture = pathToFileURL(join(__dirname, 'excise-fixture.test.cjs')).href;
registerHooks({
  resolve(specifier, context, next) {
    const pluginImport = context.parentURL?.startsWith(lib) &&
      (specifier.startsWith('@deepseek-ai/') || specifier === 'zod');
    const oldSessionPath = context.parentURL === exciseFixture &&
      specifier.endsWith('/node_modules/@deepseek-ai/dsh-session/lib/index.js');
    if (!pluginImport && !oldSessionPath) return next(specifier, context);
    const resolved = host.resolve(oldSessionPath ? '@deepseek-ai/dsh-session' : specifier);
    return next(pathToFileURL(resolved).href, context);
  },
});
