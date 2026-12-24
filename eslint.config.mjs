import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
    {
        ignores: [
            '**/dist/**',
            '**/node_modules/**',
            'coverage/**',
            'dash/**',
            'site/**',
            'apps/**'
        ]
    },
    eslint.configs.recommended,
    ...tseslint.configs.recommended,
    {
        linterOptions: {
            reportUnusedDisableDirectives: 'error'
        },
        rules: {
            '@typescript-eslint/consistent-type-imports': [
                'error',
                { fixStyle: 'inline-type-imports', prefer: 'type-imports' }
            ],
            '@typescript-eslint/no-explicit-any': 'error',
            '@typescript-eslint/no-unused-vars': [
                'error',
                { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
            ]
        }
    },
    {
        // One place knows the agent SDK, so an upgrade or a new surface can't change what TARS does.
        files: ['src/**/*.ts'],
        ignores: ['src/harness/**', 'src/tests/**'],
        rules: {
            'no-restricted-imports': [
                'error',
                {
                    patterns: [
                        {
                            regex: '^@earendil-works/pi-(?!tui$)',
                            message:
                                'Only src/harness may use the agent SDK. Go through the harness.'
                        }
                    ]
                }
            ]
        }
    },
    {
        // A surface asks for a turn. It never reaches the engine or decides which tools it gets.
        files: ['src/channels/**/*.ts', 'src/companion/**/*.ts', 'src/gateway/**/*.ts'],
        rules: {
            'no-restricted-imports': [
                'error',
                {
                    patterns: [
                        {
                            regex: '^@earendil-works/pi-(?!tui$)',
                            message:
                                'Only src/harness may use the agent SDK. Go through the harness.'
                        },
                        {
                            regex: '/harness/(tars-engine|supervisor|mcp-bridge)\\.js$',
                            message: 'Use Harness.submit(). Surfaces do not run the engine.'
                        }
                    ]
                }
            ]
        }
    },
    {
        files: ['**/*.test.ts'],
        rules: {
            '@typescript-eslint/no-explicit-any': 'off',
            'no-control-regex': 'off'
        }
    },
    {
        files: ['scripts/**/*.mjs'],
        languageOptions: {
            globals: {
                console: 'readonly',
                process: 'readonly'
            }
        }
    },
    {
        files: [
            'src/channels/tui/tui-renderer.ts',
            'src/cli/commands/import.ts',
            'src/utils/attachment-processor.ts'
        ],
        rules: {
            'no-control-regex': 'off'
        }
    }
);
