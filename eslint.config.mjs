// ESLint flat config: @eslint/js + typescript-eslint recommended (type-aware rules off for speed),
// react-hooks, and basic eslint-plugin-import hygiene (no path alias resolution; TS checks imports).
//
// Correctness rules (hooks) are errors; style/noise rules are warnings so the codebase converges gradually.

import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import importPlugin from 'eslint-plugin-import';

// Spacing comes from the --spacing-* steps in src/index.css (seam, bond, item, group, …). Still allowed: 0, px hairlines,
// em/lh/% values, var()/calc() of tokens, and -mt-11, which is the titlebar's height rather than a gap.
const SPACING_MESSAGE = 'Use a spacing token (seam, bond, item, group, surface, region, page, section, clear, indent, hang) from src/index.css.';
const RAW_SPACING_CLASS = String.raw`/(^|[\s:!])-?(?!mt-11(\s|$))([pm][xytrblse]?|gap(-[xy])?|space-[xy])-(0*[1-9][\d.]*|0\.\d+|\[-?[\d.]+(px|rem)\])(?=\s|$)/`;
const RAW_SPACING_VALUE = String.raw`/(^|[\s(])-?(?!0px)[\d.]+(px|rem)/`;
const STYLE_CLASS_BANS = [
  [String.raw`(text|bg|border|divide|placeholder|fill|stroke)-\[(#|rgba?\(|color-mix\(in_srgb,var\(--(text-primary|ink-on-dark|accent-color))|(text|bg|border)-((black|white)|\[var\([^\]]*\)\])\x2F`, 'Use a colour token (ink-*, wash-*, accent-*, danger-*, warning-*, success-*, scrim) from src/index.css.'],
  [String.raw`(text|bg|border|divide|placeholder|fill|stroke|accent|caret)-\[var\(--`, 'Use the colour utility (ink, page, card, sheet, divider, accent, …) from src/index.css.'],
  [String.raw`(shadow|tracking|font|duration)-\[|(shadow-(xs|sm|md|lg|xl|2xl)|duration-\d+)(?=\s|$)`, 'Use a token from src/index.css: shadow-raised/card/floating/dialog, tracking-wider/widest, font-strong, duration-(--dur-*).'],
  [String.raw`(text|leading)-\[[\d.]+(px|rem)\]`, 'Use a text size (micro, caption, xs, body, sm, title) from src/index.css; each carries its line height.'],
  [String.raw`rounded(-[trblse]{1,2})?(-(xs|sm|xl|\dxl|\[[^\]]+\]))?(?=\s|$)`, 'Use a radius token (mark, chip, md, lg, panel, dialog, full) from src/index.css.'],
  [String.raw`-?z-(\d|\[)`, 'Use a layer (raised, sticky, chrome, overlay, drawer, menu, modal, dialog, popup, alert) from src/index.css.'],
].map(([pattern, message]) => [String.raw`/(^|[\s:!])(${pattern})/`, message]);
const SPACING_PROPERTY = '/^(padding|margin|gap|rowGap|columnGap)(Top|Right|Bottom|Left|Inline|Block|InlineStart|InlineEnd)?$/';

export default tseslint.config(
  // Global ignores — keep in sync with .gitignore build artifacts
  {
    ignores: [
      'dist/',
      'release/',
      'output/',
      'coverage/',
      'test-results/',
      'node_modules/',
      '.worktrees/',
      // Agent tooling: ships its own runtime assumptions (bare Node globals, no project tsconfig).
      '.claude/',
      '.agents/',
      'docs/superpowers/',
      // Generated/env files
      'src/electron-env.d.ts',
      'src/vite-env.d.ts',
      'src/web-apis.d.ts',
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  // TypeScript + React source files
  {
    files: ['**/*.{ts,tsx}'],
    plugins: {
      'react-hooks': reactHooks,
      import: importPlugin,
    },
    languageOptions: {
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
    },
    rules: {
      // ─── Hooks (correctness — error) ──────────────────────────
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',

      // ─── TypeScript (noise: warn for gradual cleanup) ──
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-empty-interface': 'off',
      '@typescript-eslint/ban-types': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      // TS already checks undefined identifiers; no-undef false-positives on browser/Node globals.
      'no-undef': 'off',

      // ─── General hygiene ──────────────────────────────────────
      'no-empty': ['warn', { allowEmptyCatch: true }],
      'no-console': ['warn', { allow: ['warn', 'error', 'info'] }],
      'no-debugger': 'error',

      // ─── Import ───────────────────────────────────────────────
      'import/no-duplicates': 'warn',
      'import/no-cycle': 'off', // checked by dependency-cruiser separately
      'import/order': [
        'warn',
        {
          'newlines-between': 'never',
          alphabetize: { order: 'asc', caseInsensitive: true },
        },
      ],
    },
  },

  {
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "JSXAttribute[name.name='size'] > JSXExpressionContainer Literal[raw=/^[0-9]/]",
          message: 'Leave size out for the 16px default, or use ICON_SIZE from src/lib/iconSize.ts.',
        },
        ...STYLE_CLASS_BANS.flatMap(([pattern, message]) => [
          { selector: `JSXAttribute Literal[value=${pattern}]`, message },
          { selector: `VariableDeclarator Literal[value=${pattern}]`, message },
          { selector: `TemplateElement[value.raw=${pattern}]`, message },
        ]),
        {
          selector: 'Property[key.name=/^(fontSize|lineHeight|borderRadius)$/] Literal[value=/^[\\d.]+(px|rem)/]',
          message: 'Use a var(--text-*) or var(--radius-*) token from src/index.css; em sizes are for note content.',
        },
        { selector: "Property[key.name='zIndex'] Literal[raw=/^-?[0-9]/]", message: 'Use a var(--z-index-*) layer from src/index.css.' },
        { selector: `Literal[value=${RAW_SPACING_CLASS}]`, message: SPACING_MESSAGE },
        { selector: `TemplateElement[value.raw=${RAW_SPACING_CLASS}]`, message: SPACING_MESSAGE },
        { selector: `Property[key.name=${SPACING_PROPERTY}] Literal[value=${RAW_SPACING_VALUE}]`, message: SPACING_MESSAGE },
        { selector: `Property[key.name=${SPACING_PROPERTY}] TemplateElement[value.raw=${RAW_SPACING_VALUE}]`, message: SPACING_MESSAGE },
      ],
    },
  },

  // Electron main-process files: CJS, allow require/console
  {
    files: ['electron/**/*.cjs', '.dependency-cruiser.cjs', 'scripts/**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        require: 'readonly',
        module: 'readonly',
        exports: 'writable',
        process: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        URL: 'readonly',
        console: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        fetch: 'readonly',
        Buffer: 'readonly',
      },
    },
    rules: {
      'no-console': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-var-requires': 'off',
    },
  },

  // The preload runs in the renderer, so it also sees the page's DOM.
  {
    files: ['electron/preload.cjs'],
    languageOptions: {
      globals: {
        document: 'readonly',
        window: 'readonly',
      },
    },
  },

  // Scripts (build tooling) — relax
  {
    files: ['scripts/**/*.mjs', 'vite.config.ts', 'vitest.config.ts', 'playwright.config.ts'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        URL: 'readonly',
        Buffer: 'readonly',
      },
    },
    rules: {
      'no-console': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-require-imports': 'off',
    },
  },

  // Browser scripts copied verbatim from public/.
  {
    files: ['public/**/*.js'],
    languageOptions: {
      globals: {
        document: 'readonly',
        localStorage: 'readonly',
        window: 'readonly',
      },
    },
  },

  // Tests: relax noise rules. Hook-regression specs intentionally call hooks in loops/effects.
  {
    files: ['tests/**/*.{ts,tsx}'],
    languageOptions: {
      globals: {
        console: 'readonly',
        URL: 'readonly',
        fetch: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-this-alias': 'off',
      'no-console': 'off',
      'react-hooks/rules-of-hooks': 'off',
      'react-hooks/exhaustive-deps': 'off',
    },
  },
);
