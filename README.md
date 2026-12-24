# pi-config

pi-config gives Pi one screen to turn skills, extensions, tools and MCP servers on or off. It also keeps your skill list out of the model's instructions until a skill is needed.

A *skill* is a folder of instructions for one kind of task. An *extension* adds features to Pi. An *MCP server* is an outside program that offers Pi more tools.

![The config screen: tabs for Skills, Extensions, Tools and MCP, and three skills switched on](docs/images/config.png)

## What you can do with it

- **Switch things on and off** without editing settings files.
- **Keep the model's instructions short.** The model no longer reads every skill's description on every turn.
- **Still find skills.** Pi can search them, and loads one by itself when your message clearly matches it.
- **Name a skill anywhere.** Type `/skill:name` in the middle of a sentence, with suggestions as you type.

## Install

You need Pi 1.11 or newer, Node 22.18 or newer, and a model you are signed in to.

```sh
pi install https://github.com/minhtri2710/pi-skills
```

The repository is called `pi-skills`.

Restart Pi.

## First use

Type:

```text
/config
```

Press Tab to change tabs, type to filter, press Enter to switch an item (Space works too while the filter is empty), and press Esc to close. Pi reloads if you changed a skill, extension or MCP server.

## Commands

| Type | What it does |
| --- | --- |
| `/config` | Open the screen |
| `/skills on` | Show the model every skill's description again |
| `/skills off` | Hide them (the starting state) |
| `/skill:name` | Use one skill now |

## Good to know

- **The skill list is hidden as soon as you install.** `/skills on` brings it back for the session.
- **Search matches words, not meaning.** A skill loads by itself only when two words close together in your message match it, one of them in its name (in a long message, both).
- **Tool switches last for the session.** They are not a safety lock: other extensions can switch tools too.
- **MCP "on" means enabled**, not connected. Use Pi's `/mcp` to see connections.

Where each switch is saved, and how search and workers behave, are in the [reference](docs/reference.md).
