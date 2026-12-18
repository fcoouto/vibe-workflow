# Contributing

Thanks for helping. Bug fixes, documentation, and fixes for a platform or setup are welcome as
pull requests. For a new feature or a larger change, please open an issue first, so we can agree
on the approach before you build it.

Found a security problem? Please don't open an issue; see [SECURITY.md](SECURITY.md).

## Setup

You need Git, Python 3.11 or later, and Node 22 or later with npm, on macOS or Linux. There is
nothing to install and no build step.

## Checks

Run these before opening a pull request. They also run on every pull request, and must pass
before it can merge.

```sh
python3 -B scripts/validate.py
python3 -B -m unittest discover -s tests -t .
node --test --test-timeout=120000 "tests/**/*.test.js"
python3 -B scripts/package.py --output dist && python3 -B scripts/validate.py --root dist
```

The last line exports the package and checks the export. It needs a folder that doesn't exist yet,
so before running it again, remove your earlier export or pick another output folder. `dist` is
ignored by git and holds only exports.

## Pull requests

- Keep each one small and focused on one change.
- For a change in behavior, write a test that fails first, then make it pass.
- A new file that ships in the package goes in both `package.json` `files` and
  `scripts/manifest.py`.

[docs/development.md](docs/development.md) has the details. By contributing, you agree that your
work is released under the [MIT license](LICENSE).
