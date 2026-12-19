# Packages are deep modules

Copy `example/` to `packages/<name>/` to start a package. Keep packages side by side, one folder per package.

```text
packages/<name>/
  index.ts
  lib/impl.ts
  tests/<name>.test.ts
```

1. Import a package only through its entry points: the files at its root. Prefer several small entry points such as `client.ts` and `server.ts` over a barrel that re-exports a whole subtree.
2. Keep implementation in `lib/`. Every subfolder is private. Files within a package can use its own implementation directly.
3. Test through entry points, including for the package under test. Only tests in the same package can import its `tests/` fixtures.
4. Keep imports acyclic. Run `pnpm lint:boundaries` to check these rules across the repository.
