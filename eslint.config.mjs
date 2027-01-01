import globals from 'globals';

const rules = {
  'no-undef': 'error',
  'no-unused-vars': 'error',
  'max-lines-per-function': ['error', { max: 150, skipBlankLines: true, skipComments: true }],
};

export default [
  {
    files: ['*.mjs', 'eval/*.mjs', 'mac/*.mjs', 'scripts/*.mjs', 'test/*.mjs'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: globals.node },
    rules,
  },
  {
    files: ['test/*.mjs'],
    rules: { 'max-lines-per-function': 'off' },
  },
  {
    files: ['vendor/vl-*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'script',
      globals: { ...globals.browser, DOMPurify: 'readonly', module: 'readonly' },
    },
    rules,
  },
];
