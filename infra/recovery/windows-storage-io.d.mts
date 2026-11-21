import type * as fs from "node:fs";
import type {spawnSync} from "node:child_process";
export function createWindowsStorageIO(options:{python:string;helper:string;privateRoot:string;authorize:(phase:string)=>void;run?:typeof spawnSync;environment?:()=>NodeJS.ProcessEnv}):typeof fs;
