// Script entry: starts the pistons and hands entities.js, which imports nothing from the game,
// the scheduler it launches players with.
import { system } from "@minecraft/server";
import { setLaunchScheduler } from "./entities.js";
import "./main.js";

setLaunchScheduler((launch) => system.run(launch));
