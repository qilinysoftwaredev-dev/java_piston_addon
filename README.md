# Java Pistons

A Minecraft Bedrock add-on that adds pistons which behave like Java Edition's. They are separate blocks, **Java Piston** and **Java Sticky Piston**, so vanilla pistons keep working as usual.

## Features

- Quasi-connectivity, including BUD behaviour
- Block spitting: a sticky piston given a 1–2 game tick pulse leaves its block behind
- Java-style slime and honey structures, with the 12-block push limit
- Glazed terracotta is pushed but never pulled by slime, honey or sticky pistons
- Pistons push entities, slime launches them and honey carries them
- Observers pulse after being moved

## Requirements

- Minecraft Bedrock 1.26.70 or later (Tested with the **Beta APIs** experiment turned on)

## Installing

Each release has the behavior pack (BP) and resource pack (RP), each as a `.mcpack` and a `.zip`. You need both packs.

**.mcpack:** open both files and Minecraft imports them.

**.zip:** extract the BP into `development_behavior_packs` and the RP into `development_resource_packs`, each in its own folder with `manifest.json` at the top.

Then edit your world (perhaps with **Beta APIs** enabled), and activate the behavior pack (the resource pack comes with it).

## Getting the pistons

Use a crafting table or a stonecutter to switch between vanilla and Java pistons, one for one, in either direction:

| Input | Output |
| --- | --- |
| Piston | Java Piston |
| Java Piston | Piston |
| Sticky Piston | Java Sticky Piston |
| Java Sticky Piston | Sticky Piston |

They are also in the creative inventory.

## Debug mode (optional)

With the [separate debug stick add-on](https://github.com/qilinysoftwaredev-dev/debug_stick_addon), sneak and use the stick on a Java piston to toggle its debug mode. In debug mode, sneak-using the piston without the stick extends or retracts it, and its state is written to the content log.

## Known differences from Java

- Containers and other blocks with block entities can't be moved
- Animation and timing are recreated by script, so some redstone contraptions may behave differently

## Building a release

Zip the *contents* of `Java Pistons BP` and of `Java Pistons RP` (so `manifest.json` is at the root of each archive). Include `pack_icon.png` next to each manifest. For the `.mcpack` files, copy the zips and change the extension.

## Credits

- Made with Claude
