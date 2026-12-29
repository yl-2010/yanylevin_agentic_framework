/**
 * True in a test: `node --test` sets NODE_TEST_CONTEXT, and a test file that
 * runs with plain `node` is known by its name. What the live server keeps on
 * disk then goes to a temp folder.
 */
export const IN_TEST = Boolean(process.env.NODE_TEST_CONTEXT) || /\.test\.m?js$/.test(process.argv[1] || "");
