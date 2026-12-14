/**
 * Version of the code that writes the registry. It is kept here and not read from
 * package.json because this module also ends up in the esbuild bundle of the extension,
 * where package.json cannot be reached at run time. A test checks that the two agree.
 */
export const VERSION = '0.2.0';
