# Contributing to kite-x402-sentinel

Thank you for contributing to `kite-x402-sentinel`!

## Workflow

1. Fork the repository and create a focused branch from `main` (e.g., `feat/<topic>` or `fix/<issue>`).
2. Keep changes scoped and follow the existing strict TypeScript conventions (`src/` uses ESM `.js` relative imports for `NodeNext`).
3. Add unit or integration tests under `tests/` for all bug fixes and new features.
4. Run all verification checks before opening a Pull Request:
   ```bash
   npm run check
   ```
5. Never commit real private keys, `.env` files, or build artifacts (`dist/`).
