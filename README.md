# Unofficial fork of T3 Code with a GitHub Copilot provider

This is a personal fork of [T3 Code](https://github.com/pingdotgg/t3code). It follows upstream's
stable releases and adds one thing: GitHub Copilot as a built-in provider, started by
[sensslen](https://github.com/sensslen/t3code). It is not affiliated with, endorsed by, or
maintained by T3 Tools, Inc.

For everything else about T3 Code, including its downloads, see
[upstream](https://github.com/pingdotgg/t3code). Those downloads do not include this provider.

## Try it

No installers are published. Build from source:

```sh
git clone -c core.longpaths=true https://github.com/Swiftpaws/t3code.git
cd t3code
vp i
vp run dev
```

`vp` is [Vite+](https://viteplus.dev/guide/). A desktop build (`vp run dist:desktop:win:x64` and
its siblings) replaces an installed official T3 Code and uses its data folder.

Then install the [GitHub Copilot CLI](https://github.com/github/copilot-cli), run `copilot login`,
and enable **GitHub Copilot** in **Settings > Providers**. The
[Copilot guide](./docs/user/providers-copilot.md) covers the rest.

## Status

- Web and desktop only. Mobile is not supported.
- Checked live on Windows with Copilot's `auto` model, December 2026.
- Not verified: macOS, Linux, plans with model choice, and the premium quota.
- [What the fork changes, and its known gaps](./docs/fork/changes.md).

This is a personal project with no support promise.

## License

The source code is under the [MIT License](./LICENSE). The license does not cover T3 Tools, Inc.'s
trademarks or branding; see [TRADEMARK.md](./TRADEMARK.md).
