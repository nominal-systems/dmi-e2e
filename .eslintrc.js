module.exports = {
  root: true,
  env: {
    es2022: true,
    node: true,
    jest: true
  },
  extends: ['plugin:@typescript-eslint/recommended'],
  parser: '@typescript-eslint/parser',
  parserOptions: {
    ecmaVersion: 'latest',
    sourceType: 'module',
    project: './tsconfig.json'
  },
  plugins: ['@typescript-eslint'],
  ignorePatterns: ['.eslintrc.js', 'jest.config.js', 'node_modules', 'dist'],
  rules: {
    // The harness deliberately treats API responses as untyped JSON: asserting on a typed mirror
    // of dmi-api's DTOs would recreate the coupling this repo exists to avoid.
    '@typescript-eslint/no-explicit-any': 'off',
    '@typescript-eslint/explicit-module-boundary-types': 'off',
    '@typescript-eslint/no-unused-vars': ['error', {
      argsIgnorePattern: '^_',
      varsIgnorePattern: '^_',
      ignoreRestSiblings: true
    }],
    // A tripwire names the issue it waits for, so it goes through src/tripwire.ts, never a bare
    // `.failing`. Any `.failing` or `['failing']`, the key written as a template literal too,
    // whatever it is read from: `it`, `test`, an alias of either, `it.only`, a cast; and `failing`
    // destructured, by name or as a string key. Nothing else in the harness has a property of that name.
    'no-restricted-syntax': ['error',
      {
        selector: "MemberExpression[property.name='failing'], MemberExpression[property.value='failing'], MemberExpression > TemplateLiteral.property > TemplateElement[value.cooked='failing']",
        message: "A tripwire names its issue: use tripwire('<repo>#<n>', title, fn) from src/tripwire.ts, not a bare .failing."
      },
      {
        selector: "ObjectPattern > Property[key.name='failing'], ObjectPattern > Property[key.value='failing']",
        message: "A tripwire names its issue: use tripwire('<repo>#<n>', title, fn) from src/tripwire.ts, not a bare .failing."
      }
    ]
  }
}
