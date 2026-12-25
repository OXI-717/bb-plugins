import {defineConfig,configDefaults} from 'vitest/config';
import {fileURLToPath} from 'node:url';
export default defineConfig({
 resolve:{alias:{'@':fileURLToPath(new URL('.',import.meta.url))}},
 test:{setupFiles:['./russian-browser.ts'],exclude:[...configDefaults.exclude,'test/**']}
});
