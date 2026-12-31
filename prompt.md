# Set up fix-ui in this project

Run this from the project root:

```sh
npx fixui@latest init
```

It installs the `/fix` skill into the project. Read what it prints; if it lists legacy wiring from fix-ui 0.4 and earlier (`fixui dev`, `<FixUiScript />`, `transpilePackages: ["fixui"]`, a `fixui` entry in `.mcp.json`), remove those by hand.

Then tell the human the four commands: `/fix live`, `/fix ui`, `/fix open`, `/fix close`. Full details: https://github.com/hulbu/fix-ui#readme
