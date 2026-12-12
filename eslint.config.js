import ts from 'typescript-eslint';

export default [
  { ignores: ['.cache/**', 'build/**', 'release/**'] },
  {
    files: ['src/**/*.{js,cjs,ts}'],
    rules: {
      'no-debugger': 'error',
      'no-unreachable': 'error',
      'no-constant-binary-expression': 'error',
      'no-duplicate-imports': ['error', { allowSeparateTypeImports: true }],
      'no-dupe-keys': 'error',
      'no-unsafe-finally': 'error',
      'no-async-promise-executor': 'error',
    },
  },
  {
    files: ['src/**/*.ts'],
    languageOptions: { parser: ts.parser },
    plugins: { '@typescript-eslint': ts.plugin },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['src/**/*.{js,cjs,ts}'],
    // TypeScript resolves these compatibility re-exports to the same-name .ts sources.
    ignores: [
      'src/modules/sessions/{memberships,application/cleanup,application/cleanup-execution,infrastructure/files}.js',
      'src/modules/sessions/infrastructure/postgres/remove-session.js',
      'src/modules/targets/infrastructure/postgres/{join-queue,target-removals/reconciliation}.js',
    ],
    languageOptions: {
      parser: ts.parser,
      parserOptions: { project: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { '@typescript-eslint': ts.plugin },
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },
  {
    files: ['src/**/*.{ts,js}'],
    ignores: ['src/main.js', 'src/cli/**', 'src/shared/logger.ts'],
    rules: { 'no-console': 'error' },
  },
  {
    files: ['src/modules/*/{domain,ports,application}/**/*.{ts,js}'],
    rules: {
      'no-restricted-imports': ['error', { patterns: ['**/db/**', '**/infrastructure/**', '**/telegram/**', '**/grpc/**', 'pg', 'teleproto', '@grpc/*'] }],
    },
  },
];
