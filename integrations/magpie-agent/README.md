# Darwin for Magpie

Install the local plugin:

```sh
magpie plugin add /path/to/integrations/magpie-agent
```

Open Magpie’s Agents page and connect Darwin.

Magpie writes the following files:

- `~/Library/Application Support/darwin/magpie-models.json` holds the gateway and model catalog.
- `~/Library/Application Support/darwin/magpie-startup.json` holds the startup provider and model.

Disconnecting Darwin in Magpie automatically restores the previous settings.
