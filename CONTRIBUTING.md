# Contributing to claude-pool

Thanks for your interest in contributing.

## Getting Started

```bash
git clone https://github.com/cunicopia-dev/claude-pool.git
cd claude-pool
bun install
bun test
```

## Development

- Runtime: [Bun](https://bun.sh)
- Language: TypeScript (strict mode)
- Zero external dependencies — Bun built-ins only
- Tests: `bun test` (uses `bun:test`)

## Pull Requests

1. Fork the repo and create a feature branch
2. Make your changes
3. Run `bun test` and make sure everything passes
4. Submit a PR with a clear description of what you changed and why

## Code Style

- Keep it simple — no unnecessary abstractions
- No external dependencies unless absolutely necessary
- TypeScript strict mode, no `any` unless unavoidable

## Issues

Found a bug or have a feature request? [Open an issue](https://github.com/cunicopia-dev/claude-pool/issues).

## License

By contributing, you agree that your contributions will be licensed under the Apache 2.0 License.
