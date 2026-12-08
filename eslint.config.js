// @ts-check
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// Phase 2 is read-only in the browser (docs/history/PLAN.md section 4): no keyboard, no typing, no form input,
// no script injection, no cookie or storage access. Clicks and hovers only through the allowlisted
// helpers in src/docsExport/selectors.ts (clickAllowed, clickAllowedByName, hoverAllowedByName).
const BROWSER_FORBIDDEN_CALLS =
  '^(press|pressSequentially|type|fill|clear|insertText|dispatchEvent|evaluate|evaluateHandle|' +
  'evaluateAll|addInitScript|addScriptTag|exposeFunction|exposeBinding|dblclick|tap|check|uncheck|' +
  'setChecked|selectOption|selectText|setInputFiles|dragTo|dragAndDrop|cookies|addCookies|' +
  'clearCookies|storageState|setExtraHTTPHeaders)$';
const browserRestrictions = [
  {
    selector: "MemberExpression[property.name='keyboard']",
    message: 'Phase 2 never sends keyboard input (docs/history/PLAN.md section 4).',
  },
  {
    selector: `CallExpression[callee.property.name=/${BROWSER_FORBIDDEN_CALLS}/]`,
    message:
      'Phase 2 only navigates and clicks allowlisted test ids (docs/history/PLAN.md section 4).',
  },
];

export default tseslint.config(
  {
    ignores: ['dist/', 'coverage/', 'node_modules/', 'test-results/', 'playwright-report/'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: {
        // tsconfig.test.json covers src/, test/ and vitest.config.ts (tsconfig.json is src/ only).
        project: ['./tsconfig.test.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Child processes go through src/protonCli/spawn.ts only (allowlist, no shell).
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'node:child_process',
              message: 'Use runProtonCli() from src/protonCli/spawn.ts (allowlist, no shell).',
            },
            {
              name: 'child_process',
              message: 'Use runProtonCli() from src/protonCli/spawn.ts (allowlist, no shell).',
            },
          ],
        },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // The one place allowed to import node:child_process, and still never a shell.
    files: ['src/protonCli/spawn.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'node:child_process',
              importNames: ['exec', 'execSync', 'execFile', 'execFileSync', 'fork'],
              message: 'Only spawn() with shell: false is allowed here.',
            },
            {
              name: 'child_process',
              message: 'Import from node:child_process.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/docsExport/**/*.ts'],
    ignores: ['src/docsExport/selectors.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...browserRestrictions,
        {
          selector: 'CallExpression[callee.property.name=/^(click|hover)$/]',
          message:
            'Click or hover only through clickAllowed(), clickAllowedByName() or ' +
            'hoverAllowedByName() in src/docsExport/selectors.ts.',
        },
      ],
    },
  },
  {
    // The click and hover helpers live here, next to the allowlists they enforce.
    files: ['src/docsExport/selectors.ts'],
    rules: { 'no-restricted-syntax': ['error', ...browserRestrictions] },
  },
  {
    files: ['**/*.js'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    // The mock Docs page script runs in the browser.
    files: ['test/e2e-mock/page/**/*.js'],
    languageOptions: { globals: { ...globals.browser } },
  },
);
